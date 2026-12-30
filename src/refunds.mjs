import * as storage from './store.mjs';
import { NATIVE_SAC, matchesTokenSac, parseExactStroops, refundInvoice } from './contract.mjs';
import { payXLM, fetchTxWithOps } from './stellar.mjs';

export const REFUND_SUPPORT_HINT =
  'Save the invoice ID and original payment tx hash. Check /api/merchant/receipt or contact the seller; operators can verify an out-of-band refund tx via /api/merchant/refunds/resolve.';

const CLOCK_SKEW_MS = 60 * 1000;
const TX_EXPIRY_GRACE_MS = 120 * 1000;
const DEFAULT_PREPARE_DEADLINE_MS = 180 * 1000;

const { store } = storage;
const withInvoiceLock = storage.withStoreLockSync ?? ((fn) => fn());

function hashOwnedByOtherOrder(all, id, txHash) {
  const ownerInRegistry = store.settledHashOwner(txHash);
  if (ownerInRegistry && ownerInRegistry !== id) return true;
  return Object.values(all).some(
    (other) =>
      other.id !== id &&
      (other.payment?.txHash === txHash ||
        other.redeemedTxHash === txHash ||
        other.refund?.txHash === txHash),
  );
}

// Only the server's own checkout can attach a payment to an order.
// Calling bindPayment inside beforeSubmit closes the crash window between
// broadcasting a signed payment and recording its binding on disk.
export function bindPayment(id, txHash, payer, vault = null, meta = {}) {
  return withInvoiceLock(() => bindPaymentLocked(id, txHash, payer, vault, meta));
}

function bindPaymentLocked(id, txHash, payer, vault, meta) {
  const all = store.invoices();
  const invoice = all[id];
  if (!invoice || !/^[a-f0-9]{64}$/.test(txHash)) {
    throw new Error('Cannot attach payment to invoice');
  }
  if (hashOwnedByOtherOrder(all, id, txHash)) {
    throw new Error('Payment hash already bound to another invoice');
  }
  if (invoice.payment) {
    if (
      invoice.payment.txHash === txHash &&
      invoice.payment.payer === payer &&
      invoice.payment.state === 'submitted' &&
      meta?.state === 'confirmed'
    ) {
      invoice.payment.state = 'confirmed';
      invoice.payment.confirmedAt = new Date().toISOString();
      delete invoice.checkoutInFlight;
      store.saveInvoices(all);
      return invoice.payment;
    }
    throw new Error('Cannot attach payment to invoice');
  }
  if (invoice.redeemedTxHash) {
    throw new Error('Cannot attach payment to invoice');
  }
  invoice.payment = {
    txHash,
    payer,
    vault,
    state: meta?.state || 'confirmed',
    attachedAt: new Date().toISOString(),
    ...(Number.isFinite(meta?.maxTime) ? { maxTime: Number(meta.maxTime) } : {}),
  };
  if (meta?.state === 'confirmed' || !meta?.state) delete invoice.checkoutInFlight;
  store.saveInvoices(all);
  return invoice.payment;
}

/**
 * Remove a pre-submit payment binding ONLY when submission was definitively
 * rejected by the network/contract before any funds could move.
 */
export function clearRejectedPayment(id, txHash) {
  return withInvoiceLock(() => clearRejectedPaymentLocked(id, txHash));
}

function clearRejectedPaymentLocked(id, txHash) {
  const all = store.invoices();
  const invoice = all[id];
  if (
    invoice &&
    !invoice.redeemedTxHash &&
    !invoice.refund &&
    invoice.payment?.txHash === txHash &&
    invoice.payment?.state === 'submitted'
  ) {
    delete invoice.payment;
    delete invoice.checkoutInFlight;
    store.saveInvoices(all);
    return true;
  }
  return false;
}

// Shared concurrency guards across automatic and manual refund paths.
const activeOrders = new Set();
const activeRefundHashes = new Set();

export async function processRefund(id, merchant, {
  vaultRefund = refundInvoice,
  nativeRefund = payXLM,
  lookup = fetchTxWithOps,
  now = Date.now(),
} = {}) {
  const invoice = store.invoices()[id];
  if (invoice?.refund?.status !== 'pending' || activeOrders.has(id)) return invoice?.refund;
  const { payment, refund } = invoice;
  if (
    !payment ||
    invoice.redeemedTxHash !== payment.txHash ||
    invoice.destination !== merchant.publicKey() ||
    invoice.delivery !== 'unavailable'
  ) {
    throw new Error('Refund evidence mismatch');
  }
  activeOrders.add(id);

  const save = (update, { requireUnprepared = false } = {}) => withInvoiceLock(() => {
    const all = store.invoices();
    const current = all[id];
    if (current?.refund?.status !== 'pending' || current.payment?.txHash !== payment.txHash) {
      throw new Error('Refund state changed');
    }
    if (requireUnprepared && current.refund.txHash) {
      throw new Error('Native refund already prepared by another worker');
    }
    Object.assign(current.refund, update);
    if (update.status === 'refunded') {
      delete current.refund.lastError;
      delete current.refund.errorCode;
      delete current.refund.support;
    }
    store.saveInvoices(all);
    return current.refund;
  });

  function escalateManualReview(reason, extra = {}) {
    const updated = save({
      status: 'manual_review',
      attemptedTxHash: extra.attemptedTxHash ?? refund.txHash ?? null,
      txHash: null,
      reason,
      support: REFUND_SUPPORT_HINT,
      escalatedAt: new Date(now).toISOString(),
      ...(extra.errorCode ? { errorCode: extra.errorCode } : {}),
    });
    store.addAudit({
      purpose: 'automatic-refund',
      decision: 'REFUND_MANUAL_REVIEW',
      provenance: 'OFF-CHAIN',
      txHash: null,
      destination: payment.vault?.contractId ?? payment.payer,
      amountXLM: invoice.priceXLM,
      reasons: [reason, 'Original payment ' + payment.txHash],
    });
    return updated;
  }

  try {
    let hash = refund.txHash;
    if (payment.vault) {
      try {
        const result = await vaultRefund(payment.vault.contractId, merchant, payment.vault.invoiceId, {
          beforeSubmit: (txHash) => {
            hash = txHash;
            save({ txHash, preparedAt: new Date(now).toISOString() });
          },
        });
        if (!result?.confirmed) {
          return save({
            lastCheckedAt: new Date(now).toISOString(),
            reason: 'Vault refund unconfirmed; scheduled for reconciliation.',
          });
        }
        hash = result.txHash ?? hash;
      } catch (err) {
        if (err?.code === 'UNSUPPORTED_VAULT_VERSION' || err?.code === 'CONTRACT_REJECTED') {
          return escalateManualReview(err.message, { attemptedTxHash: hash, errorCode: err.code });
        }
        if (err?.code === 'MERCHANT_INSUFFICIENT_FUNDS') {
          return save({
            reason: err.message,
            support: REFUND_SUPPORT_HINT,
            errorCode: err.code,
            lastCheckedAt: new Date(now).toISOString(),
          });
        }
        return save({
          reason: 'Waiting for Soroban RPC confirmation; automatic retry active.',
          lastError: String(err?.message || err),
          lastCheckedAt: new Date(now).toISOString(),
        });
      }
    } else if (hash) {
      // Never sign a second transfer after an ambiguous Horizon response.
      try {
        const { tx } = await lookup(hash);
        if (tx?.hash === hash && tx.successful === false) {
          return escalateManualReview(
            'Prepared native refund transaction settled as failed on-chain. Verify merchant balance and resolve manually with refund tx evidence.',
            { attemptedTxHash: hash, errorCode: 'TX_FAILED_ON_CHAIN' },
          );
        }
        if (tx?.hash !== hash || tx.successful !== true) {
          return save({
            lastCheckedAt: new Date(now).toISOString(),
            reason: 'Awaiting Horizon confirmation for prepared refund transaction.',
          });
        }
      } catch (err) {
        const isHorizon404 = err?.response?.status === 404 || err?.status === 404;
        const deadlineMs = Number.isFinite(refund.maxTime)
          ? refund.maxTime * 1000 + TX_EXPIRY_GRACE_MS
          : refund.preparedAt
            ? Date.parse(refund.preparedAt) + DEFAULT_PREPARE_DEADLINE_MS
            : null;
        if (isHorizon404 && Number.isFinite(deadlineMs) && now >= deadlineMs) {
          return escalateManualReview(
            'Prepared native refund transaction expired without settling on Horizon (404 past timebounds). Check account history and resolve manually with refund tx evidence.',
            { attemptedTxHash: hash, errorCode: 'TX_EXPIRED_UNSUBMITTED' },
          );
        }
        return store.invoices()[id].refund;
      }
    } else {
      try {
        const result = await nativeRefund({
          fromKeypair: merchant,
          destination: payment.payer,
          amountXLM: invoice.priceXLM,
          memo: 'refund:' + invoice.memo.slice(4),
          beforeSubmit: (txHash, meta) => {
            save({
              txHash,
              preparedAt: new Date(now).toISOString(),
              ...(Number.isFinite(meta?.maxTime) ? { maxTime: Number(meta.maxTime) } : {}),
            }, { requireUnprepared: true });
            hash = txHash;
          },
        });
        if (result?.successful === false) {
          return escalateManualReview(
            'Native refund transaction failed on-chain. Verify merchant balance and resolve manually with refund tx evidence.',
            { attemptedTxHash: hash, errorCode: 'TX_FAILED_ON_CHAIN' },
          );
        }
        if (!hash || result?.hash !== hash || result?.successful !== true) {
          return store.invoices()[id].refund;
        }
      } catch (err) {
        const resultCodes = err?.response?.data?.extras?.result_codes;
        if (hash && resultCodes) {
          return escalateManualReview(
            `Horizon rejected native refund (${JSON.stringify(resultCodes)}). Top up merchant wallet or resolve manually with verified refund tx hash.`,
            { attemptedTxHash: hash, errorCode: 'HORIZON_REJECTED' },
          );
        }
        if (!hash) {
          save({
            lastError: String(err?.message || err),
            lastCheckedAt: new Date(now).toISOString(),
            reason: 'Refund submission not yet prepared; automatic retry active.',
          }, { requireUnprepared: true });
        }
        return store.invoices()[id].refund;
      }
    }

    const confirmed = save({
      status: 'refunded',
      txHash: hash,
      reason: null,
      confirmedAt: new Date(now).toISOString(),
    });
    if (hash) store.recordSettledHash(hash, id);
    store.addAudit({
      purpose: 'automatic-refund',
      decision: 'REFUNDED',
      txHash: hash,
      destination: payment.vault?.contractId ?? payment.payer,
      amountXLM: invoice.priceXLM,
      reasons: ['Verified payment, product unavailable', 'Original payment ' + payment.txHash],
    });
    return confirmed;
  } catch {
    // In particular a submit timeout is not evidence of failure.
    return store.invoices()[id]?.refund;
  } finally {
    activeOrders.delete(id);
  }
}

/**
 * Evidence-backed manual resolution for pending / manual_review refunds.
 * Refuses to close a refund unless Horizon confirms a successful, post-dated
 * net transfer of at least invoice.priceXLM from the merchant back to the
 * vault (or to the original payer wallet) that is not linked to any other order.
 */
export async function resolveRefundWithEvidence(id, refundTxHash, merchantPublicKey, {
  lookup = fetchTxWithOps,
  note = '',
} = {}) {
  const cleanHash = String(refundTxHash || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(cleanHash)) {
    const err = new Error('refundTxHash must be a 64-character lowercase hex transaction hash');
    err.statusCode = 400;
    throw err;
  }
  if (activeOrders.has(id)) {
    const err = new Error('refund processing is currently in flight for this order');
    err.statusCode = 409;
    throw err;
  }
  if (activeRefundHashes.has(cleanHash)) {
    const err = new Error('refundTxHash verification is already in progress');
    err.statusCode = 409;
    throw err;
  }

  const snapshot = store.invoices();
  const invoice = snapshot[id];
  if (!invoice) {
    const err = new Error('invoice not found');
    err.statusCode = 404;
    throw err;
  }
  if (invoice.destination !== merchantPublicKey || invoice.delivery !== 'unavailable' || !invoice.payment) {
    const err = new Error('invoice is not eligible for refund resolution');
    err.statusCode = 409;
    throw err;
  }
  if (!invoice.refund || !['pending', 'manual_review'].includes(invoice.refund.status)) {
    const err = new Error(`refund is already ${invoice.refund?.status || 'absent'}`);
    err.statusCode = 409;
    throw err;
  }
  if (invoice.refund.status === 'pending' && invoice.refund.txHash && invoice.refund.txHash !== cleanHash) {
    const err = new Error('a different prepared refund transaction is still awaiting confirmation');
    err.statusCode = 409;
    throw err;
  }
  if (cleanHash === invoice.payment.txHash) {
    const err = new Error('refundTxHash cannot be the original payment transaction');
    err.statusCode = 409;
    throw err;
  }
  if (hashOwnedByOtherOrder(snapshot, id, cleanHash)) {
    const err = new Error('refundTxHash is already linked to another order');
    err.statusCode = 409;
    throw err;
  }

  activeOrders.add(id);
  activeRefundHashes.add(cleanHash);
  try {
    let record;
    try {
      record = await lookup(cleanHash);
    } catch (lookupErr) {
      const is404 = lookupErr?.response?.status === 404 || lookupErr?.status === 404;
      const err = new Error(
        is404
          ? 'refund transaction not found on Horizon testnet'
          : 'Horizon lookup unavailable while verifying refund transaction; retry shortly',
      );
      err.statusCode = is404 ? 404 : 503;
      throw err;
    }
    const { tx, operations = [] } = record || {};
    if (!tx || tx.hash !== cleanHash || tx.successful !== true) {
      const err = new Error('refund transaction is not confirmed as successful on Horizon');
      err.statusCode = 402;
      throw err;
    }
    if (!Array.isArray(operations) ||
        (tx.operation_count != null && operations.length !== tx.operation_count)) {
      const err = new Error('Refund transaction operations are incomplete');
      err.statusCode = 402;
      throw err;
    }
    const txTime = tx.created_at ? Date.parse(tx.created_at) : NaN;
    const orderTime = invoice.createdAt ? Date.parse(invoice.createdAt) : NaN;
    if (Number.isFinite(orderTime) && (!Number.isFinite(txTime) || txTime < orderTime - CLOCK_SKEW_MS)) {
      const err = new Error('refund transaction predates the order');
      err.statusCode = 402;
      throw err;
    }

    const expectedVault = invoice.payment.vault?.contractId || null;
    const expectedPayer = invoice.payment.vault?.mode === 'x402_smart_account'
      ? null : invoice.payment.payer;
    const tokenSac = invoice.payment.vault?.tokenSac ?? NATIVE_SAC;
    const requiredStroops = parseExactStroops(invoice.priceXLM);
    if (requiredStroops === null || requiredStroops <= 0n) {
      const err = new Error('invoice has an invalid refund amount');
      err.statusCode = 402;
      throw err;
    }

    // Compute net units of the expected asset moved back to the payer or vault
    // across all operations in the transaction so a wash/round-trip tx nets to 0.
    let netPayerStroops = 0n;
    let netVaultStroops = 0n;

    for (const op of operations) {
      if (op.type === 'payment' && matchesTokenSac(op, tokenSac)) {
        const sender = op.from || op.source_account || tx.source_account;
        const amt = parseExactStroops(op.amount) ?? 0n;
        if (expectedPayer && sender === merchantPublicKey && op.to === expectedPayer) netPayerStroops += amt;
        else if (expectedPayer && sender === expectedPayer && op.to === merchantPublicKey) netPayerStroops -= amt;
        if (expectedVault) {
          if (sender === merchantPublicKey && op.to === expectedVault) netVaultStroops += amt;
          else if (sender === expectedVault && op.to === merchantPublicKey) netVaultStroops -= amt;
        }
      } else if (op.type === 'invoke_host_function') {
        for (const c of op.asset_balance_changes || []) {
          if (c.type !== 'transfer' || !matchesTokenSac(c, tokenSac)) continue;
          const amt = parseExactStroops(c.amount) ?? 0n;
          if (expectedPayer && c.from === merchantPublicKey && c.to === expectedPayer) netPayerStroops += amt;
          else if (expectedPayer && c.from === expectedPayer && c.to === merchantPublicKey) netPayerStroops -= amt;
          if (expectedVault) {
            if (c.from === merchantPublicKey && c.to === expectedVault) netVaultStroops += amt;
            else if (c.from === expectedVault && c.to === merchantPublicKey) netVaultStroops -= amt;
          }
        }
      }
    }

    let verifiedRecipient = null;
    if (expectedVault && netVaultStroops >= requiredStroops) {
      verifiedRecipient = expectedVault;
    } else if (netPayerStroops >= requiredStroops) {
      verifiedRecipient = expectedPayer;
    }

    if (!verifiedRecipient) {
      const err = new Error('transaction does not transfer at least the invoice amount net from merchant to vault or payer');
      err.statusCode = 402;
      throw err;
    }

    const cleanNote = String(note || '').trim().slice(0, 240);
    function commitResolution() {
      const fresh = store.invoices();
      const current = fresh[id];
      if (!current?.refund || !['pending', 'manual_review'].includes(current.refund.status)
        || current.payment?.txHash !== invoice.payment.txHash
        || (current.refund.status === 'pending' && current.refund.txHash && current.refund.txHash !== cleanHash)) {
        const err = new Error('refund state changed concurrently');
        err.statusCode = 409;
        throw err;
      }
      if (hashOwnedByOtherOrder(fresh, id, cleanHash)) {
        const err = new Error('refundTxHash is already linked to another order');
        err.statusCode = 409;
        throw err;
      }

      Object.assign(current.refund, {
        status: 'refunded',
        txHash: cleanHash,
        resolution: 'manual',
        reason: null,
        confirmedAt: new Date().toISOString(),
        ...(cleanNote ? { note: cleanNote } : {}),
      });
      // Keep attemptedTxHash and the audit history, not obsolete instructions for an open case.
      delete current.refund.lastError;
      delete current.refund.errorCode;
      delete current.refund.support;
      store.saveInvoices(fresh);
      store.recordSettledHash(cleanHash, id);
      return current;
    }
    const current = withInvoiceLock(commitResolution);
    store.addAudit({
      purpose: 'manual-refund-verified',
      decision: 'REFUNDED',
      txHash: cleanHash,
      destination: verifiedRecipient,
      amountXLM: current.priceXLM,
      reasons: [
        'Manual refund verified on Horizon',
        'Original payment ' + current.payment.txHash,
        ...(cleanNote ? [cleanNote] : []),
      ],
    });
    return current.refund;
  } finally {
    activeOrders.delete(id);
    activeRefundHashes.delete(cleanHash);
  }
}

export async function reconcileRefunds(merchant, deps = {}) {
  for (const invoice of Object.values(store.invoices())) {
    if (invoice.refund?.status === 'pending' && invoice.destination === merchant.publicKey()) {
      try {
        await processRefund(invoice.id, merchant, deps);
      } catch (err) {
        // Isolate a single malformed/inconsistent record so valid pending refunds still execute.
        store.addAudit({
          purpose: 'refund-reconciliation-error',
          decision: 'REFUND_MANUAL_REVIEW',
          provenance: 'OFF-CHAIN',
          txHash: null,
          destination: invoice.destination,
          amountXLM: Number(invoice.priceXLM) || 0,
          reasons: [`Order ${invoice.id} skipped during reconciliation: ${err?.message || err}`],
        });
      }
    }
  }
}
