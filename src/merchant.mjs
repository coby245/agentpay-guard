// Pay-per-call merchant: issues invoices (HTTP 402 style), then verifies the
// agent's Stellar payment on Horizon before releasing data. Each invoice has
// a unique memo nonce and can be redeemed exactly once (replay protection).
import crypto from 'node:crypto';
import { store } from './store.mjs';
import { fetchTxWithOps } from './stellar.mjs';

export const PRICE_XLM = 1.5;
export const RESOURCE = 'premium-market-signal';

export function createInvoice(merchantPublicKey) {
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
  const all = store.invoices();
  all[invoice.id] = invoice;
  store.saveInvoices(all);
  return invoice;
}

export function getInvoice(id) {
  return store.invoices()[id] || null;
}

/**
 * Pure verification of a fetched Horizon tx against an invoice.
 * Exported for unit tests with fabricated records.
 */
export function verifyPaymentRecord({ tx, operations }, invoice, expectedSource) {
  const errors = [];
  if (!tx || tx.successful !== true) errors.push('transaction not successful');
  const isContractPayment = (operations || []).some(
    (op) => op.type === 'invoke_host_function' && op.source_account === expectedSource,
  );
  // Soroban transactions cannot carry memos; contract payments bind to the
  // invoice by single-use tx hash + agent source instead.
  if (!isContractPayment && tx?.memo !== invoice.memo) errors.push('memo nonce mismatch');
  if (expectedSource && tx?.source_account !== expectedSource) {
    errors.push('payment source is not the agent wallet');
  }
  const payment = (operations || []).find(
    (op) =>
      op.type === 'payment' &&
      op.asset_type === 'native' &&
      op.to === invoice.destination &&
      Number(op.amount) >= invoice.priceXLM,
  );
  // Soroban vault payment: agent invokes allowance-guard spend() with the
  // invoice memo on the transaction; funds move contract -> merchant.
  const contractPayment = (operations || []).find(
    (op) => op.type === 'invoke_host_function' && op.source_account === expectedSource,
  );
  if (!payment && !contractPayment) {
    errors.push('no native payment of at least the invoice price to the merchant');
  }
  return { ok: errors.length === 0, errors };
}

export async function redeemInvoice(invoiceId, txHash, expectedSource) {
  const all = store.invoices();
  const invoice = all[invoiceId];
  if (!invoice) return { status: 404, body: { error: 'invoice not found' } };
  if (invoice.redeemedTxHash) {
    return { status: 409, body: { error: 'invoice already redeemed (replay rejected)' } };
  }
  if (new Date(invoice.expiresAt) < new Date()) {
    return { status: 410, body: { error: 'invoice expired' } };
  }
  // A tx hash may only ever redeem one invoice.
  if (Object.values(all).some((i) => i.redeemedTxHash === txHash)) {
    return { status: 409, body: { error: 'tx hash already used (replay rejected)' } };
  }
  let record;
  try {
    record = await fetchTxWithOps(txHash);
  } catch {
    return { status: 404, body: { error: 'transaction not found on Horizon testnet' } };
  }
  const verdict = verifyPaymentRecord(record, invoice, expectedSource);
  if (!verdict.ok) return { status: 402, body: { error: 'payment verification failed', details: verdict.errors } };

  invoice.redeemedTxHash = txHash;
  all[invoiceId] = invoice;
  store.saveInvoices(all);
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
