import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';

// Private store in the test runner's temporary directory. No wallet is loaded or transaction sent.
const dir = mkdtempSync(resolve(tmpdir(), 'apg-policy-recovery-'));
const priorDir = process.env.AGENTPAY_DATA_DIR;
process.env.AGENTPAY_DATA_DIR = dir;
after(() => {
  if (priorDir === undefined) delete process.env.AGENTPAY_DATA_DIR;
  else process.env.AGENTPAY_DATA_DIR = priorDir;
  rmSync(dir, { recursive: true, force: true });
});
const { attemptPayment } = await import('../src/agent.mjs');
const { store } = await import('../src/store.mjs');
const { defaultPolicy } = await import('../src/policy.mjs');

const merchant = { publicKey: () => 'mock-merchant' };
const hash = 'ab'.repeat(32);
function fixture(t, day, cap = 2) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, day, 23, 59, 59) });
  store.savePolicy({ ...defaultPolicy([merchant.publicKey()]), dailyCapXLM: cap });
  assert.equal(store.spentToday(), 0);
  return (amountXLM, payImpl, hooks = {}) => {
    assert.equal(typeof payImpl, 'function');
    return attemptPayment({ agent: {}, merchant, destination: merchant.publicKey(), amountXLM, payImpl, ...hooks });
  };
}

const success = async () => ({ hash: 'cd'.repeat(32), ledger: 1 });
const rejected = async ({ beforeSubmit }) => {
  beforeSubmit(hash);
  throw Object.assign(new Error('rejected'), {
    response: { data: { extras: { result_codes: { transaction: 'tx_failed' } } } },
  });
};

test('a failure before submission releases only its reservation beside an equal successful payment', async t => {
  const pay = fixture(t, 1);
  const pending = Promise.withResolvers();
  const first = pay(1, () => pending.promise);
  assert.equal((await pay(1, success)).status, 200);
  assert.equal(store.spentToday(), 2);
  const blocked = t.mock.fn(success);
  assert.equal((await pay(0.0000001, blocked)).status, 403);
  assert.equal(blocked.mock.callCount(), 0);
  pending.reject(new Error('account lookup failed'));
  assert.equal((await first).status, 502);
  assert.equal(store.spentToday(), 1);
  assert.equal(store.audit()[0].decision, 'PAYMENT_FAILED');
});

test('definitive rejection releases once and leaves an uncertain reservation intact', async t => {
  const pay = fixture(t, 3);
  const onDefinitiveReject = t.mock.fn();
  const uncertain = await pay(1, async ({ beforeSubmit }) => {
    beforeSubmit('ef'.repeat(32));
    throw new Error('response lost');
  }, { onDefinitiveReject });
  assert.equal(uncertain.status, 202);
  assert.equal(uncertain.body.uncertain, true);
  assert.equal((await pay(1, rejected, { onDefinitiveReject })).status, 502);
  assert.equal(onDefinitiveReject.mock.callCount(), 1);
  assert.equal(onDefinitiveReject.mock.calls[0].arguments[0], hash);
  assert.equal(store.spentToday(), 1);
});

test('late rejection after UTC midnight cannot debit an equal new-day payment', async t => {
  const pay = fixture(t, 5, 1);
  const pending = Promise.withResolvers();
  const yesterday = pay(1, async args => {
    await pending.promise;
    return rejected(args);
  });
  assert.equal(store.spentToday(), 1);
  t.mock.timers.tick(1000);
  assert.equal(store.spentToday(), 0);
  assert.equal((await pay(1, success)).status, 200);
  pending.resolve();
  assert.equal((await yesterday).status, 502);
  assert.equal(store.spentToday(), 1);
  assert.equal((await pay(1, success)).status, 403);
});

test('a failed invoice bind before broadcast must return the reservation', async t => {
  const pay = fixture(t, 7);
  const submit = t.mock.fn(success);
  const result = await pay(1, async ({ beforeSubmit }) => {
    beforeSubmit(hash);
    return submit();
  }, { beforeSubmit() { throw new Error('invoice write failed'); } });
  assert.equal(submit.mock.callCount(), 0);
  assert.equal(store.spentToday(), 0);
  assert.equal(result.status, 502);
});

test('a definitive rejection releases the cap even if invoice cleanup throws', async t => {
  const pay = fixture(t, 9);
  const failure = new Error('invoice cleanup failed');
  await pay(1, rejected, { onDefinitiveReject() { throw failure; } })
    .catch(error => assert.equal(error, failure));
  assert.equal(store.spentToday(), 0);
});

test('a retry that exactly fills the cap in stroops remains eligible after rollback', async t => {
  const pay = fixture(t, 11, 0.3);
  assert.equal((await pay(0.2, rejected)).status, 502);
  assert.equal(store.spentToday(), 0);
  assert.equal((await pay(0.1, success)).status, 200);
  const retry = await pay(0.2, success);
  assert.equal(retry.status, 200, JSON.stringify(retry.body.reasons));
  assert.equal(store.spentToday(), 0.3);
});
