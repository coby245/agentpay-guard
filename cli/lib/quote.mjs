import { DEFAULT_FETCH_TIMEOUT_MS, DEFAULT_MAX_BODY_BYTES, readBody } from '../../sdk/guarded-fetch.mjs';
import { deserializeMppChallenge, deserializeMppChallenges, deserializeMppRequest, serializeMppChallenge } from '../../sdk/mpp-wire.mjs';
import { CliError, usage } from './errors.mjs';

const TESTNET_PASSPHRASE = 'Test SDF Network ; September 2015';
const secret = /S[A-Z2-7]{55}/;

function integer(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (typeof value === 'bigint' || (typeof value === 'string' && /^-?\d+$/.test(value))) {
    return String(value).replace(/^(-?)0+(?=\d)/, '$1');
  }
  throw new CliError('Expected an integer amount in atomic units.');
}

export function formatUnits(amount, decimals = 7) {
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 255) {
    throw new CliError('Decimals must be an integer between 0 and 255.');
  }
  const value = integer(amount);
  if (value === '-0') return '0';
  if (!decimals) return value;
  const digits = value.replace(/^-/, '').padStart(decimals + 1, '0');
  const fraction = digits.slice(-decimals).replace(/0+$/, '');
  return (value.startsWith('-') ? '-' : '') + digits.slice(0, -decimals) + (fraction ? '.' + fraction : '');
}

// headers: this offer alone as an HTTP 402 challenge, or null when a vault cannot pay it.
function parseOffer({ scheme, network, asset, payTo, amount, description, expires, headers }) {
  const fields = [scheme, network, asset, payTo];
  if (!fields.every(v => typeof v === 'string' && v.trim() && !/[\p{Cc}\p{Cf}]/u.test(v))) {
    throw new CliError('The 402 offer needs a scheme, network, asset and recipient.');
  }
  amount = integer(amount);
  if (amount === '0' || amount.startsWith('-')) throw new CliError('The 402 amount must be positive.');
  description = typeof description === 'string' ? description : null;
  // Keep an unreadable expiry visible, so the order check refuses it.
  expires ??= null;
  if (expires !== null && typeof expires !== 'string' && !Number.isSafeInteger(expires)) {
    // String([timestamp]) would turn an invalid array into a valid timestamp.
    expires = JSON.stringify(expires);
  }
  if ([...fields, description, expires].some(v => secret.test(v))) {
    throw new CliError('The 402 offer contains a possible secret key.');
  }
  const offer = { scheme, network, asset, payTo, amount, description, expires, vaultPayable: headers !== null };
  // Hidden so quotes print only the terms.
  return Object.defineProperty(offer, 'headers', { value: headers });
}

// One offer we cannot read, such as a decimal price on another network, must not hide the others.
function readOffers(protocol, items, read) {
  const offers = [];
  let failure;
  for (const item of items) {
    try { offers.push(read(item)); } catch (error) { failure ??= error; }
  }
  if (!offers.length) throw failure;
  const skipped = items.length - offers.length;
  return { protocol, offers, ...(skipped && { skipped }) };
}

export const X402_TIMEOUT_ERROR = 'Quote maxTimeoutSeconds must be a positive finite number.';

export function hasValidX402Timeout(offer) {
  return Number.isFinite(offer?.maxTimeoutSeconds) && offer.maxTimeoutSeconds > 0;
}

function x402(doc) {
  const accepts = doc?.accepts ?? [doc];
  if (!Array.isArray(accepts) || !accepts.length) throw new CliError('No x402 offers found.');
  return readOffers('x402', accepts, o => {
    const invalidTimeout = doc.x402Version === 2 && !hasValidX402Timeout(o);
    const offer = parseOffer({
      scheme: o.scheme, network: o.network, asset: o.asset, payTo: o.payTo,
      amount: o.amount ?? o.maxAmountRequired,
      description: o.description ?? doc.resource?.description ?? doc.description,
      expires: o.expires ?? o.expiresAt ?? doc.expires ?? doc.expiresAt,
      headers: doc.x402Version === 2 && doc.accepts && typeof o.amount === 'string'
        && o.extra?.areFeesSponsored === true && !invalidTimeout
        ? { 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify({ ...doc, accepts: [o] })).toString('base64') } : null,
    });
    if (invalidTimeout) Object.defineProperty(offer, 'vaultReason', { value: X402_TIMEOUT_ERROR });
    return offer;
  });
}

function mppHeaders(challenge) {
  const { feePayer, credentialTypes } = challenge.request.methodDetails ?? {};
  // A vault sends a signed transaction for the shop to submit, never the hash of one it submitted.
  if (feePayer !== true || (credentialTypes !== undefined && !(Array.isArray(credentialTypes) && credentialTypes.includes('transaction')))) return null;
  try {
    const header = serializeMppChallenge(challenge);
    deserializeMppChallenge(header); // The payment client must be able to read it back.
    const headers = { 'WWW-Authenticate': header };
    new Headers(headers);
    return headers;
  } catch { return null; }
}

function mpp(challenges) {
  const charges = challenges.filter(c => c.method === 'stellar' && c.intent === 'charge');
  const other = challenges.find(c => c.method === 'stellar') ?? challenges.find(c => !(c instanceof Error));
  const unreadable = challenges.filter(c => c instanceof Error);
  const shown = [...unreadable, ...(charges.length ? charges : other ? [other] : [])];
  return readOffers('mpp', shown, challenge => {
    if (challenge instanceof Error) throw challenge;
    const { method, intent } = challenge;
    const request = typeof challenge.request === 'string' ? deserializeMppRequest(challenge.request) : challenge.request;
    if (typeof method !== 'string' || typeof intent !== 'string') throw new CliError('Invalid MPP challenge.');
    const network = request.methodDetails?.network ?? request.network;
    return parseOffer({
      scheme: `${method}/${intent}`,
      network: method === 'stellar' && ['testnet', TESTNET_PASSPHRASE].includes(network) ? 'stellar:testnet' : network,
      asset: request.currency, payTo: request.recipient, amount: request.amount,
      description: challenge.description ?? request.description,
      expires: challenge.expires ?? request.expires,
      headers: mppHeaders({ ...challenge, request }),
    });
  });
}

function parseQuote(headers, body, protocol) {
  const encoded = headers?.get?.('payment-required') ?? headers?.get?.('x-payment-required');
  const auth = headers?.get?.('www-authenticate');
  const hasMpp = /\bPayment\s/i.test(auth);
  try {
    if (encoded != null && !(hasMpp && protocol === 'mpp')) {
      if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(encoded)) throw new CliError('Invalid x402 header.');
      return x402(JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')));
    }
    if (hasMpp) return mpp(deserializeMppChallenges(auth, error => error));
    if (body?.method && body.intent && body.request) return mpp([body]);
    if (body?.accepts || body?.scheme) return x402(body);
  } catch (error) {
    if (error instanceof CliError) throw error;
  }
  throw new CliError('Expected an x402 or MPP offer in the HTTP 402 response.');
}

/** True when the page answered but asked for no payment. A timeout, rate limit or server error says nothing about the order. */
export const asksNoPayment = ({ details }) => details?.status < 500 && ![408, 429].includes(details.status);

/** `protocol` picks one when the shop offers both. */
export async function readQuote(url, { fetchImpl = fetch, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS, protocol = null } = {}) {
  const target = URL.parse(url);
  if (!target || !['http:', 'https:'].includes(target.protocol)
      || target.username || target.password || secret.test(target.href)) {
    throw usage('Use an HTTP or HTTPS URL without credentials.');
  }
  target.hash = '';
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new CliError('Quote request timed out.', { code: 'ETIMEDOUT' }));
      controller.abort();
    }, timeoutMs);
  });
  try {
    const res = await Promise.race([timeout, fetchImpl(target.href, {
      method: 'GET', redirect: 'manual', credentials: 'omit', signal: controller.signal,
    })]);
    const { status } = res;
    if (status !== 402) {
      void res.body?.cancel?.()?.catch(() => {});
      throw new CliError(`Expected HTTP 402, received HTTP ${status}.`, { code: `HTTP_${status}`, details: { status } });
    }
    const result = await Promise.race([timeout, readBody(res, timeoutMs, DEFAULT_MAX_BODY_BYTES, controller.signal)]);
    if (result.tooLarge) throw new CliError('The HTTP 402 response exceeds 1 MiB.');
    if (result.timedOut) throw new CliError('Quote request timed out.', { code: 'ETIMEDOUT' });
    return { url: target.href, status, ...parseQuote(res.headers, result.body, protocol) };
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError('Could not fetch the payment quote.');
  } finally {
    clearTimeout(timer);
  }
}
