import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as sdk from '@stellar/stellar-sdk';

const dir = mkdtempSync(join(tmpdir(), 'agentpay-refund-v65-'));
process.env.AGENTPAY_DATA_DIR = dir;
after(() => rmSync(dir, { recursive: true, force: true }));

const { NATIVE_SAC, refundInvoice, rpc } = await import('../src/contract.mjs');
const { createInvoice, getInvoice, redeemInvoice, verifyPaymentRecord } = await import('../src/merchant.mjs');
const { processRefund } = await import('../src/refunds.mjs');
const { store } = await import('../src/store.mjs');

const merchant = sdk.Keypair.random();
const payer = sdk.Keypair.random().publicKey();
const vault = sdk.StrKey.encodeContract(Buffer.alloc(32, 3));
const chainInvoiceId = '42'.repeat(32);
const preparedAtMs = Date.UTC(2026, 11, 16, 12);
let accountSequence = 100;
const txHash = () => randomBytes(32).toString('hex');
const simulationSuccess = (retval) => ({
  _parsed: true,
  transactionData: new sdk.SorobanDataBuilder(),
  result: { auth: [], retval },
});

function seedPendingRefund() {
  const invoice = createInvoice(merchant.publicKey());
  const invoices = store.invoices();
  const originalHash = txHash();
  Object.assign(invoices[invoice.id], {
    payment: {
      txHash: originalHash, payer, state: 'confirmed',
      vault: { contractId: vault, invoiceId: chainInvoiceId },
    },
    redeemedTxHash: originalHash,
    delivery: 'unavailable',
    refund: { status: 'pending', txHash: null },
  });
  store.saveInvoices(invoices);
  return invoice.id;
}

const xdrField = (obj, k) => (typeof obj?.[k] === 'function' ? obj[k]() : obj?.[k]);
const invokeArgs = (tx) => {
  const fn = tx.operations[0].func;
  return typeof fn.invokeContract === 'function' ? fn.invokeContract() : (fn.invokeContract ?? fn.value);
};

function mockRefundRpc(t, simulateRefund) {
  const sequence = String(accountSequence++);
  t.mock.method(rpc, 'getAccount', async (key) => new sdk.Account(key, sequence));
  return t.mock.method(rpc, 'simulateTransaction', async (tx) => {
    const call = invokeArgs(tx);
    assert.equal(Buffer.from(sdk.scValToNative(xdrField(call, 'args')[0])).toString('hex'), chainInvoiceId);
    return simulateRefund(String(xdrField(call, 'functionName')));
  });
}

function assertConfirmedRefund(id, hash) {
  const { refund, payment, redeemedTxHash } = getInvoice(id);
  assert.equal(refund.status, 'refunded');
  assert.equal(refund.txHash, hash);
  assert.equal(redeemedTxHash, payment.txHash);
  assert.notEqual(hash, payment.txHash);
  assert.equal(store.settledHashOwner(hash), id);
  assert.equal(store.audit().find((entry) => entry.txHash === hash)?.provenance, 'ON-CHAIN');
}

test('refundInvoice waits for beforeSubmit and passes the signed envelope hash', async (t) => {
  mockRefundRpc(t, (method) => simulationSuccess(method === 'is_refunded'
    ? sdk.xdr.ScVal.scvBool(false) : sdk.xdr.ScVal.scvVoid()));
  let recordHash;
  const callbackEntered = new Promise((resolve) => { recordHash = resolve; });
  let allowSubmission;
  const saved = new Promise((resolve) => { allowSubmission = resolve; });
  const submit = t.mock.method(rpc, 'sendTransaction', async (tx) => {
    assert.equal(tx.signatures.length, 1);
    const sig = xdrField(tx.signatures[0], 'signature');
    assert.ok(merchant.verify(tx.hash(), sig?.value ?? sig));
    return { status: 'PENDING', hash: Buffer.from(tx.hash()).toString('hex') };
  });
  const get = t.mock.method(rpc, 'getTransaction', async () => ({ status: 'SUCCESS' }));
  const refund = refundInvoice(vault, merchant, chainInvoiceId, {
    beforeSubmit: async (hash) => {
      recordHash(hash);
      await saved;
    },
  });
  const hash = await Promise.race([callbackEntered, refund]);
  const submissionsBeforeSave = submit.mock.callCount();
  allowSubmission();
  assert.deepEqual(await refund, { confirmed: true, txHash: hash });
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal(submissionsBeforeSave, 0);
  assert.equal(submit.mock.callCount(), 1);
  assert.deepEqual(get.mock.calls[0].arguments, [hash]);
});

test('a failed persistence hook stops the refund before any RPC submission', async (t) => {
  mockRefundRpc(t, (method) => simulationSuccess(method === 'is_refunded'
    ? sdk.xdr.ScVal.scvBool(false) : sdk.xdr.ScVal.scvVoid()));
  const submit = t.mock.method(rpc, 'sendTransaction', async () => assert.fail('unexpected submission'));
  const persistenceError = new Error('failed to persist callback state: Error(Contract, #23)');
  await assert.rejects(refundInvoice(vault, merchant, chainInvoiceId, {
    beforeSubmit: async () => { throw persistenceError; },
  }), (error) => error === persistenceError);
  assert.equal(submit.mock.callCount(), 0);
});

for (const reconciliation of ['is_refunded', '#23']) {
  test(`RPC timeout preserves the prepared hash when reconciliation sees ${reconciliation}`, async (t) => {
    const id = seedPendingRefund();
    let settled = false;
    let hash;
    const methods = [];
    mockRefundRpc(t, (method) => {
      methods.push(method);
      if (method === 'is_refunded') {
        return simulationSuccess(sdk.xdr.ScVal.scvBool(settled && reconciliation === 'is_refunded'));
      }
      if (settled) return { error: 'HostError: Error(Contract, #23)' };
      return simulationSuccess(sdk.xdr.ScVal.scvVoid());
    });
    const submit = t.mock.method(rpc, 'sendTransaction', async (tx) => {
      hash = Buffer.from(tx.hash()).toString('hex');
      assert.equal(getInvoice(id).refund.txHash, hash);
      assert.equal(getInvoice(id).refund.preparedAt, new Date(preparedAtMs).toISOString());
      settled = true;
      if (reconciliation === '#23') throw new Error('RPC submit response timed out');
      return { status: 'PENDING', hash };
    });
    const get = t.mock.method(rpc, 'getTransaction', async () => {
      throw new Error('RPC confirmation timed out');
    });

    const pending = await processRefund(id, merchant, { now: preparedAtMs });
    assert.equal(pending.status, 'pending');
    assert.equal(pending.txHash, hash);
    assert.match(pending.lastError, /timed out/);
    assert.equal(store.settledHashOwner(hash), id);
    assert.equal(store.audit().some((entry) => entry.txHash === hash && entry.decision === 'REFUNDED'), false);

    await processRefund(id, merchant, { now: preparedAtMs + 1_000 });
    assertConfirmedRefund(id, hash);
    assert.equal(getInvoice(id).refund.preparedAt, new Date(preparedAtMs).toISOString());
    assert.equal(submit.mock.callCount(), 1);
    assert.equal(get.mock.callCount(), reconciliation === 'is_refunded' ? 1 : 0);
    assert.deepEqual(methods, ['is_refunded', 'refund_invoice', 'is_refunded',
      ...(reconciliation === '#23' ? ['refund_invoice'] : [])]);
  });
}

test('a process exit during confirmation leaves a recoverable on-disk hash', async (t) => {
  const id = seedPendingRefund();
  const contractUrl = new URL('../src/contract.mjs', import.meta.url).href;
  const refundsUrl = new URL('../src/refunds.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import { writeSync } from 'node:fs';
    import * as sdk from '@stellar/stellar-sdk';
    import { rpc } from ${JSON.stringify(contractUrl)};
    import { processRefund } from ${JSON.stringify(refundsUrl)};
    const [id, secret] = process.argv.slice(1);
    rpc.getAccount = async (key) => new sdk.Account(key, '10');
    rpc.simulateTransaction = async (tx) => {
      const fn = tx.operations[0].func;
      const call = typeof fn.invokeContract === 'function' ? fn.invokeContract() : (fn.invokeContract ?? fn.value);
      const name = String(typeof call.functionName === 'function' ? call.functionName() : call.functionName);
      return {
        _parsed: true,
        transactionData: new sdk.SorobanDataBuilder(),
        result: { auth: [], retval: name === 'is_refunded'
          ? sdk.xdr.ScVal.scvBool(false) : sdk.xdr.ScVal.scvVoid() },
      };
    };
    rpc.sendTransaction = async (tx) => ({ status: 'PENDING', hash: Buffer.from(tx.hash()).toString('hex') });
    rpc.getTransaction = async (hash) => {
      writeSync(1, hash);
      process.exit(73);
    };
    await processRefund(id, sdk.Keypair.fromSecret(secret), { now: ${preparedAtMs} });
  `, id, merchant.secret()], { cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 15_000 });
  assert.ifError(child.error);
  assert.equal(child.status, 73, child.stderr);
  const hash = child.stdout;
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal(getInvoice(id).refund.txHash, hash);
  assert.equal(getInvoice(id).refund.preparedAt, new Date(preparedAtMs).toISOString());
  assert.equal(getInvoice(id).refund.status, 'pending');

  const simulate = mockRefundRpc(t, () => simulationSuccess(sdk.xdr.ScVal.scvBool(true)));
  const submit = t.mock.method(rpc, 'sendTransaction', async () => assert.fail('duplicate refund'));
  await processRefund(id, merchant, { now: preparedAtMs + 1_000 });
  assertConfirmedRefund(id, hash);
  assert.equal(simulate.mock.callCount(), 1);
  assert.equal(submit.mock.callCount(), 0);
});

test('an unconfirmed vault response leaves the hash pending for reconciliation', async () => {
  const id = seedPendingRefund();
  const hash = txHash();
  const result = await processRefund(id, merchant, {
    now: preparedAtMs,
    vaultRefund: async (_vault, _merchant, _invoice, { beforeSubmit }) => {
      await beforeSubmit(hash);
      return { confirmed: false, txHash: null };
    },
  });
  assert.equal(result.status, 'pending');
  assert.equal(result.txHash, hash);
  assert.equal(result.preparedAt, new Date(preparedAtMs).toISOString());
  assert.equal(result.lastCheckedAt, result.preparedAt);
});

test('existing three-argument vault refund implementations still work', async () => {
  const id = seedPendingRefund();
  const hash = txHash();
  await processRefund(id, merchant, {
    vaultRefund: async (contractId, signer, invoiceId) => {
      assert.equal(contractId, vault);
      assert.equal(signer, merchant);
      assert.equal(invoiceId, chainInvoiceId);
      return { confirmed: true, txHash: hash };
    },
  });
  assertConfirmedRefund(id, hash);
});

test('a confirmed legacy refund with no recorded hash does not fabricate hash evidence', async (t) => {
  const id = seedPendingRefund();
  mockRefundRpc(t, () => simulationSuccess(sdk.xdr.ScVal.scvBool(true)));
  const submit = t.mock.method(rpc, 'sendTransaction', async () => assert.fail('duplicate refund'));
  const result = await processRefund(id, merchant);
  assert.equal(result.status, 'refunded');
  assert.equal(result.txHash, null);
  assert.equal(submit.mock.callCount(), 0);
});

function paymentRecord() {
  const invoice = createInvoice(merchant.publicKey());
  const tx = {
    hash: txHash(), successful: true, created_at: invoice.createdAt, source_account: payer, memo: invoice.memo,
  };
  const native = {
    type: 'payment', asset_type: 'native', amount: '1.5000000', to: invoice.destination, source_account: payer,
  };
  const param = (value, type) => ({ value: sdk.nativeToScVal(value, { type }).toXDR('base64') });
  const invocation = {
    type: 'invoke_host_function',
    source_account: payer,
    parameters: [
      param(NATIVE_SAC, 'address'), param('transfer', 'symbol'), param(vault, 'address'),
      param(invoice.destination, 'address'), param(15_000_000n, 'i128'),
    ],
    asset_balance_changes: [{
      type: 'transfer', asset_type: 'native', from: vault, to: invoice.destination, amount: '1.5000000',
    }],
  };
  const extra = { type: 'manage_data', source_account: payer };
  return { invoice, tx, native, invocation, extra };
}

test('single-operation classic and Soroban records still verify', () => {
  const { invoice, tx, native, invocation } = paymentRecord();
  for (const op of [native, invocation]) {
    assert.deepEqual(verifyPaymentRecord({ tx, operations: [op] }, invoice, payer, { contractId: vault }), {
      ok: true, errors: [],
    });
  }
});

for (const [first, second] of [
  ['native', 'native'], ['native', 'extra'], ['native', 'invocation'],
  ['invocation', 'extra'], ['invocation', 'invocation'],
]) {
  test(`verification rejects an envelope containing ${first} and ${second}`, () => {
    const record = paymentRecord();
    const operations = [record[first], record[second]];
    const verdict = verifyPaymentRecord({ tx: record.tx, operations }, record.invoice, payer, { contractId: vault });
    assert.equal(verdict.ok, false);
    assert.match(verdict.errors.join(' '), /exactly one operation/);
  });
}

test('transaction operation_count rejects a partial Horizon operation list', () => {
  const { invoice, tx, native } = paymentRecord();
  const verdict = verifyPaymentRecord({ tx: { ...tx, operation_count: 2 }, operations: [native] }, invoice, payer);
  assert.equal(verdict.ok, false);
  assert.match(verdict.errors.join(' '), /exactly one operation/);
});

test('redeemInvoice returns 402 for a mixed envelope and releases no data', async () => {
  const { invoice, tx, native, invocation } = paymentRecord();
  const result = await redeemInvoice(invoice.id, tx.hash, payer, {
    contractId: vault, lookup: async () => ({ tx, operations: [invocation, native] }),
  });
  assert.equal(result.status, 402);
  assert.match(result.body.details.join(' '), /exactly one operation/);
  assert.equal(result.body.data, undefined);
  assert.equal(getInvoice(invoice.id).redeemedTxHash, null);
  assert.equal(store.settledHashOwner(tx.hash), null);
});
