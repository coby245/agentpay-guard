// Pay-per-call merchant: issues invoices (HTTP 402 style), then verifies the
// agent's Stellar payment on Horizon before releasing data. Each invoice has
// a unique memo nonce and can be redeemed exactly once (replay protection).
//
// Soroban receipts must show a vault spend or a Smart Account SAC transfer
// and the corresponding movement of funds to the merchant. Classic payments
// remain bound by the agent wallet and the invoice memo.
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { processRefund, REFUND_SUPPORT_HINT } from './refunds.mjs';
import { NATIVE_SAC, matchesTokenSac, parseExactStroops } from './contract.mjs';
import * as StellarSdk from '@stellar/stellar-sdk';
import * as storage from './store.mjs';
import { fetchTxWithOps } from './stellar.mjs';

export const PRICE_XLM = 1.5;
export const RESOURCE = 'premium-market-signal';
const { store } = storage;
const withInvoiceLock = storage.withStoreLockSync ?? ((fn) => fn());

const MAX_INVOICES = 500; // hard cap on stored invoices (flood guard)
const REDEEMED_KEEP_MS = 24 * 60 * 60 * 1000; // replay evidence retention
const CLAIM_TTL_MS = 2 * 60 * 1000; // a redeem claim older than this is stale
const CLOCK_SKEW_MS = 60 * 1000; // Horizon ledger time vs local clock
const UNSUBMITTED_GRACE_MS = 120 * 1000; // grace past Stellar maxTime before marking 404 dead
const DEFAULT_ATTACH_DEADLINE_MS = 5 * 60 * 1000;

/** Drop expired-unredeemed and long-redeemed invoices. Returns pruned map. */
function pruneInvoices(all, now = Date.now()) {
  for (const [id, inv] of Object.entries(all)) {
    if (inv.refund?.status === 'pending' || inv.refund?.status === 'manual_review') continue;
    if (inv.payment && !inv.redeemedTxHash && !inv.payment.terminalFailure) continue;
    if (inv.payment?.terminalFailure) {
      const closedAt = Date.parse(inv.payment.terminalAt || inv.expiresAt || 0);
      if (Number.isFinite(closedAt) && now - closedAt <= REDEEMED_KEEP_MS) continue;
      delete all[id];
      continue;
    }
    const expired = new Date(inv.expiresAt).getTime() < now;
    const redeemedAt = inv.redeemedAt ? new Date(inv.redeemedAt).getTime() : null;
    if (expired && !inv.redeemedTxHash) delete all[id];
    else if (redeemedAt && now - redeemedAt > REDEEMED_KEEP_MS) delete all[id];
  }
  return all;
}

export function createInvoice(merchantPublicKey, opts = {}) {
  return withInvoiceLock(() => createInvoiceLocked(merchantPublicKey, opts));
}

function createInvoiceLocked(merchantPublicKey, opts) {
  const all = pruneInvoices(store.invoices());
  if (Object.keys(all).length >= MAX_INVOICES) {
    const err = new Error('too many outstanding invoices; try again later');
    err.statusCode = 429;
    throw err;
  }
  const nonce = crypto.randomBytes(6).toString('hex'); // 12 hex chars
  const nowIso = new Date().toISOString();
  const invoice = {
    id: crypto.randomUUID(),
    resource: RESOURCE,
    priceXLM: PRICE_XLM,
    destination: merchantPublicKey,
    memo: `apg:${nonce}`, // fits Stellar's 28-byte text memo
    createdAt: nowIso,
    expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    redeemedTxHash: null,
    ...(opts.payer ? { buyer: opts.payer } : {}),
    ...(opts.checkoutInFlight ? { checkoutInFlight: true, checkoutStartedAt: nowIso } : {}),
  };
  all[invoice.id] = invoice;
  store.saveInvoices(all);
  return invoice;
}

export function clearCheckoutInFlight(invoiceId) {
  if (!invoiceId) return false;
  return withInvoiceLock(() => {
    const all = store.invoices();
    const inv = all[invoiceId];
    if (!inv || !inv.checkoutInFlight) return false;
    delete inv.checkoutInFlight;
    delete inv.checkoutStartedAt;
    store.saveInvoices(all);
    return true;
  });
}

export function getInvoice(id) {
  return store.invoices()[id] || null;
}

/**
 * Mark that the HTTP response carrying released data finished writing to the
 * local socket (or was served via direct programmatic recovery). Note: OS
 * socket flush (`transmitted`) still differs from end-client parsing; buyers
 * can always re-query `/api/merchant/receipt` by `invoiceId` or `txHash`.
 */
export function markDeliveryTransmitted(invoiceId, stage = 'transmitted') {
  return withInvoiceLock(() => {
    const all = store.invoices();
    const inv = all[invoiceId];
    if (!inv || inv.delivery !== 'released') return null;
    inv.deliveryStage = stage;
    inv.transmittedAt = new Date().toISOString();
    store.saveInvoices(all);
    return inv;
  });
}

/**
 * Find the most recent order for (payer, merchantPublicKey) that must be
 * checked/recovered from its existing receipt rather than charging again:
 *  - concurrent in-flight checkout created by this buyer before `beforeSubmit`,
 *  - bound payment not yet redeemed and not terminally failed,
 *  - released on server (`response_prepared`) whose HTTP response never finished,
 *  - active refund (`pending` or `manual_review`).
 */
export function findRecoverableOrder(payer, merchantPublicKey, now = Date.now()) {
  const candidates = Object.values(store.invoices())
    .filter(
      (inv) =>
        inv.destination === merchantPublicKey &&
        (inv.payment?.payer === payer || inv.buyer === payer),
    )
    .sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0));

  for (const inv of candidates) {
    if (
      inv.checkoutInFlight &&
      !inv.payment &&
      now - Date.parse(inv.checkoutStartedAt || inv.createdAt || 0) < CLAIM_TTL_MS
    ) {
      return inv;
    }
    if (inv.payment && !inv.redeemedTxHash && !inv.payment.terminalFailure) return inv;
    if (inv.delivery === 'released' && inv.deliveryStage === 'response_prepared') return inv;
    if (inv.refund?.status === 'pending' || inv.refund?.status === 'manual_review') return inv;
  }
  return null;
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

export function invocationPaysInvoice(op, invoice, expectedContractId, opts = {}) {
  const inv = decodeInvocation(op);
  if (!inv) return 'contract invocation parameters undecodable';
  if (!expectedContractId) return 'no allowance-guard contract configured for contract payments';
  const tokenSac = opts.expectedTokenSac ?? NATIVE_SAC;
  const smartAccount = inv.method === 'transfer';
  if (inv.contractId !== (smartAccount ? tokenSac : expectedContractId)) {
    return 'payment invoked a different contract';
  }
  const { expectedSource, transactionSource } = opts;
  let merchant;
  let amountStroops;
  if (smartAccount) {
    const [from, to, amount] = inv.args;
    if (inv.args.length !== 3 || from !== expectedContractId) {
      return 'token transfer does not debit the expected vault';
    }
    merchant = to;
    amountStroops = amount;
  } else {
    if (expectedSource && (transactionSource !== expectedSource || op.source_account !== expectedSource)) {
      return 'contract invocation source is not the agent wallet';
    }
    if (inv.method === 'spend') [merchant, amountStroops] = inv.args;
    else if (inv.method === 'spend_invoice') [, merchant, amountStroops] = inv.args;
    else return `contract method ${inv.method} is not a spend`;
  }
  if (merchant !== invoice.destination) return 'contract spend pays a different merchant';
  const priceStroops = parseExactStroops(invoice.priceXLM);
  if (priceStroops === null || priceStroops <= 0n) return 'invoice has an invalid price';
  if (typeof amountStroops !== 'bigint' || amountStroops < priceStroops) {
    return 'contract spend amount is below the invoice price';
  }
  const changes = Array.isArray(op.asset_balance_changes) ? op.asset_balance_changes : [];
  const moved = changes.some(
    (change) => change?.type === 'transfer' && change.from === expectedContractId
      && change.to === invoice.destination && matchesTokenSac(change, tokenSac)
      && (parseExactStroops(change.amount) ?? 0n) >= priceStroops,
  );
  if (!moved) return 'no matching balance transfer from the vault to the merchant in this transaction';
  return null; // bound correctly
}

/**
 * Pure verification of a fetched Horizon tx against an invoice.
 * Exported for unit tests with fabricated records.
 * opts.contractId identifies the vault. opts.expectedTokenSac identifies the
 * payment asset and defaults to Testnet XLM.
 */
export function verifyPaymentRecord({ tx, operations }, invoice, expectedSource, opts = {}) {
  const errors = [];
  if (!tx || tx.successful !== true) errors.push('transaction not successful');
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

  const ops = Array.isArray(operations) ? operations : [];
  if (ops.length > 1 || (tx?.operation_count != null && tx.operation_count !== 1)) {
    errors.push('payment transaction must contain exactly one operation');
    return { ok: false, errors };
  }
  const [op] = ops;
  const priceStroops = parseExactStroops(invoice.priceXLM);
  if (priceStroops === null || priceStroops <= 0n) errors.push('invoice has an invalid price');
  const nativePayment = (opts.expectedTokenSac ?? NATIVE_SAC) === NATIVE_SAC
    && priceStroops > 0n && op?.type === 'payment' && op.asset_type === 'native'
    && op.to === invoice.destination && (parseExactStroops(op.amount) ?? 0n) >= priceStroops
    && (!expectedSource || op.source_account === expectedSource);

  if (nativePayment) {
    // Classic payment path: memo nonce binds it to this invoice.
    if (expectedSource && tx?.source_account !== expectedSource) {
      errors.push('payment source is not the agent wallet');
    }
    if (tx?.memo !== invoice.memo) errors.push('memo nonce mismatch');
  } else if (op?.type === 'invoke_host_function') {
    // Soroban path: memos are impossible, so bind by contract + method +
    // merchant + amount + actual balance movement instead.
    const reason = invocationPaysInvoice(op, invoice, opts.contractId, {
      ...opts, expectedSource, transactionSource: tx?.source_account,
    });
    if (reason) errors.push(reason);
  } else {
    errors.push('no native payment of at least the invoice price to the merchant');
  }
  return { ok: errors.length === 0, errors };
}

function markTerminalPaymentFailure(invoiceId, txHash, failureKind, reason, now = Date.now()) {
  const current = withInvoiceLock(() => {
    const all = store.invoices();
    const order = all[invoiceId];
    if (!order || order.redeemedTxHash || order.payment?.txHash !== txHash) return null;
    order.payment.terminalFailure = failureKind;
    order.payment.terminalReason = reason;
    order.payment.terminalAt = new Date(now).toISOString();
    order.delivery = failureKind === 'verification_failed' ? 'payment_failed' : 'unpaid_expired';
    store.saveInvoices(all);
    return order;
  });
  if (!current) return;
  store.addAudit({
    purpose: 'order-reconciliation',
    decision: failureKind === 'verification_failed' ? 'ORDER_PAYMENT_REJECTED' : 'ORDER_EXPIRED_UNPAID',
    provenance: 'OFF-CHAIN',
    txHash: null,
    destination: current.destination,
    amountXLM: current.priceXLM,
    reasons: [reason, `Attempted payment ${txHash}`],
  });
}

// A checkout whose first verification timed out may still have settled.
// Recheck after expiry, when a late verification cannot release new data.
export async function reconcileExpiredOrders(merchant, opts = {}) {
  const now = opts.now ?? Date.now();
  for (const order of Object.values(store.invoices())) {
    if (
      order.payment &&
      !order.redeemedTxHash &&
      !order.payment.terminalFailure &&
      order.destination === merchant.publicKey() &&
      Date.parse(order.expiresAt) <= now
    ) {
      const res = await redeemInvoice(order.id, order.payment.txHash, order.payment.payer, {
        ...opts,
        merchant,
        contractId: order.payment.vault?.contractId ?? opts.contractId,
      });
      if (res.status === 402) {
        markTerminalPaymentFailure(
          order.id,
          order.payment.txHash,
          'verification_failed',
          `On-chain record failed verification (${(res.body?.details || []).join('; ') || 'rejected'})`,
          now,
        );
      } else if (res.status === 404 && res.body?.horizonNotFound && order.payment.state === 'submitted') {
        // Only an unconfirmed pre-submit binding (`submitted`) can expire as unsubmitted.
        // An already-confirmed submission must stay eligible for reconciliation until Horizon indexes it.
        const deadlineMs = Number.isFinite(order.payment.maxTime)
          ? order.payment.maxTime * 1000 + UNSUBMITTED_GRACE_MS
          : order.payment.attachedAt
            ? Date.parse(order.payment.attachedAt) + DEFAULT_ATTACH_DEADLINE_MS
            : null;
        if (Number.isFinite(deadlineMs) && now >= deadlineMs) {
          markTerminalPaymentFailure(
            order.id,
            order.payment.txHash,
            'expired_unsubmitted',
            'Pre-bound transaction expired without appearing on Horizon (404 past maxTime).',
            now,
          );
        }
      }
    }
  }
}

function claimRedemption(invoiceId, txHash, expectedSource, now) {
  const all = pruneInvoices(store.invoices(), now);
  const invoice = all[invoiceId];
  if (!invoice) return { status: 404, body: { error: 'invoice not found' } };
  const hashOwner = store.settledHashOwner(txHash);
  if (hashOwner && hashOwner !== invoiceId) {
    return { status: 409, body: { error: 'payment belongs to another invoice' } };
  }
  if (invoice.payment && (invoice.payment.txHash !== txHash || invoice.payment.payer !== expectedSource)) {
    return { status: 409, body: { error: 'different payment attached to invoice' } };
  }
  if (Object.values(all).some((other) => other.id !== invoiceId && other.payment?.txHash === txHash)) {
    return { status: 409, body: { error: 'payment belongs to another invoice' } };
  }
  if (invoice.refund) {
    return { status: 409, body: { error: 'order closed', refund: invoice.refund, txHash } };
  }
  if (invoice.redeemedTxHash) {
    return { status: 409, body: { error: 'invoice already redeemed (replay rejected)' } };
  }
  if (!invoice.payment && new Date(invoice.expiresAt).getTime() < now) {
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
  return { invoice };
}

export async function redeemInvoice(invoiceId, txHash, expectedSource, opts = {}) {
  if (typeof txHash !== 'string' || !/^[a-f0-9]{64}$/i.test(txHash)) {
    return { status: 400, body: { error: 'invalid transaction hash' } };
  }
  txHash = txHash.toLowerCase();
  const now = opts.now ?? Date.now();
  const claim = withInvoiceLock(() => claimRedemption(invoiceId, txHash, expectedSource, now));
  if (!claim.invoice) return claim;
  const { invoice } = claim;

  const ownsClaim = (current) => current?.redeemingTxHash === txHash
    && current.redeemingAt === invoice.redeemingAt && !current.redeemedTxHash;
  const releaseClaim = () => withInvoiceLock(() => {
    const fresh = store.invoices();
    if (ownsClaim(fresh[invoiceId])) {
      delete fresh[invoiceId].redeemingTxHash;
      delete fresh[invoiceId].redeemingAt;
      store.saveInvoices(fresh);
    }
  });

  // Phase 2 (await): fetch + verify against Horizon.
  let record;
  try {
    record = await (opts.lookup ?? fetchTxWithOps)(txHash);
  } catch (err) {
    releaseClaim();
    const horizonNotFound = err?.response?.status === 404 || err?.status === 404;
    return {
      status: 404,
      body: { error: 'transaction not found on Horizon testnet', ...(horizonNotFound ? { horizonNotFound: true } : {}) },
    };
  }
  const vault = invoice.payment?.vault;
  const expectedTokenSac = vault?.tokenSac ?? opts.expectedTokenSac ?? NATIVE_SAC;
  const verdict = verifyPaymentRecord(record ?? {}, invoice, expectedSource, {
    ...opts, contractId: vault?.contractId ?? opts.contractId, expectedTokenSac,
  });
  if (record?.tx?.hash !== txHash) {
    verdict.ok = false;
    verdict.errors.push('Horizon returned a different transaction hash');
  }
  let smartAccount = false;
  if (invoice.payment) {
    const op = record?.operations?.[0];
    const call = vault && decodeInvocation(op);
    const price = parseExactStroops(invoice.priceXLM);
    smartAccount = vault?.mode === 'x402_smart_account' || call?.method === 'transfer';
    const exact = vault
      ? (smartAccount
        ? call?.method === 'transfer' && call.args[0] === vault.contractId
        : call?.method === 'spend_invoice' && call.contractId === vault.contractId
          && call.args[0] instanceof Uint8Array && Buffer.from(call.args[0]).toString('hex') === vault.invoiceId)
        && call.args[1] === invoice.destination && call.args[2] === price
      : op?.type === 'payment' && parseExactStroops(op.amount) === price;
    if (!exact || record?.operations?.length !== 1) {
      verdict.ok = false;
      verdict.errors.push('payment does not match the original checkout');
    }
  }
  if (!verdict.ok) {
    releaseClaim();
    return { status: 402, body: { error: 'payment verification failed', details: verdict.errors } };
  }

  // Prepare the product before committing delivery.
  let data;
  try {
    data = JSON.parse(readFileSync(opts.productFile ?? new URL('./signal.json', import.meta.url), 'utf8'));
    if (!data?.signal || !Number.isFinite(data.confidence)) throw new Error('invalid signal');
  } catch {
    data = null;
  }
  const current = withInvoiceLock(commitRedemption);
  if (!current) {
    releaseClaim();
    return { status: 409, body: { error: 'invoice already redeemed (replay rejected)' } };
  }
  if (current.delivery === 'unavailable') {
    if (current.refund) {
      store.addAudit({
        purpose: 'automatic-refund',
        decision: 'REFUND_PENDING',
        txHash,
        destination: current.payment.vault?.contractId ?? current.payment.payer,
        amountXLM: current.priceXLM,
        reasons: ['Order unavailable. Original payment verified.'],
      });
    }
    const refund = current.refund && opts.merchant
      ? await processRefund(invoiceId, opts.merchant, opts.refundDeps)
      : current.refund;
    return { status: 503, body: { error: 'Order unavailable after payment', invoiceId, txHash, refund } };
  }
  return {
    status: 200,
    body: {
      invoiceId,
      resource: current.resource,
      paidXLM: current.priceXLM,
      txHash,
      deliveryStage: current.deliveryStage,
      data: current.releasedPayload,
    },
  };

  function commitRedemption() {
    const fresh = store.invoices();
    const current = fresh[invoiceId];
    const hashOwner = store.settledHashOwner(txHash);
    if (!ownsClaim(current) || (hashOwner && hashOwner !== invoiceId)
      || current.payment?.txHash !== invoice.payment?.txHash
      || current.payment?.payer !== invoice.payment?.payer) return null;
    current.redeemedTxHash = txHash;
    current.redeemedAt = new Date(now).toISOString();
    delete current.checkoutInFlight;
    delete current.checkoutStartedAt;
    if (current.payment) {
      current.payment.state = 'confirmed';
      if (smartAccount) {
        current.payment.vault.mode = 'x402_smart_account';
        current.payment.vault.tokenSac = expectedTokenSac;
      }
      delete current.payment.terminalFailure;
      delete current.payment.terminalReason;
      delete current.payment.terminalAt;
    }
    delete current.redeemingTxHash;
    delete current.redeemingAt;
    if (!data || Date.parse(current.expiresAt) <= now) {
      current.delivery = 'unavailable';
      current.deliveryStage = 'unavailable';
      if (current.payment) {
        current.refund = {
          status: 'pending',
          txHash: null,
          createdAt: new Date(now).toISOString(),
        };
      }
    } else {
      current.delivery = 'released';
      current.deliveryStage = 'response_prepared';
      current.releasedAt = new Date(now).toISOString();
      current.releasedPayload = {
        ...data,
        generatedAt: current.releasedAt,
        note: 'Demo payload released only after on-chain payment verification.',
      };
    }
    store.saveInvoices(fresh);
    return current;
  }
}

/**
 * Receipt lookup & safe delivery recovery without creating a new invoice or
 * charging again. Handles:
 *  1) Unredeemed order with bound/supplied txHash -> runs redeemInvoice now.
 *  2) Already-released order for the same payer -> returns stored payload +
 *     marks `recovered_via_receipt` (solves dropped HTTP connection after release).
 *  3) Refunded / pending / manual_review order -> refreshes pending refund and
 *     returns structured status + support guidance.
 */
export async function inspectReceipt({
  invoiceId = null,
  txHash = null,
  payer,
  merchant,
  contractId = null,
  expectedTokenSac,
  lookup,
  productFile,
  refundDeps,
  readOnly = false,
} = {}) {
  const cleanHash = txHash ? String(txHash).trim().toLowerCase() : null;
  if (cleanHash && !/^[a-f0-9]{64}$/.test(cleanHash)) {
    return { status: 400, body: { error: 'txHash must be a 64-character lowercase hex string' } };
  }
  const all = store.invoices();
  let invoice = invoiceId ? all[invoiceId] : null;
  if (!invoice && cleanHash) {
    invoice = Object.values(all).find(
      (inv) =>
        inv.payment?.txHash === cleanHash ||
        inv.redeemedTxHash === cleanHash ||
        inv.refund?.txHash === cleanHash ||
        inv.refund?.attemptedTxHash === cleanHash,
    ) || null;
  }
  if (!invoice) {
    return {
      status: 404,
      body: {
        error: 'receipt not found in local order store',
        txHash: cleanHash,
        invoiceId,
        support: REFUND_SUPPORT_HINT,
      },
    };
  }
  const recordedOwner = invoice.payment?.payer || invoice.buyer || null;
  if (recordedOwner && payer && recordedOwner !== payer) {
    return { status: 403, body: { error: 'receipt belongs to a different payer' } };
  }

  if (!invoice.payment && invoice.checkoutInFlight && !cleanHash) {
    return {
      status: 202,
      body: {
        invoiceId: invoice.id,
        txHash: null,
        delivery: 'checkout_in_progress',
        error: 'Checkout payment is already in progress for this buyer; wait for receipt before retrying.',
        support: REFUND_SUPPORT_HINT,
      },
    };
  }

  const effectiveTxHash = cleanHash || invoice.redeemedTxHash || invoice.payment?.txHash || null;

  // Case 1: payment not yet redeemed -> attempt redemption now using the receipt (unless strictly read-only).
  // Even an order earlier marked `expired_unsubmitted` can recover if Horizon later indexes the tx.
  if (!readOnly && !invoice.redeemedTxHash && effectiveTxHash && invoice.payment?.terminalFailure !== 'verification_failed') {
    const r = await redeemInvoice(invoice.id, effectiveTxHash, payer, {
      merchant,
      contractId: invoice.payment?.vault?.contractId ?? contractId,
      expectedTokenSac,
      lookup,
      productFile,
      refundDeps,
    });
    const updated = getInvoice(invoice.id) || invoice;
    if (r.status === 200) {
      return {
        status: 200,
        body: {
          ...r.body,
          invoiceId: invoice.id,
          recovered: true,
          delivery: 'released',
          deliveryStage: updated.deliveryStage || 'response_prepared',
          releasedAt: updated.releasedAt || null,
        },
      };
    }
    return {
      status: r.status,
      body: {
        ...r.body,
        invoiceId: invoice.id,
        txHash: effectiveTxHash,
        delivery: updated.delivery || 'pending_verification',
        refund: updated.refund || r.body?.refund || null,
        support: REFUND_SUPPORT_HINT,
      },
    };
  }

  // Case 2: order already released -> re-deliver stored payload to the original buyer.
  // Do NOT advance deliveryStage before the HTTP response finishes writing!
  if (invoice.delivery === 'released') {
    return {
      status: 200,
      body: {
        invoiceId: invoice.id,
        resource: invoice.resource,
        paidXLM: invoice.priceXLM,
        txHash: invoice.redeemedTxHash,
        recovered: true,
        delivery: 'released',
        deliveryStage: invoice.deliveryStage || 'response_prepared',
        releasedAt: invoice.releasedAt || invoice.redeemedAt || null,
        transmittedAt: invoice.transmittedAt || null,
        data: invoice.releasedPayload || null,
        note: 'Recovered from verified receipt without creating a new invoice or charging again.',
      },
    };
  }

  // Case 3: unavailable / refund flow -> refresh if still pending (unless strictly read-only).
  if (!readOnly && invoice.refund?.status === 'pending' && merchant) {
    await processRefund(invoice.id, merchant, refundDeps);
  }
  const latest = getInvoice(invoice.id) || invoice;
  const status = latest.refund?.status === 'refunded' ? 200 : 202;
  return {
    status,
    body: {
      invoiceId: latest.id,
      resource: latest.resource,
      paidXLM: latest.priceXLM,
      txHash: latest.redeemedTxHash || latest.payment?.txHash || null,
      delivery: latest.delivery || 'unavailable',
      deliveryStage: latest.deliveryStage || latest.delivery || 'unavailable',
      paymentState: latest.payment?.terminalFailure || latest.payment?.state || null,
      paymentReason: latest.payment?.terminalReason || null,
      refund: latest.refund || null,
      support: REFUND_SUPPORT_HINT,
    },
  };
}
