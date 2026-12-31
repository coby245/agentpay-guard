import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, defaultPolicy, validatePolicy, Decision } from '../src/policy.mjs';
import { verifyPaymentRecord } from '../src/merchant.mjs';

const MERCHANT = 'G' + 'A'.repeat(55);
const STRANGER = 'G' + 'B'.repeat(55);
const policy = defaultPolicy([MERCHANT]); // perTx 10, daily 25, threshold 3
const fresh = { spentTodayXLM: 0 };

test('in-policy payment is approved', () => {
  const v = evaluate(policy, fresh, { destination: MERCHANT, amountXLM: 1.5 });
  assert.equal(v.decision, Decision.APPROVED);
});

test('oversized payment is blocked by per-tx cap', () => {
  const v = evaluate(policy, fresh, { destination: MERCHANT, amountXLM: 50 });
  assert.equal(v.decision, Decision.BLOCKED);
  assert.match(v.reasons[0], /per-transaction cap/);
});

test('unknown destination is blocked by allowlist', () => {
  const v = evaluate(policy, fresh, { destination: STRANGER, amountXLM: 1 });
  assert.equal(v.decision, Decision.BLOCKED);
  assert.match(v.reasons[0], /allowlist/);
});

test('daily cap blocks cumulative overspend', () => {
  const v = evaluate(policy, { spentTodayXLM: 24 }, { destination: MERCHANT, amountXLM: 2 });
  assert.equal(v.decision, Decision.BLOCKED);
  assert.match(v.reasons[0], /daily cap/);
});

test('allow rounding noise in prior spend while enforcing whole stroop prices and the exact cap', () => {
  const capped = { ...policy, dailyCapXLM: 0.8 };
  const decide = (spentTodayXLM, amountXLM) =>
    evaluate(capped, { spentTodayXLM }, { destination: MERCHANT, amountXLM }).decision;
  assert.equal(decide(0.1 + 0.2, 0.5), Decision.APPROVED);
  assert.equal(decide(0.1 + 0.2, 0.5000001), Decision.BLOCKED);
  assert.equal(decide(0.3000001, 0.5), Decision.BLOCKED);
  assert.equal(decide(0.30000001, 0.5), Decision.BLOCKED);
  assert.equal(decide(0, 0.1 + 0.2), Decision.BLOCKED);
  assert.equal(decide(0, '0.30000001'), Decision.BLOCKED);
});

test('large payment needs human approval, then passes when approved', () => {
  const pending = evaluate(policy, fresh, { destination: MERCHANT, amountXLM: 8 });
  assert.equal(pending.decision, Decision.NEEDS_APPROVAL);
  const approved = evaluate(policy, fresh, { destination: MERCHANT, amountXLM: 8, humanApproved: true });
  assert.equal(approved.decision, Decision.APPROVED);
});

test('human approval cannot override hard caps or allowlist', () => {
  assert.equal(
    evaluate(policy, fresh, { destination: MERCHANT, amountXLM: 50, humanApproved: true }).decision,
    Decision.BLOCKED,
  );
  assert.equal(
    evaluate(policy, fresh, { destination: STRANGER, amountXLM: 1, humanApproved: true }).decision,
    Decision.BLOCKED,
  );
});

test('invalid amounts are blocked', () => {
  for (const amountXLM of [0, -1, NaN, 'x']) {
    assert.equal(evaluate(policy, fresh, { destination: MERCHANT, amountXLM }).decision, Decision.BLOCKED);
  }
});

test('boundary values: exactly at caps is allowed', () => {
  const v = evaluate(policy, { spentTodayXLM: 15 }, { destination: MERCHANT, amountXLM: 10, humanApproved: true });
  assert.equal(v.decision, Decision.APPROVED);
});

test('validatePolicy catches threshold above per-tx cap', () => {
  const bad = { ...policy, approvalThresholdXLM: 99 };
  assert.ok(validatePolicy(bad).length > 0);
  assert.deepEqual(validatePolicy(policy), []);
});

// --- Merchant payment verification (fabricated Horizon records) ---
const invoice = { memo: 'apg:abc123', destination: MERCHANT, priceXLM: 1.5, createdAt: new Date().toISOString() };
const goodTx = { successful: true, memo: 'apg:abc123', source_account: 'GAGENT', created_at: new Date().toISOString() };
const goodOps = [{ type: 'payment', asset_type: 'native', to: MERCHANT, amount: '1.5000000', source_account: 'GAGENT' }];

test('merchant accepts a correct payment', () => {
  const v = verifyPaymentRecord({ tx: goodTx, operations: goodOps }, invoice, 'GAGENT');
  assert.equal(v.ok, true);
});

test('merchant rejects wrong memo nonce (replay of another invoice)', () => {
  const v = verifyPaymentRecord({ tx: { ...goodTx, memo: 'apg:other' }, operations: goodOps }, invoice, 'GAGENT');
  assert.equal(v.ok, false);
});

test('merchant rejects underpayment and wrong destination', () => {
  const under = verifyPaymentRecord(
    { tx: goodTx, operations: [{ ...goodOps[0], amount: '0.5000000' }] }, invoice, 'GAGENT');
  assert.equal(under.ok, false);
  const wrongDest = verifyPaymentRecord(
    { tx: goodTx, operations: [{ ...goodOps[0], to: STRANGER }] }, invoice, 'GAGENT');
  assert.equal(wrongDest.ok, false);
});

test('merchant rejects payment from a different source wallet', () => {
  const v = verifyPaymentRecord({ tx: { ...goodTx, source_account: STRANGER }, operations: goodOps }, invoice, 'GAGENT');
  assert.equal(v.ok, false);
});
