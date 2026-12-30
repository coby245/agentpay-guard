import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

// Isolate this module's storage in memory. Network callbacks are injected below.
const refundURL = new URL('../src/refunds.mjs?manual-review', import.meta.url).href;
const storeURL = 'data:text/javascript,export const store = {}';
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === refundURL && specifier === './store.mjs') {
      return { url: storeURL, shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { store } = await import(storeURL);
const { processRefund, resolveRefundWithEvidence } = await import(refundURL).finally(() => hook.deregister());

const start = Date.UTC(2026, 11, 30);
const merchant = { publicKey: () => 'seller' };
const id = 'offline-order';
const original = 'a'.repeat(64);
const prepared = 'b'.repeat(64);
const replacement = 'c'.repeat(64);
const offline = (status) => async () => {
  throw Object.assign(new Error('Horizon unavailable'), { response: { status } });
};

function fixture() {
  let invoices = { [id]: {
    id, memo: 'inv:offline', destination: 'seller', priceXLM: 1.5,
    createdAt: new Date(start).toISOString(), delivery: 'unavailable',
    payment: { txHash: original, payer: 'buyer', state: 'confirmed' },
    redeemedTxHash: original, refund: { status: 'pending', txHash: null },
  } };
  const audit = [];
  const settled = new Map();
  Object.assign(store, {
    invoices: () => structuredClone(invoices),
    saveInvoices: (all) => { invoices = structuredClone(all); },
    addAudit: (event) => audit.push(event),
    settledHashOwner: (hash) => settled.get(hash),
    recordSettledHash: (hash, order) => settled.set(hash, order),
  });
  const sends = [];
  async function nativeRefund({ beforeSubmit }) {
    sends.push(prepared);
    beforeSubmit(prepared, { maxTime: start / 1000 + 60 });
    throw new Error('connection lost after submit');
  }
  const run = (ms, lookup = offline(503)) =>
    processRefund(id, merchant, { now: start + ms, nativeRefund, lookup });
  return { audit, sends, run };
}

test('503 beyond expiry is inconclusive, and recovery confirms the original native refund once', async () => {
  const { audit, sends, run } = fixture();
  const waiting = await run(0);
  assert.equal(waiting.txHash, prepared);
  assert.equal(waiting.status, 'pending');
  assert.deepEqual(await run(179999, offline(404)), waiting);
  assert.deepEqual(await run(180001, offline(503)), waiting);
  assert.equal(audit.length, 0);
  const result = await run(190000, async (hash) => ({ tx: { hash, successful: true } }));
  assert.equal(result.status, 'refunded');
  assert.equal(result.txHash, prepared);
  assert.deepEqual(await run(200000), result);
  assert.deepEqual(sends, [prepared]);
  assert.deepEqual(audit.map(event => event.decision), ['REFUNDED']);
});

test('503 followed by 404 at the grace deadline hands off once and stops automatic submission', async () => {
  const { audit, sends, run } = fixture();
  await run(0);
  assert.equal((await run(179999)).status, 'pending');
  const review = await run(180000, offline(404));
  assert.equal(review.status, 'manual_review');
  assert.equal(review.errorCode, 'TX_EXPIRED_UNSUBMITTED');
  assert.equal(review.attemptedTxHash, prepared);
  assert.equal(review.txHash, null);
  assert.deepEqual(await run(181000), review);
  assert.deepEqual(sends, [prepared]);
  assert.deepEqual(audit.map(event => event.decision), ['REFUND_MANUAL_REVIEW']);
});

test('manual verification survives 503, then clears active errors after evidence confirms repayment', async () => {
  const { audit, run } = fixture();
  await run(0);
  const review = await run(5000, async (hash) => ({ tx: { hash, successful: false } }));
  assert.equal(review.errorCode, 'TX_FAILED_ON_CHAIN');
  const resolve = (lookup) => resolveRefundWithEvidence(id, replacement, 'seller', { lookup });
  await assert.rejects(resolve(offline(503)), { statusCode: 503 });
  assert.deepEqual(store.invoices()[id].refund, review);
  const result = await resolve(async (hash) => ({
    tx: { hash, successful: true, created_at: new Date(start + 10000).toISOString(), operation_count: 1 },
    operations: [{ type: 'payment', asset_type: 'native', from: 'seller', to: 'buyer', amount: '1.5000000' }],
  }));
  assert.equal(result.status, 'refunded');
  assert.equal(result.resolution, 'manual');
  assert.equal(result.txHash, replacement);
  assert.equal(result.attemptedTxHash, prepared);
  assert.deepEqual(audit.map(event => event.decision), ['REFUND_MANUAL_REVIEW', 'REFUNDED']);
  const saved = store.invoices()[id].refund;
  assert.deepEqual(saved, result);
  assert.deepEqual(Object.keys(saved).filter(key => ['lastError', 'errorCode', 'support'].includes(key)), []);
});
