import { DEFAULT_FETCH_TIMEOUT_MS, DEFAULT_MAX_BODY_BYTES, readBody } from '../../sdk/guarded-fetch.mjs';
import { deserializeMppChallenge } from '../../sdk/mpp-wire.mjs';
import { CliError, usage } from './errors.mjs';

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

// vaultPayable: the shop pays the network fee, which a vault payment needs.
function parseOffer({ scheme, network, asset, payTo, amount, description, expires, vaultPayable }) {
  const fields = [scheme, network, asset, payTo];
  if (!fields.every(v => typeof v === 'string' && v.trim() && !/[\p{Cc}\p{Cf}]/u.test(v))) {
    throw new CliError('The 402 offer needs a scheme, network, asset and recipient.');
  }
  amount = integer(amount);
  if (amount === '0' || amount.startsWith('-')) throw new CliError('The 402 amount must be positive.');
  description = typeof description === 'string' ? description : null;
  expires = typeof expires === 'string' || Number.isSafeInteger(expires) ? expires : null;
  if ([...fields, description, expires].some(v => secret.test(v))) {
    throw new CliError('The 402 offer contains a possible secret key.');
  }
  return { scheme, network, asset, payTo, amount, description, expires, vaultPayable };
}

function x402(doc) {
  const accepts = doc?.accepts ?? [doc];
  if (!Array.isArray(accepts) || !accepts.length) throw new CliError('No x402 offers found.');
  return {
    protocol: 'x402',
    offers: accepts.map(o => parseOffer({
      scheme: o.scheme, network: o.network, asset: o.asset, payTo: o.payTo,
      amount: o.amount ?? o.maxAmountRequired,
      description: o.description ?? doc.resource?.description ?? doc.description,
      expires: o.expires ?? o.expiresAt ?? doc.expires ?? doc.expiresAt,
      vaultPayable: doc.x402Version === 2 && typeof o.amount === 'string' && o.extra?.areFeesSponsored === true,
    })),
  };
}

function mpp(challenge) {
  const { method, intent, request } = challenge;
  if (typeof method !== 'string' || typeof intent !== 'string') throw new CliError('Invalid MPP challenge.');
  const network = request.methodDetails?.network ?? request.network;
  return {
    protocol: 'mpp',
    offers: [parseOffer({
      scheme: `${method}/${intent}`,
      network: method === 'stellar' && network === 'testnet' ? 'stellar:testnet' : network,
      asset: request.currency, payTo: request.recipient, amount: request.amount,
      description: challenge.description ?? request.description,
      expires: challenge.expires ?? request.expires,
      vaultPayable: request.methodDetails?.feePayer === true,
    })],
  };
}

function parseQuote(headers, body) {
  const encoded = headers?.get?.('payment-required') ?? headers?.get?.('x-payment-required');
  const auth = headers?.get?.('www-authenticate');
  try {
    if (encoded != null) {
      if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(encoded)) throw new CliError('Invalid x402 header.');
      return x402(JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')));
    }
    if (/\bPayment\s/i.test(auth)) {
      return mpp(deserializeMppChallenge(auth, { preferredMethod: 'stellar', preferredIntent: 'charge' }));
    }
    if (body?.method && body.intent && body.request) return mpp(body);
    if (body?.accepts || body?.scheme) return x402(body);
  } catch (error) {
    if (error instanceof CliError) throw error;
  }
  throw new CliError('Expected an x402 or MPP offer in the HTTP 402 response.');
}

export async function readQuote(url, { fetchImpl = fetch, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS } = {}) {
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
    return { url: target.href, status, ...parseQuote(res.headers, result.body) };
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError('Could not fetch the payment quote.');
  } finally {
    clearTimeout(timer);
  }
}
