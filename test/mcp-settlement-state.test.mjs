import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCallTool } from '../mcp/server.mjs';
import { computePurchaseCommitment, premiumSignalCommitment } from '../sdk/purchase-commitment.mjs';

const origin = 'https://market.example.test';
const commitment = premiumSignalCommitment({
  origin, merchant: 'merchant-06', asset: 'XLM', expiryLedger: 100,
  amountBoundStroops: '20000000',
});
const commitmentHash = computePurchaseCommitment(commitment);
const purchase = {
  url: origin + '/api/merchant/data', commitment, mandateId: '06'.repeat(32),
  quotedAmount: 1.5, maxAmount: 2,
};
const invoiceId = 'ab'.repeat(32);
const txHash = 'cd'.repeat(32);
const checkout = 'http://localhost/pay';
const signedRetry = { receipt: { invoiceId }, headers: { 'payment-signature': 'mock' } };

function fixture({ quote = {}, paid = signedRetry, status = 200, delivery = {}, beforeReply } = {}) {
  const requests = [];
  const call = createCallTool({
    loadDeploymentImpl: () => ({ contractId: 'vault', agent: 'agent' }),
    readMandateImpl: () => ({
      merchant: commitment.merchant, purposeHashHex: commitmentHash, remaining: 2,
      expiryLedger: 100, latestLedger: 99, revoked: false,
    }),
    readContractStateImpl: () => ({ paused: false, perTxCapXLM: 2, remainingTodayXLM: 2 }),
    localCheckoutUrl: checkout, webhook: '',
    fetchImpl: async (url, init) => {
      requests.push([url, init.method ?? 'GET']);
      if (url === checkout) { beforeReply?.(); return Response.json(paid, { status }); }
      if (requests.length === 1) return Response.json({ priceXLM: 1.5, ...quote }, { status: 402 });
      return Response.json(delivery);
    },
  });
  const buy = () => call('guarded_fetch', { ...purchase, purpose: 'signal' });
  return { call, buy, requests };
}

function uncertain(result) {
  assert.equal(result.decision, 'reject');
  assert.equal(result.data, null);
  assert.equal(result.mandateId, purchase.mandateId);
  assert.equal(result.commitmentHash, commitmentHash);
  assert.equal(result.problemDetails.approvedCommitment, commitmentHash);
  assert.equal(result.problemDetails.invoiceId, invoiceId);
  assert.deepEqual(result.receipt, { invoiceId, txHash });
  for (const out of [result, result.problemDetails]) {
    assert.equal(out.code, 'PaymentOutcomeUncertain');
    assert.equal(out.enforcementLayer, 'settlement_confirmation');
    assert.equal(out.status, 504);
    assert.equal(out.paymentUncertain, true);
    assert.equal(out.signedStroops, 'unknown_reconcile_before_retry');
  }
}

for (const paymentState of ['pending', 'failed']) {
  test('MCP propagates ' + paymentState + ' after the signed GET and keeps lookup IDs', async () => {
    const { buy, requests } = fixture({ delivery: { paymentState, txHash } });
    const result = await buy();
    assert.deepEqual(requests, [[purchase.url, 'GET'], [checkout, 'POST'], [purchase.url, 'GET']]);
    uncertain(result);
  });

  test('MCP stops before delivery for checkout state ' + paymentState, async () => {
    const { buy, requests } = fixture({ paid: { paymentState, receipt: { invoiceId, txHash } } });
    const result = await buy();
    assert.deepEqual(requests, [[purchase.url, 'GET'], [checkout, 'POST']]);
    uncertain(result);
  });
}

test('MCP HTTP 202 with a transaction receipt follows the existing delivery contract', async () => {
  const receipt = { invoiceId, txHash };
  const { buy, requests } = fixture({ status: 202, paid: { receipt }, delivery: { signal: 'ok' } });
  const result = await buy();
  assert.equal(result.decision, 'allow');
  assert.deepEqual(result.receipt, receipt);
  assert.deepEqual(requests, [[purchase.url, 'GET'], [checkout, 'POST'], [purchase.url, 'GET']]);
});

test('MCP pending checkout keeps invoiceId alongside a string receipt for reconciliation', async () => {
  const paid = { paymentState: 'pending', invoiceId, receipt: 'order-reference' };
  const { buy, requests } = fixture({ status: 202, paid });
  const result = await buy();
  assert.deepEqual(requests, [[purchase.url, 'GET'], [checkout, 'POST']]);
  assert.equal(result.code, 'PaymentOutcomeUncertain');
  assert.equal(result.receipt, paid.receipt);
  assert.equal(result.problemDetails.invoiceId, invoiceId);
  assert.equal(result.invoiceId, invoiceId);
});

test('MCP preflight checks limits offline, expired offer stops before checkout', async () => {
  const { call, buy, requests } = fixture({ quote: { expiresAt: '2020-01-01T00:00:00Z' } });
  const check = await call('check_purchase', purchase);
  assert.equal(check.eligible, true, check.reasons.join(' '));
  assert.deepEqual(requests, []);
  const result = await buy();
  assert.deepEqual(requests, [[purchase.url, 'GET']]);
  assert.equal(result.commitmentHash, check.commitmentHash);
  assert.equal(result.decision, 'reject');
  assert.match(result.reason, /expired/);
  assert.equal(result.code, 'PaymentRejected');
  assert.equal(result.problemDetails.signedStroops, '0');
  assert.equal(result.problemDetails.paymentUncertain, false);
});

for (const confirmed of [true, false]) {
  test('MCP expiry during checkout, confirmed=' + confirmed, async t => {
    let now = 1_800_000_000_000;
    t.mock.method(Date, 'now', () => now);
    const paid = confirmed ? { paymentState: 'confirmed', receipt: { invoiceId, txHash } } : signedRetry;
    const { buy, requests } = fixture({
      quote: { expiresAt: now + 1000 }, paid, beforeReply: () => { now += 1000; },
    });
    const result = await buy();
    if (confirmed) {
      assert.equal(result.decision, 'allow');
      assert.deepEqual(result.receipt, paid.receipt);
      assert.deepEqual(requests, [[purchase.url, 'GET'], [checkout, 'POST'], [purchase.url, 'GET']]);
    } else {
      assert.equal(result.decision, 'reject');
      assert.match(result.reason, /expired/);
      assert.equal(result.problemDetails.signedStroops, '0');
      assert.equal(result.invoiceId, invoiceId);
      assert.deepEqual(requests, [[purchase.url, 'GET'], [checkout, 'POST']]);
    }
  });
}
