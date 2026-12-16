// Pay-per-call merchant: issues invoices (HTTP 402 style), then verifies the
// agent's Stellar payment on Horizon before releasing data. Each invoice has
// a unique memo nonce and can be redeemed exactly once (replay protection).
//
// Redeem binding (audit fix, 2026-12-16): a Soroban payment is accepted only
// if the transaction provably is an allowance-guard `spend`/`spend_invoice`
// call on the expected contract, paying at least the invoice price to this
// merchant (checked in both the decoded invocation parameters and the
// operation's asset_balance_changes), from the agent wallet, at/after the
// invoice was created. Any other invoke_host_function — an old tx, a dust
// call, a different contract — is rejected. Native payments must carry the
// invoice memo nonce, pay the merchant at least the price, come from the
// agent, and also post-date the invoice.
import crypto from 'node:crypto';
import * as StellarSdk from '@stellar/stellar-sdk';
import { store } from './store.mjs';
import { fetchTxWithOps } from './stellar.mjs';

export const PRICE_XLM = 1.5;
export const RESOURCE = 'premium-market-signal';

const MAX_INVOICES = 500; // hard cap on stored invoices (flood guard)
const REDEEMED_KEEP_MS = 24 * 60 * 60 * 1000; // replay evidence retention
const CLAIM_TTL_MS = 2 * 60 * 1000; // a redeem claim older than this is stale
const CLOCK_SKEW_MS = 60 * 1000; // Horizon ledger time vs local clock

/** Drop expired-unredeemed and long-redeemed invoices. Returns pruned map. */
function pruneInvoices(all, now = Date.now()) {
  for (const [id, inv] of Object.entries(all)) {
    const expired = new Date(inv.expiresAt).getTime() < now;
    const redeemedAt = inv.redeemedAt ? new Date(inv.redeemedAt).getTime() : null;
    if (expired && !inv.redeemedTxHash) delete all[id];
    else if (redeemedAt && now - redeemedAt > REDEEMED_KEEP_MS) delete all[id];
  }
  return all;
}

export function createInvoice(merchantPublicKey) {
  const all = pruneInvoices(store.invoices());
  if (Object.keys(all).length >= MAX_INVOICES) {
    const err = new Error('too many outstanding invoices; try again later');
    err.statusCode = 429;
    throw err;
  }
  const nonce = crypto.randomBytes(6).toString('hex'); // 12 hex chars
  const invoice = {
    id: crypto.randomUUID(),
    resource: RESOURCE,
    priceXLM: PRICE_XLM,
    destination: merchantPublicKey,
    memo: `apg:${nonce}`, // fits Stellar's 28-byte text memo
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    redeemedTxHash: null,
  };
  all[invoice.id] = invoice;
  store.saveInvoices(all);
  return invoice;
}

export function getInvoice(id) {
  return store.invoices()[id] || null;
}

function decodeScVal(param) {
  try {
    return StellarSdk.scValToNative(StellarSdk.xdr.ScVal.fromXDR(param.value, 'base64'));
  } catch {
    return undefined;
  }
}

/**
 * Decode an invoke_host_function operation's parameters:
 * [contractAddress, methodSymbol, ...args]. Returns null if undecodable.
 */
export function decodeInvocation(op) {
  const params = op?.parameters;
  if (!Array.isArray(params) || params.length < 2) return null;
  const values = params.map(decodeScVal);
  if (values.some((v) => v === undefined)) return null;
  const [contractId, method, ...args] = values;
  if (typeof contractId !== 'string' || typeof method !== 'string') return null;
  return { contractId, method, args };
}

function invocationPaysInvoice(op, invoice, expectedContractId) {
  const inv = decodeInvocation(op);
  if (!inv) return 'contract invocation parameters undecodable';
  if (!expectedContractId) return 'no allowance-guard contract configured for contract payments';
  if (inv.contractId !== expectedContractId) return 'payment invoked a different contract';
  // spend(merchant, amount) | spend_invoice(invoiceId, merchant, amount)
  let merchant;
  let amountStroops;
  if (inv.method === 'spend') [merchant, amountStroops] = inv.args;
  else if (inv.method === 'spend_invoice') [, merchant, amountStroops] = inv.args;
  else return `contract method ${inv.method} is not a spend`;
  if (merchant !== invoice.destination) return 'contract spend pays a different merchant';
  const priceStroops = BigInt(Math.round(invoice.priceXLM * 1e7));
  if (typeof amountStroops !== 'bigint' || amountStroops < priceStroops) {
    return 'contract spend amount is below the invoice price';
  }
  // The funds must actually have moved contract -> merchant in this op.
  const moved = (op.asset_balance_changes || []).some(
    (c) => c.type === 'transfer' && c.asset_type === 'native'
      && c.from === expectedContractId && c.to === invoice.destination
      && Number(c.amount) >= invoice.priceXLM,
  );
  if (!moved) return 'no native transfer from the vault to the merchant in this transaction';
  return null; // bound correctly
}

/**
 * Pure verification of a fetched Horizon tx against an invoice.
 * Exported for unit tests with fabricated records.
 * opts.contractId: the allowance-guard contract a Soroban payment must
 * have invoked; without it, contract payments are rejected (fail closed).
 */
export function verifyPaymentRecord({ tx, operations }, invoice, expectedSource, opts = {}) {
  const errors = [];
  if (!tx || tx.successful !== true) errors.push('transaction not successful');
  if (expectedSource && tx?.source_account !== expectedSource) {
    errors.push('payment source is not the agent wallet');
  }
  // The payment must post-date the invoice (small clock-skew tolerance):
  // an old transaction can never redeem a freshly issued invoice.
  const txTime = tx?.created_at ? new Date(tx.created_at).getTime() : NaN;
  const invoiceTime = invoice.createdAt ? new Date(invoice.createdAt).getTime() : NaN;
  if (Number.isFinite(invoiceTime)) {
    if (!Number.isFinite(txTime)) errors.push('transaction has no timestamp');
    else if (txTime < invoiceTime - CLOCK_SKEW_MS) {
      errors.push('transaction predates the invoice');
    }
  }

  const ops = operations || [];
  const nativePayment = ops.find(
    (op) => op.type === 'payment' && op.asset_type === 'native'
      && op.to === invoice.destination && Number(op.amount) >= invoice.priceXLM
      && (!expectedSource || op.source_account === expectedSource),
  );
  const invokeOps = ops.filter((op) => op.type === 'invoke_host_function');

  if (nativePayment) {
    // Classic payment path: memo nonce binds it to this invoice.
    if (tx?.memo !== invoice.memo) errors.push('memo nonce mismatch');
  } else if (invokeOps.length) {
    // Soroban path: memos are impossible, so bind by contract + method +
    // merchant + amount + actual balance movement instead.
    const reasons = invokeOps.map((op) => {
      if (expectedSource && op.source_account !== expectedSource) {
        return 'contract invocation source is not the agent wallet';
      }
      return invocationPaysInvoice(op, invoice, opts.contractId);
    });
    if (!reasons.includes(null)) errors.push(...reasons);
  } else {
    errors.push('no native payment of at least the invoice price to the merchant');
  }
  return { ok: errors.length === 0, errors };
}

export async function redeemInvoice(invoiceId, txHash, expectedSource, opts = {}) {
  // Phase 1 (synchronous claim): check state and mark this invoice as
  // being redeemed by this tx hash before any await, so a concurrent
  // redeem of the same invoice or tx hash loses with 409. All writes
  // re-read the freshest map first — a stale snapshot can never resurrect
  // a redeemed invoice or drop a newly created one.
  const now = Date.now();
  const all = pruneInvoices(store.invoices(), now);
  const invoice = all[invoiceId];
  if (!invoice) return { status: 404, body: { error: 'invoice not found' } };
  if (invoice.redeemedTxHash) {
    return { status: 409, body: { error: 'invoice already redeemed (replay rejected)' } };
  }
  if (new Date(invoice.expiresAt).getTime() < now) {
    store.saveInvoices(all);
    return { status: 410, body: { error: 'invoice expired' } };
  }
  if (Object.values(all).some((i) => i.redeemedTxHash === txHash)) {
    return { status: 409, body: { error: 'tx hash already used (replay rejected)' } };
  }
  const claimFresh = invoice.redeemingTxHash
    && now - new Date(invoice.redeemingAt || 0).getTime() < CLAIM_TTL_MS;
  if (claimFresh) {
    return { status: 409, body: { error: 'invoice redemption already in progress' } };
  }
  if (Object.entries(all).some(([id, i]) => id !== invoiceId && i.redeemingTxHash === txHash
      && now - new Date(i.redeemingAt || 0).getTime() < CLAIM_TTL_MS)) {
    return { status: 409, body: { error: 'tx hash redemption already in progress' } };
  }
  invoice.redeemingTxHash = txHash;
  invoice.redeemingAt = new Date(now).toISOString();
  all[invoiceId] = invoice;
  store.saveInvoices(all);

  const releaseClaim = () => {
    const fresh = store.invoices();
    if (fresh[invoiceId]?.redeemingTxHash === txHash && !fresh[invoiceId].redeemedTxHash) {
      delete fresh[invoiceId].redeemingTxHash;
      delete fresh[invoiceId].redeemingAt;
      store.saveInvoices(fresh);
    }
  };

  // Phase 2 (await): fetch + verify against Horizon.
  let record;
  try {
    record = await fetchTxWithOps(txHash);
  } catch {
    releaseClaim();
    return { status: 404, body: { error: 'transaction not found on Horizon testnet' } };
  }
  const verdict = verifyPaymentRecord(record, invoice, expectedSource, opts);
  if (!verdict.ok) {
    releaseClaim();
    return { status: 402, body: { error: 'payment verification failed', details: verdict.errors } };
  }

  // Phase 3 (synchronous commit on the freshest map).
  const fresh = store.invoices();
  const current = fresh[invoiceId];
  if (!current || current.redeemedTxHash || current.redeemingTxHash !== txHash) {
    return { status: 409, body: { error: 'invoice already redeemed (replay rejected)' } };
  }
  current.redeemedTxHash = txHash;
  current.redeemedAt = new Date().toISOString();
  delete current.redeemingTxHash;
  delete current.redeemingAt;
  fresh[invoiceId] = current;
  store.saveInvoices(fresh);
  return {
    status: 200,
    body: {
      resource: invoice.resource,
      paidXLM: invoice.priceXLM,
      txHash,
      data: {
        signal: 'XLM momentum: neutral-positive (demo data)',
        confidence: 0.72,
        generatedAt: new Date().toISOString(),
        note: 'Demo payload released only after on-chain payment verification.',
      },
    },
  };
}
