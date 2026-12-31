import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import * as sdk from '../x402/node_modules/@stellar/stellar-sdk/lib/esm/index.js';
import { acquireFeePayer } from '../x402/fee-payer.mjs';
import { TESTNET_CAIP2 } from '../x402/vault-mpp.mjs';
import {
  createVaultX402Client, normalizeSponsoredPayloadFee, startLocalX402Facilitator,
} from '../x402/vault-x402.mjs';

const read = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const { vault, httpX402UsdcVault: proof, network } = read('../docs/evidence-v64-flagship.json');
const recorded = new sdk.FeeBumpTransaction(read('../testdata/vectors-v64.json').x402.envelopeXdr, network).innerTransaction;
const [from, to, amount] = recorded.operations[0].func.invokeContract.args;
const event = {
  type: { name: 'contract' }, contractId: recorded.operations[0].func.invokeContract.contractAddress.contractId,
  body: { v0: { topics: [sdk.nativeToScVal('transfer', { type: 'symbol' }), from, to], data: amount } },
};
const requirement = {
  scheme: 'exact', network: 'stellar:testnet', amount: '100000', asset: proof.tokenSac,
  payTo: vault.merchant, maxTimeoutSeconds: 60, extra: { areFeesSponsored: true },
};

async function pair(t, { onConfirm, submission, beforeAccount, confirmMs = 100, terms = requirement } = {}) {
  const entry = sdk.xdr.SorobanAuthorizationEntry.fromXdr(recorded.operations[0].auth[0].toXdr());
  const ledger = entry.credentials.addressV2.signatureExpirationLedger - 10;
  entry.credentials.addressV2.signature = sdk.xdr.ScVal.scvVoid();
  const rpc = sdk.rpc.Server.prototype;
  t.mock.method(sdk.Horizon.Server.prototype, 'ledgers', () => ({
    limit() { return this; }, order() { return this; }, async call() { return { records: [] }; },
  }));
  t.mock.method(rpc, 'getLatestLedger', async () => ({ sequence: ledger }));
  t.mock.method(rpc, 'simulateTransaction', async tx => ({
    _parsed: true, latestLedger: ledger, events: [{ event }], minResourceFee: '20590',
    transactionData: new sdk.SorobanDataBuilder(recorded.toEnvelope().value.tx.ext.value),
    result: { auth: tx.operations[0].auth.length ? tx.operations[0].auth : [entry], retval: sdk.xdr.ScVal.scvVoid() },
  }));

  const sequences = [];
  let sequence = 41;
  t.mock.method(rpc, 'getAccount', async address => {
    await beforeAccount?.();
    return new sdk.Account(address, String(sequence));
  });
  t.mock.method(rpc, 'sendTransaction', async tx => {
    const duplicate = sequences.includes(tx.sequence);
    sequences.push(tx.sequence);
    if (submission) return submission(tx);
    if (duplicate) return { status: 'ERROR' };
    return { status: 'PENDING', hash: Buffer.from(tx.hash()).toString('hex') };
  });
  t.mock.method(rpc, 'getTransaction', async () => {
    // Only a closed ledger updates the account returned to the next request.
    await sleep(confirmMs);
    sequence++;
    onConfirm?.();
    return { status: 'SUCCESS' };
  });

  const facilitatorSecret = sdk.Keypair.random().secret(), agentSecret = sdk.Keypair.random().secret();
  const settle = await Promise.all(['ab', 'cd'].map(async byte => {
    const local = await startLocalX402Facilitator({ facilitatorSecret });
    t.after(local.close);
    const { client } = createVaultX402Client({ vaultContractId: proof.contractId, agentSecret, invoiceId: byte.repeat(32) });
    const payload = await client.createPaymentPayload({
      x402Version: 2, resource: { url: 'https://merchant.invalid/signal' }, accepts: [terms],
    });
    const body = JSON.stringify({
      paymentPayload: normalizeSponsoredPayloadFee(payload, network), paymentRequirements: terms,
    });
    return async () => {
      const response = await fetch(local.url + '/settle', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body,
      });
      assert.equal(response.status, 200);
      return response.json();
    };
  }));
  return { settle, sequences, feePayer: sdk.Keypair.fromSecret(facilitatorSecret).publicKey() };
}

test('two local x402 facilitators using one signer settle distinct invoices in sequence', async t => {
  const { settle, sequences } = await pair(t);
  const results = await Promise.all(settle.map(send => send()));
  assert.deepEqual(sequences, ['42', '43']);
  assert.deepEqual(results.map(r => r.success), [true, true]);
  assert.notEqual(results[0].transaction, results[1].transaction);
});

test('x402 waits for MPP to release the same testnet fee payer before reading its sequence', async t => {
  let reads = 0;
  const { settle, sequences, feePayer } = await pair(t, { beforeAccount: () => ++reads });
  const release = await acquireFeePayer(TESTNET_CAIP2, feePayer);
  // Give the loopback handler a turn after the complete request arrives, even on a slow runner.
  const received = Promise.withResolvers();
  const requests = channel('http.server.request.start');
  const observe = ({ request }) => {
    if (request.url === '/settle') request.once('end', () => setImmediate(received.resolve));
  };
  requests.subscribe(observe);
  const result = settle[0]();
  try {
    await Promise.race([received.promise, result]);
    assert.equal(reads, 0);
    assert.deepEqual(sequences, []);
  } finally {
    requests.unsubscribe(observe);
    release();
  }
  assert.equal((await result).success, true);
  assert.deepEqual(sequences, ['42']);
});

test('an x402 offer that expires behind another settlement is not submitted', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { settle, sequences } = await pair(t, {
    terms: { ...requirement, expiresAt: new Date(now + 10_000).toISOString() },
    onConfirm() { now += 15_000; },
  });
  const results = await Promise.all(settle.map(send => send()));
  assert.deepEqual(sequences, ['42']);
  assert.equal(results.find(r => !r.success)?.errorReason, 'payment_expired');
});

for (const outcome of ['SUCCESS', 'FAILED', 'DUPLICATE']) {
  test('x402 checks the signed hash and releases the sequence after confirmation (' + outcome + ')', async t => {
    t.mock.method(console, 'error', () => {});
    let hash;
    const { settle, sequences, feePayer } = await pair(t, {
      submission(tx) {
        hash = Buffer.from(tx.hash()).toString('hex');
        if (outcome === 'DUPLICATE') return { status: 'DUPLICATE' };
        throw new Error('RPC reply lost');
      },
    });
    const lookups = [];
    t.mock.method(sdk.rpc.Server.prototype, 'getTransaction', async value => {
      lookups.push(value);
      if (outcome === 'DUPLICATE' && lookups.length === 1) return { status: 'NOT_FOUND' };
      return { status: outcome === 'FAILED' ? 'FAILED' : 'SUCCESS' };
    });
    const result = await settle[0]();
    assert.deepEqual(lookups, outcome === 'DUPLICATE' ? [hash, hash] : [hash]);
    assert.deepEqual(sequences, ['42']);
    assert.equal(result.transaction, hash);
    assert.equal(result.success, outcome !== 'FAILED');
    assert.ok(!result.paymentUncertain);
    if (!result.success) assert.equal(result.errorReason, 'settle_exact_stellar_transaction_failed');
    (await acquireFeePayer(TESTNET_CAIP2, feePayer))();
  });
}

test('a rejected x402 submission frees the sequence without a lookup', async t => {
  const { settle, feePayer } = await pair(t, { submission: () => ({ status: 'TRY_AGAIN_LATER' }) });
  const lookup = t.mock.method(sdk.rpc.Server.prototype, 'getTransaction', async () => ({ status: 'SUCCESS' }));
  const result = await settle[0]();
  assert.equal(result.success, false);
  assert.equal(result.extra.rpcStatus, 'TRY_AGAIN_LATER');
  assert.equal(lookup.mock.callCount(), 0);
  (await acquireFeePayer(TESTNET_CAIP2, feePayer))();
});

for (const failure of ['timeout', 'error']) {
  test('a lookup ' + failure + ' keeps the x402 hash and blocks the next invoice', async t => {
    t.mock.method(console, 'error', () => {});
    const now = Date.now();
    t.mock.method(Date, 'now', () => now);
    let hash;
    const { settle, sequences } = await pair(t, {
      terms: { ...requirement, maxTimeoutSeconds: 1 },
      submission(tx) {
        hash = Buffer.from(tx.hash()).toString('hex');
        throw new Error('RPC reply lost');
      },
    });
    const lookup = t.mock.method(sdk.rpc.Server.prototype, 'getTransaction', () => {
      if (failure === 'error') throw new Error('lookup unavailable');
      return new Promise(() => {});
    });
    const result = await settle[0]();
    assert.equal(result.success, false);
    assert.equal(result.transaction, hash);
    assert.equal(result.paymentUncertain, true);
    assert.equal(result.errorReason, 'settlement_confirmation_timeout');
    assert.equal(lookup.mock.calls[0].arguments[0], hash);
    const next = await settle[1]();
    assert.deepEqual(sequences, ['42']);
    assert.equal(next.success, false);
    assert.equal(next.transaction, '');
    assert.equal(next.errorReason, 'fee_payer_busy');
    assert.match(next.errorMessage, /try again later/i);
  });
}

test('a late x402 account read cannot sign after the settlement deadline or stall the next order', async t => {
  let reads = 0;
  const { settle, sequences } = await pair(t, {
    terms: { ...requirement, maxTimeoutSeconds: 1 },
    beforeAccount: () => ++reads === 1 ? sleep(1400) : null,
  });
  const first = await settle[0]();
  assert.equal(first.success, false);
  assert.equal(first.transaction, '');
  assert.match(first.errorMessage, /not sent.*try again later/i);
  assert.equal((await settle[1]()).success, true);
  await sleep(500);
  assert.deepEqual(sequences, ['42']);
});

test('a late x402 confirmation keeps the hash and protects the pending sequence', async t => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { settle, sequences } = await pair(t, {
    terms: { ...requirement, maxTimeoutSeconds: 1 }, confirmMs: 1400,
  });
  const first = await settle[0]();
  assert.equal(first.paymentUncertain, true);
  assert.match(first.transaction, /^[0-9a-f]{64}$/);
  assert.equal((await settle[1]()).errorReason, 'fee_payer_busy');
  await sleep(500);
  assert.deepEqual(sequences, ['42']);
});
