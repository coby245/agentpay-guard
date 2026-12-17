import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { after, test } from 'node:test';
import * as sdk from '@stellar/stellar-sdk';

const tempRoot = resolve(tmpdir());
const dir = mkdtempSync(join(tempRoot, 'agentpay-smart-redeem-'));
process.env.AGENTPAY_DATA_DIR = dir;
after(() => {
  assert.equal(dirname(resolve(dir)), tempRoot);
  rmSync(dir, { recursive: true, force: true });
});

const { createInvoice, getInvoice, inspectReceipt, redeemInvoice, verifyPaymentRecord } =
  await import('../src/merchant.mjs');
const { bindPayment, resolveRefundWithEvidence } = await import('../src/refunds.mjs');
const { store } = await import('../src/store.mjs');
const {
  cancelInvoice, classifyVaultRefundError, isInvoiceCancelled, NATIVE_SAC, parseCheckAuthError,
  parseExactStroops, rpc,
} = await import('../src/contract.mjs');

const merchant = sdk.Keypair.random();
const payer = sdk.Keypair.random().publicKey();
const facilitator = sdk.Keypair.random().publicKey();
const vault = sdk.StrKey.encodeContract(Buffer.alloc(32, 3));
const otherVault = sdk.StrKey.encodeContract(Buffer.alloc(32, 4));
const invoiceId = '05'.repeat(32);
const issuer = sdk.Keypair.random().publicKey();
const tokenSac = new sdk.Asset('USDC', issuer).contractId(sdk.Networks.TESTNET);
const param = (value, type) => ({ value: sdk.nativeToScVal(value, { type }).toXDR('base64') });

function checkout({ bound = true, token = NATIVE_SAC } = {}) {
  const invoice = createInvoice(merchant.publicKey(), { payer });
  const hash = randomBytes(32).toString('hex');
  if (bound) bindPayment(invoice.id, hash, payer, { contractId: vault, invoiceId, tokenSac: token });
  const record = {
    tx: { hash, successful: true, created_at: invoice.createdAt, source_account: facilitator },
    operations: [{
      type: 'invoke_host_function',
      source_account: facilitator,
      parameters: [
        param(token, 'address'), param('transfer', 'symbol'), param(vault, 'address'),
        param(merchant.publicKey(), 'address'), param(15_000_000n, 'i128'),
      ],
      asset_balance_changes: [{
        type: 'transfer',
        ...(token === NATIVE_SAC
          ? { asset_type: 'native' }
          : { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: issuer }),
        from: vault, to: merchant.publicKey(), amount: '1.5000000',
      }],
    }],
  };
  const op = record.operations[0];
  const lookup = async () => record;
  const redeem = (opts = {}) => redeemInvoice(invoice.id, hash, payer, { contractId: vault, lookup, ...opts });
  return { invoice, hash, record, op, lookup, redeem };
}

test('a facilitator-sponsored SAC transfer releases data and records the vault payment', async () => {
  const { invoice, hash, redeem } = checkout();
  const response = await redeem();
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.txHash, hash);
  assert.ok(response.body.data.signal);
  assert.equal(getInvoice(invoice.id).payment.vault.mode, 'x402_smart_account');
});

test('SAC transfer from a different contract fails even with a matching transfer event', async () => {
  const { op, redeem } = checkout();
  op.parameters[2] = param(otherVault, 'address');
  assert.equal((await redeem()).status, 402);
});

test('SAC invocation with missing balance changes cannot release data', async () => {
  const { op, redeem } = checkout();
  delete op.asset_balance_changes;
  assert.equal((await redeem()).status, 402);
});

test('an invocation or an actual transfer short by one stroop fails verification', async () => {
  const { op, redeem } = checkout();
  op.parameters[4] = param(14_999_999n, 'i128');
  assert.equal((await redeem()).status, 402);
  op.parameters[4] = param(15_000_000n, 'i128');
  op.asset_balance_changes[0].amount = '1.4999999';
  assert.equal((await redeem()).status, 402);
});

test('the SAC invocation and balance evidence both identify the invoice recipient', async () => {
  const { op, redeem } = checkout();
  op.parameters[3] = param(payer, 'address');
  assert.equal((await redeem()).status, 402);
  op.parameters[3] = param(merchant.publicKey(), 'address');
  op.asset_balance_changes[0].to = payer;
  assert.equal((await redeem()).status, 402);
});

test('USDC requires the configured SAC and a transfer from the matching asset issuer', async () => {
  const { invoice, record, op, redeem } = checkout({ token: tokenSac });
  assert.equal(verifyPaymentRecord(record, invoice, payer, { contractId: vault }).ok, false);
  op.asset_balance_changes[0].asset_issuer = facilitator;
  assert.equal((await redeem()).status, 402);
  op.asset_balance_changes[0].asset_issuer = issuer;
  assert.equal((await redeem()).status, 200);
});

test('a bound Smart Account checkout requires the exact amount and transaction hash', async () => {
  const { record, op, redeem } = checkout();
  op.parameters[4] = param(15_000_001n, 'i128');
  op.asset_balance_changes[0].amount = '1.5000001';
  assert.equal((await redeem()).status, 402);
  op.parameters[4] = param(15_000_000n, 'i128');
  record.tx.hash = 'ff'.repeat(32);
  assert.equal((await redeem()).status, 402);
});

test('the same hash cannot redeem two invoices during a claim or after the original order is pruned', async () => {
  const { invoice, hash, lookup, redeem } = checkout({ bound: false });
  const other = createInvoice(merchant.publicKey(), { payer });
  let finishLookup;
  const waiting = redeem({ lookup: () => new Promise((finish) => { finishLookup = finish; }) });
  const replay = () => redeemInvoice(other.id, hash.toUpperCase(), payer, { contractId: vault, lookup });
  assert.equal((await replay()).status, 409);
  finishLookup(await lookup());
  assert.equal((await waiting).status, 200);
  const retained = store.invoices();
  delete retained[invoice.id];
  store.saveInvoices(retained);
  assert.equal((await replay()).status, 409);
});

test('inspectReceipt recovers after a Horizon timeout, then returns the saved payload', async () => {
  const { invoice, hash, lookup, redeem } = checkout();
  assert.equal((await redeem({ lookup: async () => { throw new Error('timeout'); } })).status, 404);
  let lookups = 0;
  const options = { txHash: hash, payer, merchant, lookup: async () => { lookups++; return lookup(); } };
  const recovered = await inspectReceipt(options);
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.recovered, true);
  const again = await inspectReceipt(options);
  assert.deepEqual(again.body.data, recovered.body.data);
  assert.equal(again.body.invoiceId, invoice.id);
  assert.equal(lookups, 1);
});

test('a payment binding added during Horizon lookup is verified before the order can close', async () => {
  const { invoice, hash, record, redeem } = checkout({ bound: false });
  let finishLookup;
  const pending = redeem({ lookup: () => new Promise((finish) => { finishLookup = finish; }) });
  const boundHash = randomBytes(32).toString('hex');
  bindPayment(invoice.id, boundHash, payer, { contractId: vault, invoiceId });
  finishLookup(record);
  assert.equal((await pending).status, 409);
  const saved = getInvoice(invoice.id);
  assert.equal(saved.redeemedTxHash, null);
  assert.equal(saved.payment.txHash, boundHash);
  assert.equal(saved.redeemingTxHash, undefined);
});

test('unavailable data triggers a vault invoice refund with no second transfer on receipt recovery', async () => {
  const { invoice, hash, redeem } = checkout();
  let refunds = 0;
  const refundDeps = {
    vaultRefund: async (contractId, signer, billedInvoiceId) => {
      refunds++;
      assert.deepEqual([contractId, signer.publicKey(), billedInvoiceId], [vault, merchant.publicKey(), invoiceId]);
      return { confirmed: true, txHash: randomBytes(32).toString('hex') };
    },
  };
  const first = await redeem({ merchant, refundDeps, productFile: join(dir, 'missing.json') });
  assert.equal(first.status, 503);
  assert.equal(first.body.refund.status, 'refunded');
  const recovered = await inspectReceipt({ invoiceId: invoice.id, payer, merchant, refundDeps });
  assert.equal(recovered.body.txHash, hash);
  assert.equal(recovered.body.refund.status, 'refunded');
  assert.equal(refunds, 1);
});

test('manual Smart Account refund requires the correct asset, exact minimum and original vault', async () => {
  const { invoice, redeem } = checkout({ token: tokenSac });
  await redeem({ productFile: join(dir, 'missing.json') });
  const hash = randomBytes(32).toString('hex');
  const change = {
    type: 'transfer', asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: issuer,
    from: merchant.publicKey(), to: payer, amount: '1.5000000',
  };
  const lookup = async () => ({
    tx: { hash, successful: true, created_at: invoice.createdAt },
    operations: [{ type: 'invoke_host_function', asset_balance_changes: [change] }],
  });
  const resolveRefund = () => resolveRefundWithEvidence(invoice.id, hash, merchant.publicKey(), { lookup });
  await assert.rejects(resolveRefund, { statusCode: 402 });
  change.to = vault;
  change.asset_issuer = facilitator;
  await assert.rejects(resolveRefund, { statusCode: 402 });
  change.asset_issuer = issuer;
  change.amount = '1.4999999';
  await assert.rejects(resolveRefund, { statusCode: 402 });
  change.amount = '1.5000000';
  assert.equal((await resolveRefund()).status, 'refunded');
});

const { xdr } = sdk;
const xdrField = (obj, k) => (typeof obj?.[k] === 'function' ? obj[k]() : obj?.[k]);
const invokeArgs = (op) => {
  const fn = op.func;
  return typeof fn.invokeContract === 'function' ? fn.invokeContract() : (fn.invokeContract ?? fn.value);
};
function diagnostic(code) {
  return new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: null,
      type: typeof xdr.ContractEventType.diagnostic === 'function'
        ? xdr.ContractEventType.diagnostic()
        : xdr.ContractEventType.diagnostic,
      body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({
        topics: [sdk.nativeToScVal('error', { type: 'symbol' })],
        data: xdr.ScVal.scvVec([xdr.ScVal.scvError(xdr.ScError.sceContract(code))]),
      })),
    }),
  });
}

for (const [code, name] of [[10, 'InvoiceAlreadyUsed'], [12, 'InvoiceMismatch'], [26, 'InvoiceCancelled']]) {
  test(`parseCheckAuthError recovers ${name} (#${code}) from diagnostic XDR`, () => {
    const error = 'Error(Auth, InvalidAction)';
    const event = diagnostic(code);
    assert.equal(parseCheckAuthError({ error, events: [event] }), name);
    assert.equal(parseCheckAuthError({ error, events: ['malformed', event.toXDR('base64')] }), name);
    assert.equal(parseCheckAuthError({ error: `Error(Contract, #${code})` }), name);
  });
}

test('diagnostics without a contract error stay unclassified', () => {
  assert.equal(parseCheckAuthError({ error: 'Error(Auth, InvalidAction)', events: ['malformed'] }), null);
  assert.equal(parseCheckAuthError(null), null);
  assert.equal(parseCheckAuthError({ error: 'Error(Contract, #24)' }), 'AgentSignerNotSet');
  assert.equal(parseCheckAuthError({ error: 'Error(Contract, #25)' }), 'UnsupportedAuthContext');
  assert.equal(parseCheckAuthError({ error: 'Error(Contract, #27)' }), 'UnauthorizedCancel');
});

test('decimal conversion preserves exact stroops and rejects sub-stroop precision', () => {
  for (const [input, expected] of [
    ['1.4999999', 14_999_999n], [1.5, 15_000_000n], [1e-7, 1n], [1.2e-6, 12n],
    ['9007199254740993.1234567', 90_071_992_547_409_931_234_567n],
    [0, 0n], ['-1', null], ['1.00000001', null], [1e-8, null], ['1e-7', null], [NaN, null],
  ]) {
    assert.equal(parseExactStroops(input), expected, String(input));
  }
});

test('cancelInvoice returns simulation rejections and never submits a rejected transaction', async (t) => {
  const callerKeypair = sdk.Keypair.random();
  t.mock.method(rpc, 'getAccount', async (key) => new sdk.Account(key, '10'));
  const simulate = t.mock.method(rpc, 'simulateTransaction', async () => ({
    error: 'Error(Contract, #27)',
  }));
  const submit = t.mock.method(rpc, 'sendTransaction', async () => assert.fail('rejected transaction submitted'));
  assert.deepEqual(await cancelInvoice({ contractId: vault, callerKeypair, invoiceId }), {
    ok: false, blockedBy: 'soroban-contract', error: 'UnauthorizedCancel',
  });
  const operation = simulate.mock.calls[0].arguments[0].operations[0];
  const call = invokeArgs(operation);
  assert.equal(String(xdrField(call, 'functionName')), 'cancel_invoice');
  assert.equal(sdk.scValToNative(xdrField(call, 'args')[0]), callerKeypair.publicKey());
  assert.equal(Buffer.from(sdk.scValToNative(xdrField(call, 'args')[1])).toString('hex'), invoiceId);
  assert.equal(submit.mock.callCount(), 0);
});

test('cancelInvoice signs the simulated transaction and waits for success', async (t) => {
  const callerKeypair = sdk.Keypair.random();
  t.mock.method(rpc, 'getAccount', async (key) => new sdk.Account(key, '10'));
  const simulate = t.mock.method(rpc, 'simulateTransaction', async () => ({
    _parsed: true, transactionData: new sdk.SorobanDataBuilder(),
    result: { auth: [], retval: xdr.ScVal.scvVoid() },
  }));
  const submit = t.mock.method(rpc, 'sendTransaction', async (tx) => {
    assert.equal(tx.signatures.length, 1);
    const sig = xdrField(tx.signatures[0], 'signature');
    assert.ok(callerKeypair.verify(tx.hash(), sig?.value ?? sig));
    return { status: 'PENDING', hash: Buffer.from(tx.hash()).toString('hex') };
  });
  const confirmed = t.mock.method(rpc, 'getTransaction', async () => ({ status: 'SUCCESS' }));
  const result = await cancelInvoice({ contractId: vault, callerKeypair, invoiceId });
  assert.equal(result.ok, true);
  assert.deepEqual(confirmed.mock.calls[0].arguments, [result.txHash]);
  assert.equal(simulate.mock.callCount(), 1);
  assert.equal(submit.mock.callCount(), 1);
});

test('isInvoiceCancelled returns booleans and rejects replies with the wrong type', async (t) => {
  t.mock.method(rpc, 'getAccount', async (key) => new sdk.Account(key, '10'));
  const answers = [xdr.ScVal.scvBool(true), xdr.ScVal.scvBool(false), xdr.ScVal.scvVoid()];
  t.mock.method(rpc, 'simulateTransaction', async (tx) => {
    assert.equal(String(xdrField(invokeArgs(tx.operations[0]), 'functionName')), 'is_cancelled');
    return { result: { retval: answers.shift() } };
  });
  assert.equal(await isInvoiceCancelled(vault, payer, invoiceId), true);
  assert.equal(await isInvoiceCancelled(vault, payer, invoiceId), false);
  await assert.rejects(isInvoiceCancelled(vault, payer, invoiceId), /Invalid is_cancelled return value/);
});

test('refund classification recognizes InvoiceCancelled as a contract rejection', () => {
  for (const error of ['InvoiceCancelled', 'Error(Contract, #26)']) {
    assert.equal(classifyVaultRefundError(error, 'refund_invoice').code, 'CONTRACT_REJECTED');
  }
});

test('cancelInvoice recovers InvoiceCancelled and UnauthorizedCancel from diagnostic event XDR', async (t) => {
  const callerKeypair = sdk.Keypair.random();
  t.mock.method(rpc, 'getAccount', async (key) => new sdk.Account(key, '10'));
  t.mock.method(rpc, 'sendTransaction', async () => assert.fail('rejected transaction submitted'));
  for (const [code, expected] of [[26, 'InvoiceCancelled'], [27, 'UnauthorizedCancel']]) {
    t.mock.method(rpc, 'simulateTransaction', async () => ({
      error: 'Error(Auth, InvalidAction)',
      events: [diagnostic(code)],
    }));
    const res = await cancelInvoice({ contractId: vault, callerKeypair, invoiceId });
    assert.deepEqual(res, { ok: false, blockedBy: 'soroban-contract', error: expected });
  }
});
