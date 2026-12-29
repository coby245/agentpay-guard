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
} from './purchase-commitment.mjs';
import { deserializeMppChallenge, deserializeMppReceipt } from './mpp-wire.mjs';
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

// A 402 may list several offers. Take the first one that fits the approved order
// and its limits. If none fits, keep the first so the caller reports why.
function chooseOffer(accepts, limits) {
  if (!limits) return accepts[0];
  const caps = [limits.maxAtomic, limits.commitment?.amountBoundStroops].filter((v) => v != null).map(BigInt);
  const fits = (offer) => {
    const atomic = offer?.amount ?? offer?.maxAmountRequired;
    return validAtomicInt(atomic)
      && !quoteBindingIssue(offer, limits)
      && caps.every((cap) => BigInt(atomic) <= cap)
      && (limits.expectedAtomic == null || BigInt(atomic) === BigInt(limits.expectedAtomic));
  };
  return accepts.find(fits) ?? accepts[0];
}

function parseQuote(res, body, limits) {
  // 1. x402 v2: base64 JSON in the payment-required header.
  const header = res?.headers?.get?.('payment-required') || res?.headers?.get?.('x-payment-required');
  const wwwAuth = res?.headers?.get?.('www-authenticate');
  let req = body;
  let atomic = null;
  let protocol = 'json-402';
  let mppChallenge = null;
  if (header) {
    try {
      const decoded = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
      req = (Array.isArray(decoded.accepts) && chooseOffer(decoded.accepts, limits)) || decoded;
      const rawAtomic = req.amount ?? req.maxAmountRequired;
      if (!validAtomicInt(rawAtomic)) return null;
      atomic = BigInt(rawAtomic);
      protocol = 'x402';
    } catch {
      return null;
    }
  } else if (wwwAuth && /\bpayment\s+/i.test(wwwAuth)) {
    // 2. MPP (`draft-httpauth-payment` / `@stellar/mpp` `draft-stellar-charge-00`):
    //    `WWW-Authenticate: Payment id="...", realm="...", method="stellar", intent="charge", request="..."`
    try {
      const challenge = deserializeMppChallenge(wwwAuth, {
        preferredMethod: 'stellar',
        preferredIntent: 'charge',
      });
      if (challenge.method !== 'stellar' || challenge.intent !== 'charge') return null;
      req = challenge.request;
      if (!validAtomicInt(req?.amount)) return null;
      atomic = BigInt(req.amount);
      protocol = 'mpp';
      mppChallenge = challenge;
    } catch {
      return null;
    }
  } else if (
    body
    && typeof body === 'object'
    && (
      (Number(body.x402Version) >= 1 && Array.isArray(body.accepts))
      || (typeof body.scheme === 'string' && typeof body.payTo === 'string' && typeof body.asset === 'string')
    )
  ) {
    // 3. Direct x402 v2 PaymentRequired / PaymentRequirements object (e.g. `verifyFinalQuote(quote)`).
    req = Array.isArray(body.accepts) ? (chooseOffer(body.accepts, limits) || body) : body;
    const rawAtomic = req.amount ?? req.maxAmountRequired;
    if (!validAtomicInt(rawAtomic)) return null;
    atomic = BigInt(rawAtomic);
    protocol = 'x402';
  } else if (
    body
    && typeof body === 'object'
    && (
      (body.method === 'stellar' && body.intent === 'charge' && body.request && typeof body.request === 'object')
      || (typeof body.currency === 'string' && typeof body.recipient === 'string')
    )
  ) {
    // 4. Direct MPP challenge or `challenge.request` object (e.g. `verifyFinalQuote(quote)`).
    req = body.request && typeof body.request === 'object' ? body.request : body;
    if (!validAtomicInt(req.amount)) return null;
    atomic = BigInt(req.amount);
    protocol = 'mpp';
    if (body.method === 'stellar' && body.intent === 'charge') mppChallenge = body;
  } else {
    // 5. 402-style JSON body (this repo's merchant).
    const decimal = body?.priceXLM ?? body?.invoice?.priceXLM ?? body?.amount;
    const rawAtomic = body?.amountStroops ?? body?.atomic ?? body?.maxAmountRequired;
    atomic = parseAtomicPrice(decimal);
    if (atomic === null && validAtomicInt(rawAtomic)) atomic = BigInt(rawAtomic);
  }
  if (atomic === null) return null;
  return {
    protocol,
    amount: quoteAmount(atomic),
    raw: req,
    atomic,
    payTo: req?.payTo ?? req?.recipient ?? body?.destination ?? body?.invoice?.destination ?? body?.merchant ?? null,
    asset: req?.asset ?? req?.currency ?? body?.asset ?? body?.tokenSac ?? null,
    network: req?.network ?? req?.methodDetails?.network ?? body?.network ?? null,
    ...(mppChallenge ? { mppChallenge } : {}),
  };
}

function quoteBindingIssue(quote, { expectedMerchant, expectedAsset, expectedNetwork, commitment }) {
  const merchant = expectedMerchant ?? commitment?.merchant;
  const asset = expectedAsset ?? commitment?.asset;
  const network = expectedNetwork ?? commitment?.network;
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
  const expiresAt = finalQuote?.expiresAt ?? finalQuote?.invoice?.expiresAt;
  if (expiresAt !== undefined && expiresAt !== null) {
    const expiryMs = Date.parse(String(expiresAt));
    if (!Number.isFinite(expiryMs)) {
      throw new Error('Final invoice quote has a malformed expiry timestamp; refusing to sign.');
    }
    if (expiryMs <= Date.now()) {
      throw new Error('Final invoice quote has already expired; refusing to sign.');
    }
  }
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
    if (nonblank(txHash) && !receipt.txHash && !receipt.transaction && !receipt.reference) return { ...receipt, txHash };
    return receipt;
  }
  if (value?.transaction != null || value?.reference != null) {
    const { httpStatus, ...rawReceipt } = value;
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

function confirmedReceipt(paid) {
  const receipt = paymentEvidence(paid);
  const parts = [paid, paid?.receipt, paid?.settle].filter(v => v && typeof v === 'object');
  // Explicit settlement takes precedence over HTTP 202 and delivery failures.
  if (parts.some(v => state(v.paymentState) === 'confirmed'
    || (v.status === 'success' && nonblank(v.method) && nonblank(v.reference))
    || (v.success === true && nonblank(v.transaction)))) {
    return receipt ?? { paymentState: 'confirmed' };
  }

  const states = parts.flatMap(v => [v.paymentState, v.status, v.errorReason]).map(state);
  const pending = parts.some(v => v.paymentUncertain === true || v.code === 'PaymentOutcomeUncertain'
    || v.signedStroops === UNCERTAIN_SIGNED_STROOPS || state(v.delivery) === 'checkout_in_progress')
    || states.some(s => /^(pending|submitted|processing|unknown|checkout_in_progress|verification_failed|settlement_pending|queued)$/.test(s));
  const unsigned = states.includes('expired_unsubmitted')
    || parts.some(v => v.success === false && (v.signedStroops === '0' || v.paymentUncertain === false));
  const status = paid?.httpStatus ?? (Number.isInteger(paid?.status) ? paid.status : 200);
  const clientRefusal = status >= 400 && status < 500 && !paid?.receipt && !paid?.settle
    && !paid?.txHash && !paid?.transaction && !paid?.reference && !paid?.refund && !(paid?.signedStroops > 0);
  if (!pending && (unsigned || clientRefusal)) {
    throw new Error(clientRefusal ? `Checkout HTTP ${status}` : 'Payment rejected before signing');
  }

  const failed = parts.some(v => (Object.hasOwn(v, 'success') && v.success !== true)
    || Object.hasOwn(v, 'transaction')) // A valid x402 settlement already returned above.
    || states.some(s => /^(failed|rejected|error|not_found|payment_failed)$/.test(s));
  // An invoice alone on HTTP 202 only identifies the outstanding order.
  const identified = nonblank(receipt) || nonblank(receipt?.txHash)
    || (status !== 202 && nonblank(receipt?.invoiceId));
  if (!pending && !failed && status < 400 && identified && (paid?.receipt || paid?.settle)) return receipt;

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
  const log = (e) => { try { audit?.(e); } catch {} };

  // This client only sends GET without a body, so it cannot buy any other approved request.
  if (normalizedCommitment && (normalizedCommitment.method !== 'GET' || normalizedCommitment.bodyHash)) {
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
      reason: 'Pre-sign MandateMismatch: the approved order is not a GET request without a body, which is all this client sends.',
    };
  }

  if (enforceCommitmentUrl && normalizedCommitment) {
    const actualOrigin = `${target.protocol}//${target.host}`.toLowerCase();
    const actualQuery = canonicalizeQuery(target.search);
    if (
      actualOrigin !== normalizedCommitment.origin
      || target.pathname !== normalizedCommitment.path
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

  const verifyFinalQuote = (candidate) =>
    assertFinalQuote(candidate, {
      expectedAtomic: quote.atomic,
      maxAmount,
      ...binding,
      commitmentHash,
    });

  if (typeof refreshQuote === 'function') {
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

  let paid, receipt;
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
    receipt = confirmedReceipt(paid);
  } catch (err) {
    const isTimeout = err?.code === 'ETIMEDOUT';
    const attached = paymentEvidence(err);
    const paymentUncertain = err?.code === 'PaymentOutcomeUncertain' || err?.paymentUncertain === true
      || Boolean(attached && (err?.receipt || err?.settle)) || lostPaymentResponse(err);
    const partialReceipt = paymentUncertain ? attached ?? paymentEvidence(err?.details) : null;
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
      data: null,
      status: paymentUncertain ? 504 : 402,
      reason: paymentUncertain
        ? `${reason}; outcome uncertain. Check any payment receipt and verify wallet or ledger state before retrying.`
        : `payment blocked: ${reason}`,
    };
  }

  if (paid?.finalQuote !== undefined) {
    try {
      verifyFinalQuote(paid.finalQuote);
    } catch (err) {
      const postPayMsg = String(err?.message || err).replace(
        /before signing;\s*refusing to sign\.?/i,
        'after payment callback returned; refusing delivery.',
      );
      log({ type: 'guarded-fetch', url, purpose, decision: 'reject', amount: quote.amount, receipt, reason: 'final-quote-mismatch' });
      return {
        decision: 'reject',
        amount: quote.amount,
        purpose,
        commitmentHash,
        receipt,
        data: null,
        status: 402,
        reason: `${postPayMsg} Check the receipt before retrying.`,
      };
    }
  }
  if (paid?.amount !== undefined) {
    const mismatch = parseAtomicPrice(paid.amount) !== quote.atomic;
    if (mismatch) {
      log({ type: 'guarded-fetch', url, purpose, decision: 'reject', amount: quote.amount, receipt, reason: 'paid-amount-mismatch' });
      return {
        decision: 'reject',
        amount: quote.amount,
        purpose,
        commitmentHash,
        receipt,
        data: null,
        status: 402,
        reason: 'Payment callback reported an amount different from the approved quote. Check the receipt before retrying.',
      };
    }
  }
  let retry;
  try {
    retry = await fetchWithTimeout(fetchImpl, url, { headers: paid?.headers || {} }, timeoutMs, 'Delivery fetch');
  } catch {
    log({ type: 'guarded-fetch', url, purpose, decision: 'reject', amount: quote.amount, receipt, reason: 'delivery-unknown' });
    return {
      decision: 'reject',
      code: 'DeliveryVerificationFailed',
      enforcementLayer: 'delivery_verification',
      amount: quote.amount,
      purpose,
      commitmentHash,
      receipt,
      data: null,
      status: null,
      reason: 'Delivery could not be confirmed. Check the payment receipt before retrying.',
    };
  }
  let mppReceipt = null;
  let mppReceiptMalformed = false;
  const rawReceiptHeader = retry?.headers?.get?.('payment-receipt');
  if (rawReceiptHeader) {
    try {
      mppReceipt = deserializeMppReceipt(rawReceiptHeader);
    } catch {
      mppReceiptMalformed = true;
    }
  }
  const {
    body: data, timedOut: deliveryTimedOut, parseError: deliveryParseError, tooLarge: deliveryTooLarge,
  } = await readBody(retry, effectiveBodyTimeout, maxBodyBytes);
  if (deliveryTooLarge) {
    log({ type: 'guarded-fetch', url, purpose, decision: 'reject', amount: quote.amount, receipt, reason: 'delivery-body-too-large' });
    return {
      decision: 'reject', code: 'DeliveryVerificationFailed', enforcementLayer: 'delivery_verification',
      amount: quote.amount, purpose, commitmentHash, receipt,
      ...(mppReceipt ? { mppReceipt } : {}),
      data: null, status: retry.status,
      reason: `Delivery body exceeds the ${maxBodyBytes}-byte limit. Check the payment receipt before retrying.`,
    };
  }
  if (deliveryTimedOut) {
    log({ type: 'guarded-fetch', url, purpose, decision: 'reject', amount: quote.amount, receipt, reason: 'delivery-body-timeout' });
    return {
      decision: 'reject',
      code: 'DeliveryVerificationFailed',
      enforcementLayer: 'delivery_verification',
      amount: quote.amount,
      purpose,
      commitmentHash,
      receipt,
      ...(mppReceipt ? { mppReceipt } : {}),
      data: null,
      status: retry.status,
      reason: 'Timed out reading delivery response after payment. Check the payment receipt before retrying.',
    };
  }
  if (retry.status === 200 && deliveryParseError) {
    log({ type: 'guarded-fetch', url, purpose, decision: 'reject', amount: quote.amount, receipt, reason: 'invalid-delivery-json' });
    return {
      decision: 'reject',
      code: 'DeliveryVerificationFailed',
      enforcementLayer: 'delivery_verification',
      amount: quote.amount,
      purpose,
      commitmentHash,
      receipt,
      ...(mppReceipt ? { mppReceipt } : {}),
      data: null,
      status: retry.status,
      reason: 'Malformed or unreadable delivery JSON after payment. Check the payment receipt before retrying.',
    };
  }
  if (retry.status === 200 && quote.protocol === 'mpp' && mppReceiptMalformed) {
    log({ type: 'guarded-fetch', url, purpose, decision: 'reject', amount: quote.amount, receipt, reason: 'invalid-mpp-receipt-header' });
    return {
      decision: 'reject',
      code: 'DeliveryVerificationFailed',
      enforcementLayer: 'delivery_verification',
      protocol: quote.protocol,
      amount: quote.amount,
      purpose,
      commitmentHash,
      receipt,
      data: null,
      status: 502,
      reason: 'Malformed MPP Payment-Receipt header in HTTP 200 delivery response. Check the payment receipt before retrying.',
    };
  }
  const ok = retry.status === 200;
  const nextQuote = retry.status === 402 ? parseQuote(retry, data) : null;
  const changed = nextQuote && nextQuote.atomic !== quote.atomic;
  log({ type: 'guarded-fetch', url, purpose, protocol: quote.protocol, decision: ok ? 'allow' : 'reject', amount: quote.amount, receipt });
  return {
    decision: ok ? 'allow' : 'reject',
    protocol: quote.protocol,
    amount: quote.amount,
    purpose,
    commitmentHash,
    receipt,
    ...(mppReceipt ? { mppReceipt } : {}),
    data,
    status: retry.status,
    ...(ok ? {} : {
      code: 'DeliveryVerificationFailed',
      enforcementLayer: 'delivery_verification',
      reason: changed
        ? `Price changed from ${quote.amount} to ${nextQuote.amount}. Check the receipt before paying again.`
        : `Merchant returned HTTP ${retry.status} after payment. Check the receipt before retrying.`,
    }),
  };
}
