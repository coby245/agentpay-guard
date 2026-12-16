// guardedFetch — one-function SDK surface for AgentPay Guard.
//
// An agent calls guardedFetch(url, { maxAmount, purpose, pay }) instead
// of raw fetch. If the resource is free (HTTP 200) it returns the data.
// If the merchant answers 402, the quoted amount is checked against
// maxAmount BEFORE any payment is attempted; over-budget quotes are
// rejected without calling `pay`. Within budget, the injected `pay`
// callback performs the actual payment (x402 policy-gated signing, or
// mandate-invoice spend — see ../x402 and ../src) and returns a receipt
// + optional retry headers; guardedFetch retries once and returns
// { decision: 'allow' | 'reject', amount, purpose, receipt, data }.
//
// This wrapper itself moves no money and holds no keys: enforcement
// stays where it belongs — the on-chain mandate/vault and the policy
// gate inside `pay`. It exists so agent code has exactly one place
// where budget + purpose are declared.

import { computePurchaseCommitment } from './purchase-commitment.mjs';

function parseQuote(res, body) {
  // x402 v2: base64 JSON in the payment-required header.
  const header = res.headers?.get?.('payment-required') || res.headers?.get?.('x-payment-required');
  if (header) {
    try {
      const decoded = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
      const req = decoded.accepts?.[0] || decoded;
      const atomic = req.amount ?? req.maxAmountRequired;
      if (atomic != null) return { amount: Number(atomic) / 1e7, raw: req };
    } catch { /* fall through to body */ }
  }
  // 402-style JSON body (this repo's merchant): priceXLM / invoice.priceXLM.
  const amount = body?.priceXLM ?? body?.invoice?.priceXLM ?? body?.amount;
  if (amount != null && Number.isFinite(Number(amount))) {
    return { amount: Number(amount), raw: body };
  }
  return null;
}

async function readBody(res) {
  try { return await res.clone().json(); } catch { return null; }
}

/**
 * @param {string} url
 * @param {object} opts
 * @param {number} opts.maxAmount  hard budget for this purchase (token units)
 * @param {string} opts.purpose    buyer purpose, e.g. 'premium-market-signal'
 * @param {function} opts.pay      async ({url, amount, purpose, quote}) =>
 *                                 { receipt, headers? } — performs payment
 * @param {function} [opts.fetchImpl]
 * @param {function} [opts.audit]  receives every decision
 */
export async function guardedFetch(url, { maxAmount, purpose, pay, commitment, fetchImpl = globalThis.fetch, audit } = {}) {
  const commitmentHash = commitment ? computePurchaseCommitment(commitment) : null;
  if (!url || !(Number(maxAmount) > 0) || !purpose || typeof pay !== 'function') {
    throw new TypeError('guardedFetch(url, { maxAmount>0, purpose, pay }) required');
  }
  const log = (e) => { try { audit?.(e); } catch {} };

  const first = await fetchImpl(url);
  if (first.status === 200) {
    const data = await readBody(first);
    log({ type: 'guarded-fetch', url, purpose, decision: 'allow', amount: 0, reason: 'free' });
    return { decision: 'allow', amount: 0, purpose, receipt: null, data, status: 200 };
  }
  if (first.status !== 402) {
    log({ type: 'guarded-fetch', url, purpose, decision: 'reject', reason: `http-${first.status}` });
    return { decision: 'reject', amount: null, purpose, receipt: null, data: null, status: first.status, reason: `unexpected HTTP ${first.status}` };
  }

  const quote = parseQuote(first, await readBody(first));
  if (!quote) {
    log({ type: 'guarded-fetch', url, purpose, decision: 'reject', reason: 'unparseable-402' });
    return { decision: 'reject', amount: null, purpose, receipt: null, data: null, status: 402, reason: 'could not parse 402 quote; refusing to pay blind' };
  }
  if (quote.amount > maxAmount) {
    log({ type: 'guarded-fetch', url, purpose, decision: 'reject', amount: quote.amount, maxAmount, reason: 'over-budget' });
    return { decision: 'reject', amount: quote.amount, purpose, receipt: null, data: null, status: 402, reason: `quote ${quote.amount} exceeds maxAmount ${maxAmount}; payment not attempted` };
  }

  let paid;
  try {
    paid = await pay({ url, amount: quote.amount, purpose, commitment, commitmentHash, quote: quote.raw });
  } catch (err) {
    log({ type: 'guarded-fetch', url, purpose, decision: 'reject', amount: quote.amount, reason: String(err?.message || err) });
    return { decision: 'reject', amount: quote.amount, purpose, receipt: null, data: null, status: 402, reason: `payment blocked: ${err?.message || err}` };
  }

  const retry = await fetchImpl(url, { headers: paid?.headers || {} });
  const data = await readBody(retry);
  const ok = retry.status === 200;
  log({ type: 'guarded-fetch', url, purpose, decision: ok ? 'allow' : 'reject', amount: quote.amount, receipt: paid?.receipt ?? null });
  return {
    decision: ok ? 'allow' : 'reject', amount: quote.amount, purpose, commitmentHash,
    receipt: paid?.receipt ?? null, data, status: retry.status,
    ...(ok ? {} : { reason: `paid but merchant returned HTTP ${retry.status}` }),
  };
}
