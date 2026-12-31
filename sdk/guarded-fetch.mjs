// guardedFetch — one-function SDK surface for AgentPay Guard.
//
// An agent calls guardedFetch(url, { maxAmount, purpose, pay }) instead
// of raw fetch. If the resource is free (HTTP 200) it returns the data.
// If the merchant answers 402, the quoted amount is checked against
// maxAmount BEFORE any payment is attempted; over-budget quotes are
// rejected without calling `pay`. Within budget, the injected `pay`
// callback performs the actual payment (x402 policy-gated signing, or
// mandate-invoice spend — see ../x402 and ../src), verifies the final
// quote right before signing, and returns a receipt + optional retry
// headers; guardedFetch retries once and returns
// { decision: 'allow' | 'reject', amount, purpose, receipt, data }.
//
// This wrapper itself moves no money and holds no keys: enforcement
// stays where it belongs — the on-chain mandate/vault and the policy
// gate inside `pay`. It exists so agent code has exactly one place
// where budget + purpose are declared.

import {
  canonicalizeQuery,
  computePurchaseCommitment,
  normalizePurchaseDescriptor,
  purchasePathname,
} from './purchase-commitment.mjs';
import { assertValidRfc3339, deserializeMppChallenges, deserializeMppReceipt } from './mpp-wire.mjs';
import {
  PROBLEM_CATALOG,
  SOROBAN_CODE_BY_NAME,
  UNCERTAIN_SIGNED_STROOPS,
  classifySorobanContractError,
} from './problem-details.mjs';
export {
  PROBLEM_BASE_URI,
  PROBLEM_CATALOG,
  PROBLEM_CONTENT_TYPE,
  SOROBAN_CODE_BY_NAME,
  SOROBAN_NAME_BY_CODE,
  classifySorobanContractError,
  toProblemDetails,
} from './problem-details.mjs';
export {
  canonicalizeJson,
  computeMppChallengeId,
  createMppStellarChargeChallenge,
  deserializeMppChallenge,
  deserializeMppCredential,
  deserializeMppReceipt,
  serializeMppChallenge,
  serializeMppCredential,
  serializeMppReceipt,
} from './mpp-wire.mjs';

export const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_BODY_BYTES = 1_048_576;

const ATOMIC_SCALE = 10_000_000n;
const MAX_SAFE_ATOMIC = BigInt(Number.MAX_SAFE_INTEGER);

function parseAtomicPrice(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  // Numbers below 0.000001 stringify in exponent notation. Only single-digit
  // stroop amounts in that range can be represented at seven decimal places.
  const decimal = typeof value === 'number'
    ? String(value).replace(/^(\d)e-7$/, '0.000000$1')
    : value;
  const match = /^(\d+)(?:\.(\d{1,7}))?$/.exec(decimal);
  if (!match || match[0] !== decimal) return null;
  const [, whole, fraction = ''] = match;
  const atomic = BigInt(whole) * ATOMIC_SCALE + BigInt(fraction.padEnd(7, '0'));
  if (atomic <= 0n || (typeof value === 'number' && atomic > MAX_SAFE_ATOMIC)) return null;
  return atomic;
}

function formatAtomicPrice(atomic) {
  const whole = atomic / ATOMIC_SCALE;
  const fraction = String(atomic % ATOMIC_SCALE).padStart(7, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : String(whole);
}

function quoteAmount(atomic) {
  const decimal = formatAtomicPrice(atomic);
  const number = Number(decimal);
  return parseAtomicPrice(number) === atomic ? number : decimal;
}

function validAtomicInt(atomic) {
  if (typeof atomic === 'bigint') return atomic > 0n;
  if (!['string', 'number'].includes(typeof atomic) || !/^\d+$/.test(String(atomic))) return false;
  if (typeof atomic === 'number' && !Number.isSafeInteger(atomic)) return false;
  return BigInt(atomic) > 0n;
}

// Keep the same timestamp rules as the vault. Eleven or twelve digits could
// be an old millisecond value, so never interpret them as future seconds.
function quoteExpiryMs(value, isoOnly = false) {
  if (value == null) return null;
  if (!isoOnly && (typeof value === 'string' || Number.isSafeInteger(value))) {
    if (/^\d{1,10}$/.test(value)) return Number(value) * 1000;
    if (/^\d{13}$/.test(value)) return Number(value);
  }
  try { return assertValidRfc3339(value, 'Quote expiry'); } catch { return NaN; }
}

// An offer cannot extend the lifetime of its invoice or envelope.
function offerExpiryMs(offer, envelope, mpp = false) {
  const deadlines = [
    quoteExpiryMs(offer?.expires), quoteExpiryMs(offer?.expiresAt), quoteExpiryMs(offer?.invoice?.expiresAt),
    quoteExpiryMs(envelope?.expires, mpp), quoteExpiryMs(envelope?.expiresAt), quoteExpiryMs(envelope?.invoice?.expiresAt),
  ].filter(ms => ms != null);
  return deadlines.length ? Math.min(...deadlines) : null;
}

function expiryIssue(expiresMs) {
  if (Number.isNaN(expiresMs)) return 'The quote has a malformed expiry timestamp.';
  if (expiresMs != null && expiresMs <= Date.now()) return 'The quote has expired.';
  return null;
}

function mppNetwork(value) {
  if (value === 'testnet') return 'stellar:testnet';
  if (['pubnet', 'mainnet', 'stellar:mainnet'].includes(value)) return 'stellar:pubnet';
  return value;
}

// Choose one complete offer. Keep a fallback so the caller can explain a refusal.
function chooseOffer(offers, limits = {}) {
  const caps = [limits.maxAtomic, limits.commitment?.amountBoundStroops].filter((v) => v != null).map(BigInt);
  const live = offers.filter(offer => !expiryIssue(offer.expiresMs));
  return live.find(offer => !quoteBindingIssue(offer, limits)
    && caps.every(cap => offer.atomic <= cap)
    && (limits.expectedAtomic == null || offer.atomic === BigInt(limits.expectedAtomic)))
    ?? live[0] ?? offers[0] ?? null;
}

function parseQuote(res, body, limits) {
  const header = res?.headers?.get?.('payment-required') || res?.headers?.get?.('x-payment-required');
  const wwwAuth = res?.headers?.get?.('www-authenticate');
  const offer = (protocol, req, atomic, expiresMs) => ({
    protocol, raw: req, amount: quoteAmount(atomic), atomic, expiresMs,
    payTo: req?.payTo ?? req?.recipient ?? body?.destination ?? body?.invoice?.destination ?? body?.merchant ?? null,
    asset: req?.asset ?? req?.currency ?? body?.asset ?? body?.tokenSac ?? null,
    network: req?.network ?? req?.methodDetails?.network ?? body?.network ?? null,
  });

  // x402 PaymentRequired or a single PaymentRequirements object.
  const x402 = (doc) => {
    const accepts = Array.isArray(doc?.accepts) ? doc.accepts : [doc];
    return chooseOffer(accepts.map(req => {
      const atomic = req?.amount ?? req?.maxAmountRequired;
      if (!validAtomicInt(atomic)) return null;
      return offer('x402', req, BigInt(atomic), offerExpiryMs(req, doc));
    }).filter(Boolean), limits);
  };

  // Retain the challenge, including its expiry, alongside the raw MPP request.
  const mpp = (req, challenge) => {
    if (!validAtomicInt(req?.amount) || !nonblank(req.currency) || !nonblank(req.recipient)) return null;
    const expiresMs = offerExpiryMs(req, challenge, true);
    const atomic = BigInt(req.amount);
    return {
      protocol: 'mpp', raw: req, atomic, amount: quoteAmount(atomic), expiresMs,
      asset: req.currency, payTo: req.recipient,
      network: mppNetwork(req.methodDetails?.network ?? req.network ?? 'stellar:testnet'),
      mppChallenge: challenge,
    };
  };
  if (header) {
    try { return x402(JSON.parse(Buffer.from(header, 'base64').toString('utf8'))); }
    catch { return null; }
  }
  if (wwwAuth && /\bpayment\s+/i.test(wwwAuth)) {
    try {
      const offers = deserializeMppChallenges(wwwAuth, () => null)
        .filter(c => c?.method === 'stellar' && c.intent === 'charge')
        .map(c => mpp(c.request, c)).filter(Boolean);
      return chooseOffer(offers, limits);
    } catch { return null; }
  }
  if ((['number', 'string'].includes(typeof body?.x402Version) && Number(body.x402Version) >= 1 && Array.isArray(body.accepts))
      || (typeof body?.scheme === 'string' && typeof body.payTo === 'string' && typeof body.asset === 'string')) {
    return x402(body);
  }
  if (body?.method === 'stellar' && body.intent === 'charge' && body.request) return mpp(body.request, body);
  if (typeof body?.currency === 'string' && typeof body.recipient === 'string') return mpp(body);

  // The local merchant also returns simple JSON invoices.
  const decimal = body?.priceXLM ?? body?.invoice?.priceXLM ?? body?.amount;
  const rawAtomic = body?.amountStroops ?? body?.atomic ?? body?.maxAmountRequired;
  const atomic = parseAtomicPrice(decimal) ?? (validAtomicInt(rawAtomic) ? BigInt(rawAtomic) : null);
  return atomic === null ? null
    : offer('json-402', body, atomic, offerExpiryMs(body));
}

function quoteBindingIssue(quote, { expectedMerchant, expectedAsset, expectedNetwork, commitment }) {
  const merchant = expectedMerchant ?? commitment?.merchant;
  const asset = expectedAsset ?? commitment?.asset;
  const expected = expectedNetwork ?? commitment?.network;
  const network = quote.protocol === 'mpp' ? mppNetwork(expected) : expected;
  if (merchant != null && quote.payTo != null && quote.payTo !== merchant) {
    return { code: 'QuotePayeeMismatch', message: 'Quote payTo destination differs from the committed merchant.' };
  }
  if (asset != null && quote.asset != null && quote.asset !== asset) {
    return { code: 'QuoteAssetMismatch', message: 'Quote asset differs from the committed asset.' };
  }
  if (network != null && quote.network != null && quote.network !== network) {
    return { code: 'QuoteNetworkMismatch', message: 'Quote network differs from the committed network.' };
  }
  return null;
}

function quoteBindingMismatch(quote, opts) {
  return quoteBindingIssue(quote, opts)?.message ?? null;
}

function parseCandidateQuote(candidate, limits) {
  if (candidate == null) return null;
  if (typeof candidate === 'number' || typeof candidate === 'string') {
    const atomic = parseAtomicPrice(candidate);
    return atomic === null ? null : { amount: quoteAmount(atomic), atomic };
  }
  if (typeof candidate === 'object') {
    if (candidate.headers?.get) return parseQuote(candidate, candidate.body ?? null, limits);
    return parseQuote(null, candidate, limits);
  }
  return null;
}

/**
 * Verify a final quote right before signing inside a `pay` callback.
 * Throws if the quote is malformed, changed from the initial 402 quote,
 * exceeds maxAmount or commitment.amountBoundStroops, or mismatches
 * commitmentHash / expiry.
 */
export function assertFinalQuote(finalQuote, {
  expectedAtomic = null,
  maxAmount = null,
  commitment = null,
  commitmentHash = null,
  expectedMerchant,
  expectedAsset,
  expectedNetwork,
} = {}) {
  const parsed = parseCandidateQuote(finalQuote, {
    expectedMerchant, expectedAsset, expectedNetwork, commitment, expectedAtomic, maxAtomic: maxAmount == null ? null : parseAtomicPrice(maxAmount),
  });
  if (!parsed) {
    throw new Error('Final quote has an invalid or missing price; refusing to sign.');
  }
  const mismatch = quoteBindingMismatch(parsed, { expectedMerchant, expectedAsset, expectedNetwork, commitment });
  if (mismatch) throw new Error(`${mismatch} Refusing to sign.`);
  if (commitment && parsed.atomic > BigInt(commitment.amountBoundStroops)) {
    throw new Error('Final quote exceeds the buyer-approved price limit; refusing to sign.');
  }
  if (maxAmount != null) {
    const maxAtomic = parseAtomicPrice(maxAmount);
    if (maxAtomic === null) {
      throw new Error('Final quote check received an invalid maxAmount limit; refusing to sign.');
    }
    if (parsed.atomic > maxAtomic) {
      throw new Error(`Final quote ${parsed.amount} exceeds maxAmount ${maxAmount}; refusing to sign.`);
    }
  }
  if (expectedAtomic != null && parsed.atomic !== BigInt(expectedAtomic)) {
    throw new Error(
      `Quote changed from ${formatAtomicPrice(BigInt(expectedAtomic))} to ${parsed.amount} before signing; refusing to sign.`,
    );
  }
  const expiryError = expiryIssue(parsed.expiresMs)
    ?? (finalQuote?.headers?.get && expiryIssue(offerExpiryMs(finalQuote, finalQuote.body)));
  if (expiryError) throw new Error(expiryError);
  if (commitmentHash && finalQuote?.commitment) {
    const actualHash = computePurchaseCommitment(finalQuote.commitment);
    if (actualHash !== commitmentHash) {
      throw new Error('Final quote commitment hash differs from buyer approval; refusing to sign.');
    }
  }
  return { ok: true, amount: parsed.amount, atomic: parsed.atomic };
}

const nonblank = value => typeof value === 'string' && value.trim().length > 0;
const state = value => typeof value === 'string' ? value.trim().toLowerCase() : '';

// An identifier can help reconcile a lost reply without proving settlement.
export function paymentEvidence(value) {
  for (const receipt of [value?.receipt, value?.settle]) {
    if (nonblank(receipt)) return receipt;
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) || !Object.keys(receipt).length) continue;
    const txHash = value.txHash ?? value.transaction ?? value.settle?.transaction;
    const addHash = nonblank(txHash) && !receipt.txHash && !receipt.transaction && !receipt.reference;
    const addInvoice = nonblank(value.invoiceId) && !receipt.invoiceId;
    if (addHash || addInvoice) {
      return { ...receipt, ...(addHash ? { txHash } : {}), ...(addInvoice ? { invoiceId: value.invoiceId } : {}) };
    }
    return receipt;
  }
  if (value?.transaction != null || value?.reference != null) {
    const { httpStatus, headers, ...rawReceipt } = value;
    return rawReceipt;
  }
  if (value?.txHash || value?.invoiceId || value?.refund) {
    return {
      txHash: value.txHash ?? null, invoiceId: value.invoiceId ?? null,
      ...(value.refund ? { refund: value.refund } : {}),
    };
  }
  return null;
}

function paymentSignals(value) {
  const parts = [value, value?.receipt, value?.settle].filter(v => v && typeof v === 'object');
  const states = parts.flatMap(v => [v.paymentState, v.status, v.errorReason]).map(state);
  const pending = parts.some(v => v.uncertain === true || v.paymentUncertain === true || v.code === 'PaymentOutcomeUncertain'
    || v.signedStroops === UNCERTAIN_SIGNED_STROOPS || state(v.delivery) === 'checkout_in_progress')
    || states.some(s => /^(pending|submitted|processing|unknown|checkout_in_progress|verification_failed|settlement_pending|queued)$/.test(s));
  return { parts, states, pending };
}

const failureState = s => /^(failed|rejected|declined|cancell?ed|expired|unpaid|error|not_found)$/.test(s)
  || /^(payment_failed|settlement_failed|expired_unsubmitted|unpaid_expired|unexpected_settle_error)$/.test(s);

function successfulSettlement(value, network) {
  return value?.success === true && nonblank(value.transaction)
    && (network == null || value.network == null || value.network === network);
}

function checkoutResult(paid, signedRetry) {
  const receipt = paymentEvidence(paid);
  const { parts, states, pending } = paymentSignals(paid);
  // Explicit settlement takes precedence over HTTP 202 and delivery failures.
  if (parts.some(v => state(v.paymentState) === 'confirmed'
    || (v.status === 'success' && nonblank(v.method) && nonblank(v.reference))
    || successfulSettlement(v))) {
    return { receipt: receipt ?? { paymentState: 'confirmed' } };
  }

  const unsigned = states.includes('expired_unsubmitted')
    || parts.some(v => v.success === false && (v.signedStroops === '0' || v.paymentUncertain === false));
  const status = paid?.httpStatus ?? (Number.isInteger(paid?.status) ? paid.status : 200);
  if (!Number.isInteger(status)) {
    throw Object.assign(new Error('Invalid checkout status'), { paymentUncertain: true, receipt });
  }
  // Signed headers mean the request may already have reached the shop.
  const clientRefusal = !signedRetry && status >= 400 && status < 500 && !paid?.receipt && !paid?.settle
    && !paid?.txHash && !paid?.transaction && !paid?.reference && !paid?.refund
    && (paid?.signedStroops == null || paid.signedStroops === '0' || paid.signedStroops === 0);
  if (!pending && (unsigned || clientRefusal)) {
    throw new Error(clientRefusal ? `Checkout HTTP ${status}` : 'Payment rejected before signing');
  }

  const failed = parts.some(v => (Object.hasOwn(v, 'success') && v.success !== true)
    || Object.hasOwn(v, 'transaction')) // A valid x402 settlement already returned above.
    || states.some(failureState);
  // A signed retry can be the first request that actually transfers funds.
  // Keep its identifiers for reconciliation without treating them as proof.
  if (!pending && !failed && status >= 200 && status < 300 && status !== 202 && signedRetry) {
    const hasHash = nonblank(receipt?.txHash) || nonblank(paid.txHash)
      || (nonblank(receipt) && receipt !== paid.invoiceId && receipt !== paid.challengeId && /^[a-f0-9]{64}$/i.test(receipt));
    return { receipt, awaitingSettlement: !hasHash };
  }
  const identified = nonblank(receipt) || nonblank(receipt?.txHash);
  if (!pending && !failed && status < 400 && identified && (paid?.receipt || paid?.settle)) return { receipt };

  const message = status >= 400 ? `Checkout HTTP ${status}`
    : receipt ? 'Payment not confirmed' : 'Payment callback returned no receipt';
  throw Object.assign(new Error(message), { paymentUncertain: true, receipt });
}

const PRE_CONNECT_ERRORS = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'EHOSTUNREACH', 'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT', 'ERR_NON_PUBLIC_ADDRESS',
]);

function lostPaymentResponse(err) {
  const code = err?.cause?.code ?? err?.code;
  if (PRE_CONNECT_ERRORS.has(code) || err?.syscall === 'connect' || err?.cause?.syscall === 'connect') return false;
  return err?.checkoutSent || err?.name === 'AbortError' || err?.name === 'TimeoutError'
    || err?.name === 'NetworkError' || err?.name === 'FetchError'
    || (err?.name === 'SyntaxError' && /json/i.test(err.message))
    || /^(ECONNRESET|ECONNABORTED|EPIPE|ETIMEDOUT|UND_ERR_(SOCKET|HEADERS_TIMEOUT|BODY_TIMEOUT|ABORTED))$/.test(code)
    || /^(fetch failed|failed to fetch|network (request failed|error)|connection lost|socket hang up|terminated)$/i.test(err?.message);
}

async function withDeadline(work, ms, label) {
  if (!Number.isFinite(ms) || ms <= 0) return work();
  let timer;
  try {
    return await Promise.race([
      work(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`${label} timed out after ${ms} ms`);
          err.code = 'ETIMEDOUT';
          reject(err);
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs, label) {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timer;
  try {
    const callPromise = fetchImpl(url, {
      signal: ctrl?.signal,
      ...init,
      redirect: 'error',
    });
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return await callPromise;
    return await Promise.race([
      callPromise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          try { ctrl?.abort(); } catch {}
          const err = new Error(`${label} timed out after ${timeoutMs} ms`);
          err.code = 'ETIMEDOUT';
          reject(err);
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Parse JSON, but keep plain text and any bare number that JavaScript would round, such as a long order number. */
export function parseBody(text) {
  try {
    const value = JSON.parse(text);
    return typeof value === 'number' && String(value) !== text.trim() ? text : value;
  } catch { return text; }
}

// Checkout can retain a bounded prefix for reconciliation even if the stream breaks.
export async function readBody(res, timeoutMs, maxBodyBytes = DEFAULT_MAX_BODY_BYTES, signal, onText) {
  if (res?.body && typeof res.body.getReader === 'function' && !res.bodyUsed) {
    const reader = res.body.getReader();
    const cancel = (reason) => { void reader.cancel(reason).catch(() => {}); };
    const onAbort = () => cancel(signal.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const readAll = async () => {
        const decoder = new TextDecoder();
        let out = '';
        let bytes = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (bytes + value.byteLength > maxBodyBytes) {
            onText?.(out + decoder.decode(value.subarray(0, maxBodyBytes - bytes)));
            cancel('Response body exceeds the byte limit');
            return { body: null, tooLarge: true };
          }
          bytes += value.byteLength;
          out += decoder.decode(value, { stream: true });
          onText?.(out, false);
        }
        out += decoder.decode();
        onText?.(out, true);
        return { body: JSON.parse(out) };
      };
      return await withDeadline(readAll, timeoutMs, 'Response body read');
    } catch (err) {
      if (err?.code === 'ETIMEDOUT') {
        cancel(err);
        return { body: null, timedOut: true };
      }
      return { body: null, parseError: true };
    } finally {
      signal?.removeEventListener('abort', onAbort);
      reader.releaseLock();
    }
  }
  // Compatibility for injected fetch adapters that return parsed JSON.
  if (res?.body !== undefined || res?.bodyUsed) return { body: null, parseError: true };
  try {
    const target = typeof res?.clone === 'function' ? res.clone() : res;
    const body = await withDeadline(() => target.json(), timeoutMs, 'Response body read');
    if (new TextEncoder().encode(JSON.stringify(body)).byteLength > maxBodyBytes) {
      return { body: null, tooLarge: true };
    }
    return { body };
  } catch (err) {
    return err?.code === 'ETIMEDOUT' ? { body: null, timedOut: true } : { body: null, parseError: true };
  }
}

// Both MCP tools and guardedFetch can only send a GET without a body.
export function guardedGetIssue(commitment) {
  return commitment && (commitment.method !== 'GET' || commitment.bodyHash)
    ? 'The approved order must be a GET request without a body.'
    : null;
}

/**
 * @param {string} url
 * @param {object} opts
 * @param {number|string} opts.maxAmount hard budget in token units; use a decimal string for large values
 * @param {string} [opts.expectedMerchant] expected quote payee, overriding commitment.merchant
 * @param {string} [opts.expectedAsset] expected quote asset, overriding commitment.asset
 * @param {string} [opts.expectedNetwork] expected quote network, overriding commitment.network
 * @param {string} opts.purpose    buyer purpose, e.g. 'premium-market-signal'
 * @param {object} [opts.commitment] the approved order. The URL must match its origin, path and query.
 * @param {boolean} [opts.enforceCommitmentUrl] default true; false skips that URL check
 * @param {function} opts.pay      async ({url, amount, atomic, purpose, quote, verifyFinalQuote}) =>
 *                                 { receipt, headers? } — performs payment
 *                                 Use atomic for exact amounts; amount can be a decimal string.
 * @param {function} [opts.refreshQuote] optional pre-sign quote refresher
 * @param {number} [opts.timeoutMs] per-fetch and per-body read timeout (default 15000 ms)
 * @param {number} [opts.bodyTimeoutMs] override timeout specifically for reading response bodies
 * @param {number} [opts.maxBodyBytes] maximum response body size in bytes (default 1 MiB)
 * @param {function} [opts.fetchImpl]
 * @param {function} [opts.audit]  receives every decision
 */
export async function guardedFetch(url, {
  maxAmount,
  purpose,
  pay,
  commitment,
  enforceCommitmentUrl = true,
  expectedMerchant,
  expectedAsset,
  expectedNetwork,
  refreshQuote,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  bodyTimeoutMs,
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
  payTimeoutMs,
  fetchImpl = globalThis.fetch,
  audit,
} = {}) {
  const normalizedCommitment = commitment ? normalizePurchaseDescriptor(commitment) : null;
  const commitmentHash = normalizedCommitment ? computePurchaseCommitment(normalizedCommitment) : null;
  const maxAmountAtomic = parseAtomicPrice(maxAmount);
  if (!url || !purpose || typeof pay !== 'function') {
    throw new TypeError('guardedFetch(url, { maxAmount>0, purpose, pay }) required');
  }
  if (maxAmountAtomic === null) {
    throw new TypeError(
      'guardedFetch(url, { maxAmount>0, purpose, pay }) required: maxAmount must be a positive decimal token amount with at most 7 fractional digits (e.g. "0.01" or "3")',
    );
  }
  const target = new URL(url);
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) {
    throw new TypeError('guardedFetch requires an HTTP(S) URL without credentials');
  }
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new TypeError('maxBodyBytes must be a positive safe integer');
  }
  url = target.href;
  const effectiveBodyTimeout = bodyTimeoutMs ?? timeoutMs;
  const effectivePayTimeout = payTimeoutMs ?? timeoutMs;
  const log = async (event) => {
    try {
      await audit?.({ ...event, commitmentHash });
    } catch {
      console.warn('guardedFetch audit failed.');
    }
  };

  const requestIssue = guardedGetIssue(normalizedCommitment);
  if (requestIssue) {
    log({ type: 'guarded-fetch', url, purpose, decision: 'reject', reason: 'commitment-method-mismatch' });
    return {
      decision: 'reject',
      code: 'MandateMismatch',
      enforcementLayer: 'layer1_sdk_presign',
      amount: null,
      purpose,
      commitmentHash,
      receipt: null,
      data: null,
      status: 402,
      reason: requestIssue,
    };
  }

  if (enforceCommitmentUrl && normalizedCommitment) {
    const actualOrigin = `${target.protocol}//${target.host}`.toLowerCase();
    const actualQuery = canonicalizeQuery(target.search);
    if (
      actualOrigin !== normalizedCommitment.origin
      || target.pathname !== purchasePathname(normalizedCommitment.origin, normalizedCommitment.path)
      || actualQuery !== (normalizedCommitment.query ?? '')
    ) {
      log({ type: 'guarded-fetch', url, purpose, decision: 'reject', reason: 'commitment-url-mismatch' });
      return {
        decision: 'reject',
        code: 'MandateMismatch',
        enforcementLayer: 'layer1_sdk_presign',
        amount: null,
        purpose,
        commitmentHash,
        receipt: null,
        data: null,
        status: 402,
        reason: `Pre-sign MandateMismatch: request URL (${actualOrigin}${target.pathname}${actualQuery ? `?${actualQuery}` : ''}) differs from buyer commitment.`,
      };
    }
  }

  let first;
  try {
    first = await fetchWithTimeout(fetchImpl, url, null, timeoutMs, 'Initial fetch');
  } catch (err) {
    const isTimeout = err?.code === 'ETIMEDOUT' || err?.name === 'AbortError' || /timed out/i.test(String(err?.message || ''));
    const reason = isTimeout
      ? `initial fetch timed out: ${err?.message || err}`
      : `initial fetch failed: ${err?.message || err}`;
    log({ type: 'guarded-fetch', url, purpose, decision: 'reject', reason: isTimeout ? 'initial-timeout' : 'initial-fetch-error' });
    return { decision: 'reject', amount: null, purpose, commitmentHash, receipt: null, data: null, status: null, reason };
  }

  if (first.status === 200) {
    const { body: data, timedOut, parseError, tooLarge } = await readBody(first, effectiveBodyTimeout, maxBodyBytes);
    if (tooLarge) {
      log({ type: 'guarded-fetch', url, purpose, decision: 'reject', amount: 0, reason: 'body-too-large' });
      return {
        decision: 'reject', amount: 0, purpose, commitmentHash, receipt: null, data: null, status: 200,
        reason: `Response body exceeds the ${maxBodyBytes}-byte limit. No payment was made.`,
      };
    }
    if (timedOut) {
      log({ type: 'guarded-fetch', url, purpose, decision: 'reject', amount: 0, reason: 'body-timeout' });
      return {
        decision: 'reject',
        amount: 0,
        purpose,
        commitmentHash,
        receipt: null,
        data: null,
        status: 200,
        reason: 'Timed out reading response body; no payment was made.',
      };
    }
    if (parseError) {
      log({ type: 'guarded-fetch', url, purpose, decision: 'reject', amount: 0, reason: 'invalid-free-json' });
      return {
        decision: 'reject',
        amount: 0,
        purpose,
        commitmentHash,
        receipt: null,
        data: null,
        status: 200,
        reason: 'Malformed JSON in response body; no payment was made.',
      };
    }
    log({ type: 'guarded-fetch', url, purpose, decision: 'allow', amount: 0, reason: 'free' });
    return { decision: 'allow', amount: 0, purpose, receipt: null, data, status: 200 };
  }
  if (first.status !== 402) {
    void first.body?.cancel?.().catch(() => {});
    log({ type: 'guarded-fetch', url, purpose, decision: 'reject', reason: `http-${first.status}` });
    return { decision: 'reject', amount: null, purpose, receipt: null, data: null, status: first.status, reason: `unexpected HTTP ${first.status}` };
  }

  const { body: quoteBody, timedOut: quoteTimedOut, tooLarge: quoteTooLarge } = await readBody(first, effectiveBodyTimeout, maxBodyBytes);
  if (quoteTooLarge) {
    log({ type: 'guarded-fetch', url, purpose, decision: 'reject', reason: 'quote-body-too-large' });
    return {
      decision: 'reject', code: 'InvalidQuoteAmount', enforcementLayer: 'layer1_sdk_presign',
      amount: null, purpose, commitmentHash, receipt: null, data: null, status: 402,
      reason: `402 quote body exceeds the ${maxBodyBytes}-byte limit. Payment was not attempted.`,
    };
  }
  if (quoteTimedOut) {
    log({ type: 'guarded-fetch', url, purpose, decision: 'reject', reason: 'quote-body-timeout' });
    return {
      decision: 'reject',
      code: 'InvalidQuoteAmount',
      enforcementLayer: 'layer1_sdk_presign',
      amount: null,
      purpose,
      commitmentHash,
      receipt: null,
      data: null,
      status: 402,
      reason: 'Timed out reading 402 quote body; payment not attempted.',
    };
  }

  const binding = { expectedMerchant, expectedAsset, expectedNetwork, commitment };
  const quote = parseQuote(first, quoteBody, { ...binding, maxAtomic: maxAmountAtomic });
  if (!quote) {
    log({ type: 'guarded-fetch', url, purpose, decision: 'reject', reason: 'unparseable-402' });
    return {
      decision: 'reject', code: 'InvalidQuoteAmount', enforcementLayer: 'layer1_sdk_presign',
      amount: null, purpose, commitmentHash, receipt: null, data: null, status: 402,
      reason: 'could not parse 402 quote; refusing to pay blind',
    };
  }
  const bindingIssue = quoteBindingIssue(quote, binding);
  if (bindingIssue) {
    log({ type: 'guarded-fetch', url, purpose, decision: 'reject', amount: quote.amount, reason: 'quote-binding-mismatch' });
    return {
      decision: 'reject', code: bindingIssue.code, enforcementLayer: 'layer1_sdk_presign',
      amount: quote.amount, purpose, commitmentHash, receipt: null, data: null, status: 402,
      reason: `${bindingIssue.message} Payment not attempted.`,
    };
  }
  if (commitment && quote.atomic > BigInt(commitment.amountBoundStroops)) {
    log({ type: 'guarded-fetch', url, purpose, decision: 'reject', amount: quote.amount, reason: 'over-commitment' });
    return {
      decision: 'reject',
      code: 'QuoteAmountExceeded',
      enforcementLayer: 'layer1_sdk_presign',
      amount: quote.amount,
      purpose,
      commitmentHash,
      receipt: null,
      data: null,
      status: 402,
      reason: 'Quote exceeds the buyer-approved price limit. Payment not attempted.',
    };
  }
  if (quote.atomic > maxAmountAtomic) {
    log({ type: 'guarded-fetch', url, purpose, decision: 'reject', amount: quote.amount, maxAmount, reason: 'over-budget' });
    return {
      decision: 'reject',
      code: 'QuoteAmountExceeded',
      enforcementLayer: 'layer1_sdk_presign',
      amount: quote.amount,
      purpose,
      commitmentHash,
      receipt: null,
      data: null,
      status: 402,
      reason: `quote ${quote.amount} exceeds maxAmount ${maxAmount}; payment not attempted`,
    };
  }

  const verifyFinalQuote = (candidate) => {
    // The raw request can omit an expiry inherited from its challenge or envelope.
    const expiryError = expiryIssue(quote.expiresMs);
    if (expiryError) throw new Error(expiryError);
    return assertFinalQuote(candidate, {
      expectedAtomic: quote.atomic,
      maxAmount,
      ...binding,
      commitmentHash,
    });
  };

  if (!expiryIssue(quote.expiresMs) && typeof refreshQuote === 'function') {
    try {
      const latestQuote = await withDeadline(
        () => refreshQuote({ url, amount: quote.amount, quote: quote.raw }),
        timeoutMs,
        'Pre-payment quote check',
      );
      verifyFinalQuote(latestQuote);
    } catch (err) {
      log({ type: 'guarded-fetch', url, purpose, decision: 'reject', amount: quote.amount, reason: 'quote-changed-pre-pay' });
      return {
        decision: 'reject',
        amount: quote.amount,
        purpose,
        commitmentHash,
        receipt: null,
        data: null,
        status: 402,
        reason: `pre-payment quote check failed: ${err?.message || err}`,
      };
    }
  }

  // Refresh may have taken long enough for the original offer to expire.
  const expiryError = expiryIssue(quote.expiresMs);
  if (expiryError) {
    log({ type: 'guarded-fetch', url, purpose, decision: 'reject', amount: quote.amount, reason: 'invalid-quote-expiry' });
    return {
      decision: 'reject', code: 'PaymentRejected', enforcementLayer: 'layer1_sdk_presign',
      amount: quote.amount, purpose, commitmentHash, receipt: null, data: null, status: 402,
      reason: expiryError,
    };
  }
  let paid, receipt, awaitingSettlement, signedRetry, invalidHeaders;
  try {
    paid = await withDeadline(
      () => pay({
        url,
        amount: quote.amount,
        atomic: quote.atomic,
        purpose,
        commitment,
        commitmentHash,
        protocol: quote.protocol,
        mppChallenge: quote.mppChallenge ?? null,
        quote: quote.raw,
        verifyFinalQuote,
      }),
      effectivePayTimeout,
      'Payment callback',
    );
    // A malformed delivery header says nothing about the payment that just returned.
    if (paid?.headers != null) {
      try {
        const headers = new Headers(paid.headers);
        signedRetry = /^Payment\s+\S/i.test(headers.get('authorization') ?? '') || nonblank(headers.get('payment-signature'));
      } catch { invalidHeaders = true; }
    }
    ({ receipt, awaitingSettlement } = checkoutResult(paid, signedRetry));
  } catch (err) {
    const isTimeout = err?.code === 'ETIMEDOUT';
    const attached = paymentEvidence(err);
    const paymentUncertain = err?.code === 'PaymentOutcomeUncertain' || err?.paymentUncertain === true
      || Boolean(attached && (err?.receipt || err?.settle)) || lostPaymentResponse(err);
    const partialReceipt = paymentUncertain ? attached ?? paymentEvidence(err?.details) : null;
    // A string receipt cannot carry the separate checkout invoice ID.
    const lookupInvoice = partialReceipt?.invoiceId ?? paid?.invoiceId ?? err?.invoiceId ?? err?.details?.invoiceId;
    const errMsg = String(err?.message || err);
    const sorobanMatch = classifySorobanContractError(errMsg);
    const errCode = paymentUncertain
      ? 'PaymentOutcomeUncertain'
      : typeof err?.code === 'string' && Object.hasOwn(PROBLEM_CATALOG, err.code)
        ? err.code
        : sorobanMatch
          ? sorobanMatch.code
          : 'PaymentRejected';
    const sorobanErrorCode = Number.isInteger(err?.sorobanErrorCode)
      ? err.sorobanErrorCode
      : (sorobanMatch?.sorobanErrorCode ?? SOROBAN_CODE_BY_NAME[errCode] ?? null);
    const reason = isTimeout ? `payment callback timed out (${err.message})` : errMsg;
    log({
      type: 'guarded-fetch',
      url,
      purpose,
      decision: 'reject',
      amount: quote.amount,
      receipt: partialReceipt,
      reason: isTimeout ? 'payment-timeout' : errMsg,
    });
    return {
      decision: 'reject',
      code: errCode,
      ...(sorobanErrorCode !== null ? { sorobanErrorCode } : {}),
      enforcementLayer: paymentUncertain
        ? 'settlement_confirmation'
        : Object.hasOwn(SOROBAN_CODE_BY_NAME, errCode)
          ? 'layer2_soroban_check_auth'
          : 'layer1_sdk_presign',
      amount: quote.amount,
      purpose,
      commitmentHash,
      receipt: partialReceipt,
      ...(paymentUncertain ? { paymentUncertain: true, signedStroops: UNCERTAIN_SIGNED_STROOPS } : {}),
      ...(paymentUncertain && nonblank(lookupInvoice) ? { invoiceId: lookupInvoice } : {}),
      data: null,
      status: paymentUncertain ? 504 : 402,
      reason: paymentUncertain
        ? `${reason}; outcome uncertain. Check any payment receipt and verify wallet or ledger state before retrying.`
        : `payment blocked: ${reason}`,
    };
  }

  let retry, mppReceipt, settle, unconfirmedHeader;
  if (invalidHeaders) return deliveryFailure('invalid-delivery-headers', 'Invalid delivery headers.');
  const checkoutMismatch = (auditReason, message, unsentReason = 'The payment details changed.') => {
    log({ type: 'guarded-fetch', url, purpose, decision: 'reject', amount: quote.amount, receipt, reason: auditReason });
    const common = {
      decision: 'reject', amount: quote.amount, purpose, commitmentHash, data: null, status: 402,
    };
    if (awaitingSettlement) {
      const invoiceId = receipt?.invoiceId ?? paid?.invoiceId;
      return {
        ...common, code: 'PaymentRejected', enforcementLayer: 'layer1_sdk_presign', receipt: null,
        ...(nonblank(invoiceId) ? { invoiceId } : {}),
        reason: `${unsentReason} The signed request was not sent.`,
      };
    }
    return { ...common, receipt, reason: `${message} Check the receipt before retrying.` };
  };
  if (paid?.finalQuote !== undefined) {
    try {
      verifyFinalQuote(paid.finalQuote);
    } catch (err) {
      const postPayMsg = String(err?.message || err).replace(
        /before signing;\s*refusing to sign\.?/i,
        'after the payment callback returned.',
      );
      return checkoutMismatch('final-quote-mismatch', postPayMsg);
    }
  }
  if (paid?.amount !== undefined && parseAtomicPrice(paid.amount) !== quote.atomic) {
    return checkoutMismatch('paid-amount-mismatch', 'Payment callback reported an amount different from the approved quote.');
  }

  function deliveryFailure(auditReason, message, data = null, status = retry?.status ?? null) {
    log({ type: 'guarded-fetch', url, purpose, protocol: quote.protocol, decision: 'reject', amount: quote.amount, receipt, reason: auditReason });
    const common = {
      decision: 'reject', protocol: quote.protocol, amount: quote.amount, purpose, commitmentHash, receipt,
    };
    if (awaitingSettlement && !mppReceipt && !settle) {
      const invoiceId = receipt?.invoiceId ?? paid?.invoiceId;
      return {
        ...common, code: 'PaymentOutcomeUncertain', enforcementLayer: 'settlement_confirmation',
        paymentUncertain: true, signedStroops: UNCERTAIN_SIGNED_STROOPS,
        ...(nonblank(invoiceId) ? { invoiceId } : {}),
        data: null, status: 504,
        reason: `${message} Payment is unconfirmed. Check the invoice or ledger before retrying.`,
      };
    }
    return {
      ...common, code: 'DeliveryVerificationFailed', enforcementLayer: 'delivery_verification',
      ...(mppReceipt ? { mppReceipt } : {}), ...(settle ? { settle } : {}),
      data, status, reason: `${message} Check the payment receipt before retrying.`,
    };
  }
  // A signed GET can initiate payment after a slow callback, even without a finalQuote.
  // Confirmed checkouts still need delivery after their offer expires.
  if (awaitingSettlement) {
    const issue = expiryIssue(quote.expiresMs);
    if (issue) return checkoutMismatch('invalid-quote-expiry', issue, issue);
  }
  // Recover settlement headers before reading a body that may stall or break.
  let rawReceipt, rawSettle;
  try {
    retry = await fetchWithTimeout(fetchImpl, url, { headers: paid?.headers || {} }, timeoutMs, 'Delivery fetch');
    rawReceipt = retry?.headers?.get?.('payment-receipt');
    rawSettle = retry?.headers?.get?.('payment-response');
  } catch { retry = null; }
  if (!Number.isInteger(retry?.status)) return deliveryFailure('delivery-unknown', 'Delivery could not be confirmed.');

  if (rawReceipt != null) {
    try {
      const parsed = deserializeMppReceipt(rawReceipt);
      if (parsed.method === 'stellar' && nonblank(parsed.reference)) mppReceipt = parsed;
    } catch { /* An unreadable receipt does not prove settlement. */ }
  }
  if (nonblank(rawSettle) && /^[A-Za-z0-9+/_-]+={0,2}$/.test(rawSettle)) {
    try {
      const parsed = JSON.parse(Buffer.from(rawSettle, 'base64').toString('utf8'));
      if (successfulSettlement(parsed, quote.network)) settle = parsed;
      else if (awaitingSettlement && quote.protocol === 'x402' && parsed?.success === false
        && (!parsed.network || parsed.network === quote.network)) {
        unconfirmedHeader = parsed;
        // Preserve the reconciliation ID even if reading the body fails.
        if (nonblank(parsed.transaction)) {
          receipt = { ...(typeof receipt === 'object' ? receipt : {}), txHash: parsed.transaction };
        }
      }
    } catch { /* An unreadable settlement does not prove payment. */ }
  }
  const { body: data, timedOut, parseError, tooLarge } = await readBody(retry, effectiveBodyTimeout, maxBodyBytes)
    .catch(() => ({ parseError: true }));
  if (tooLarge) return deliveryFailure('delivery-body-too-large', `Delivery body exceeds the ${maxBodyBytes}-byte limit.`);
  if (timedOut) return deliveryFailure('delivery-body-timeout', 'Timed out reading delivery response.');
  if (retry.status === 200 && parseError) {
    return deliveryFailure('invalid-delivery-json', 'Malformed or unreadable delivery JSON.');
  }

  const { parts, pending, states } = paymentSignals(data);
  const failed = states.some(failureState) || parts.some(v => v.ok === false || v.success === false
    || failureState(state(v.delivery)) || nonblank(v.errorReason) || nonblank(v.error));
  if (awaitingSettlement && !mppReceipt && !settle) {
    const invoiceId = [receipt?.invoiceId, paid?.invoiceId, ...parts.map(v => v.invoiceId)].find(nonblank);
    const reportedHash = [data?.settledTxHash, data?.mppSettlement?.txHash, data?.txHash, data?.receipt?.txHash].find(nonblank);
    const txHash = reportedHash ?? parts.filter(v => !v.network || v.network === quote.network).map(v => v.transaction).find(nonblank);
    if (txHash || (invoiceId && !receipt?.invoiceId)) {
      receipt = { ...(typeof receipt === 'object' ? receipt : {}), ...(invoiceId ? { invoiceId } : {}), ...(txHash ? { txHash } : {}) };
    }
    // A pending hash can help with lookup but does not prove settlement.
    if (pending) return deliveryFailure('settlement-pending', 'Payment confirmation is pending.');
    settle = parts.find(part => successfulSettlement(part, quote.network));
    if (!settle && (unconfirmedHeader || failed)) {
      return deliveryFailure('settlement-failed', 'The merchant reported a failure.');
    }
    if (!settle && retry.status === 202 && !parts.some(part => state(part.paymentState) === 'confirmed')) {
      return deliveryFailure('settlement-pending', 'Payment confirmation is pending.');
    }
    // An x402 transaction field needs a successful settlement, even on HTTP 200.
    if (reportedHash) awaitingSettlement = false;
    const lookupOnly = (nonblank(data?.invoiceId) || nonblank(data?.transaction))
      && Object.keys(data).every(key => key === 'invoiceId' || key === 'transaction');
    if (!settle && retry.status === 200 && (lookupOnly || data == null || (typeof data === 'string' && !data.trim()))) {
      return deliveryFailure('delivery-missing', 'The merchant returned no product.');
    }
  }
  // After a confirmed payment, a plain status such as "cancelled" can be product data.
  const undelivered = (settle || mppReceipt)
    ? parts.some(v => v.ok === false || v.success === false || failureState(state(v.delivery)))
    : failed || pending;
  if (signedRetry && retry.status === 200 && undelivered) {
    return deliveryFailure('delivery-incomplete', 'The merchant did not confirm delivery.', null, 502);
  }
  if (retry.status === 200 && rawReceipt != null && !mppReceipt && (quote.protocol === 'mpp' || awaitingSettlement)) {
    return deliveryFailure('invalid-mpp-receipt-header', 'Malformed MPP Payment-Receipt header in HTTP 200 delivery response.', null, 502);
  }
  if (retry.status === 200 && rawSettle != null && !settle && (quote.protocol === 'x402' || awaitingSettlement)) {
    return deliveryFailure('invalid-x402-settlement', 'Invalid PAYMENT-RESPONSE header in HTTP 200 delivery response.', null, 502);
  }
  if (retry.status !== 200) {
    const nextQuote = retry.status === 402 ? parseQuote(retry, data) : null;
    const message = nextQuote && nextQuote.atomic !== quote.atomic
      ? `Price changed from ${quote.amount} to ${nextQuote.amount}.`
      : `Merchant returned HTTP ${retry.status}.`;
    return deliveryFailure('delivery-http-error', message, data);
  }
  log({ type: 'guarded-fetch', url, purpose, protocol: quote.protocol, decision: 'allow', amount: quote.amount, receipt });
  return {
    decision: 'allow', protocol: quote.protocol, amount: quote.amount, purpose, commitmentHash, receipt,
    ...(mppReceipt ? { mppReceipt } : {}), ...(settle ? { settle } : {}), data, status: retry.status,
  };
}
