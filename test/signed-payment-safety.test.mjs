// Real signing path with a mocked RPC and merchant: what leaves the process, and what the caller is told.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import * as esm from '../x402/node_modules/@stellar/stellar-sdk/lib/esm/index.js';
import { guardedFetch } from '../sdk/guarded-fetch.mjs';
import { createMppStellarChargeChallenge, serializeMppChallenge } from '../sdk/mpp-wire.mjs';
import { computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';
import { payMppFromVault } from '../x402/vault-mpp.mjs';
import { payHttp402FromVault } from '../x402/vault-x402.mjs';

const { Keypair } = createRequire(import.meta.url)('@stellar/stellar-sdk');
const requireX402 = createRequire(new URL('../x402/package.json', import.meta.url));
const { decodePaymentRequiredHeader, decodePaymentSignatureHeader, encodePaymentRequiredHeader } = requireX402('@x402/core/http');
const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const evidence = read('../docs/evidence-v64-flagship.json');
const vault = evidence.httpX402UsdcVault;
const network = evidence.network;
const envelope = read('../testdata/vectors-v64.json').x402.envelopeXdr;
const recorded = () => new esm.FeeBumpTransaction(envelope, network).innerTransaction;
const authEntry = () => {
  const entry = recorded().operations[0].auth[0];
  entry.credentials.addressV2.signature = esm.xdr.ScVal.scvVoid();
  return entry;
};
const ledger = authEntry().credentials.addressV2.signatureExpirationLedger - 10;

// The ESM and CommonJS builds are separate module instances, and the two rails use both.
for (const sdk of new Set([esm, requireX402('@stellar/stellar-sdk')])) {
  Object.assign(sdk.rpc.Server.prototype, {
    getNetwork: async () => ({ passphrase: network }),
    getLatestLedger: async () => ({ sequence: ledger }),
    prepareTransaction: async (tx) => {
      const env = tx.toEnvelope();
      env.value.tx.operations[0].body.value.auth = [sdk.xdr.SorobanAuthorizationEntry.fromXdr(authEntry().toXdr())];
      return new sdk.Transaction(env.toXDR('base64'), network);
    },
    simulateTransaction: async (tx) => ({
      _parsed: true, latestLedger: ledger, events: [], minResourceFee: '20590',
      transactionData: new sdk.SorobanDataBuilder(recorded().toEnvelope().value.tx.ext.value),
      result: {
        auth: tx.operations[0].auth.length ? tx.operations[0].auth : [authEntry()],
        retval: sdk.xdr.ScVal.scvVoid(),
      },
    }),
  });
  sdk.Horizon.Server.prototype.ledgers = () => ({
    limit() { return this; }, order() { return this; }, async call() { return { records: [] }; },
  });
}

const other = esm.Keypair.random().publicKey();
const order = {
  version: 2, network: 'stellar:testnet', merchant: evidence.vault.merchant, asset: vault.tokenSac,
  method: 'GET', origin: 'https://merchant.invalid', path: '/signal', query: '', sku: 'signal',
  amountBoundStroops: '100000', expiryLedger: String(ledger + 100),
};
const url = order.origin + order.path;
const charge = { amountStroops: '100000', currency: order.asset, recipient: order.merchant };
const quoteHeaders = {
  MPP: { 'WWW-Authenticate': serializeMppChallenge(createMppStellarChargeChallenge(charge)) },
  x402: { 'PAYMENT-REQUIRED': encodePaymentRequiredHeader({
    x402Version: 2, resource: { url, description: 'Signal', mimeType: 'text/plain' },
    accepts: [{
      scheme: 'exact', network: order.network, amount: '100000', asset: order.asset, payTo: order.merchant,
      maxTimeoutSeconds: 60, extra: { areFeesSponsored: true },
    }],
  }) },
};

function attempt(name, pay, { patch = {}, options = {}, headers = quoteHeaders[name], onSigned = () => new Response('OK') } = {}) {
  const commitment = { ...order, ...patch };
  const calls = { total: 0, signed: 0 };
  const promise = pay({
    url, vaultContractId: vault.contractId, invoiceId: vault.invoiceId,
    agentSecret: esm.Keypair.random().secret(),
    commitment, approvedCommitmentHash: computePurchaseCommitment(commitment),
    ...options,
    fetchImpl: async (_url, init) => {
      calls.total++;
      if (!init.headers) return new Response(null, { status: 402, headers });
      calls.signed++;
      return onSigned();
    },
  });
  return { calls, promise };
}
const lost = () => { throw new Error('connection lost'); };

for (const [name, pay] of [['MPP', payMppFromVault], ['x402', payHttp402FromVault]]) {
  test(`${name} signs once for the approved order, also when the caller repeats its payee, asset and network`, async () => {
    for (const options of [{}, { expectedPayTo: order.merchant, expectedAsset: order.asset, expectedNetwork: 'testnet' }]) {
      const { calls, promise } = attempt(name, pay, { options });
      assert.equal((await promise).status, 200);
      assert.deepEqual(calls, { total: 2, signed: 1 });
    }
  });

  for (const [label, input, message] of [
    ['a POST order', { patch: { method: 'POST' } }, /MandateMismatch/],
    ['an order with a body', { patch: { body: 'abc' } }, /MandateMismatch/],
    ['a payee override', { patch: { merchant: other }, options: { expectedPayTo: order.merchant } }, /expectedPayTo .*conflicts/],
    ['an asset override', { patch: { asset: vault.contractId }, options: { expectedAsset: order.asset } }, /expectedAsset .*conflicts/],
    ['a network override', { options: { expectedNetwork: 'stellar:pubnet' } }, /conflicts/],
  ]) {
    test(`${name} contacts nobody for ${label}`, async () => {
      const { calls, promise } = attempt(name, pay, input);
      await assert.rejects(promise, message);
      assert.deepEqual(calls, { total: 0, signed: 0 });
    });
  }

  test(`${name} accepts a v1 order that has no query field`, async () => {
    const { promise } = attempt(name, pay, { patch: { version: 1, query: undefined } });
    assert.equal((await promise).status, 200);
  });

  test(`${name} marks a payment uncertain when the reply is lost after signing`, async () => {
    const { calls, promise } = attempt(name, pay, { onSigned: lost });
    await assert.rejects(promise, (error) => {
      assert.equal(error.paymentUncertain, true);
      assert.match(error.message, /after the signed .* payment was sent: connection lost/);
      return true;
    });
    assert.equal(calls.signed, 1);
  });

  test(`${name} marks a payment uncertain when the paid body breaks without a receipt`, async () => {
    const { promise } = attempt(name, pay, {
      onSigned: () => new Response(new ReadableStream({ pull(controller) { controller.error(new Error('reset')); } })),
    });
    await assert.rejects(promise, (error) => error.paymentUncertain === true);
  });

  test(`guardedFetch reports a lost ${name} reply as uncertain, not as refused before signing`, async () => {
    const result = await guardedFetch(url, {
      purpose: 'signal', maxAmount: '0.01', commitment: order,
      fetchImpl: async () => Response.json({ priceXLM: '0.01' }, { status: 402 }),
      pay: () => attempt(name, pay, { onSigned: lost }).promise,
    });
    assert.equal(result.code, 'PaymentOutcomeUncertain');
    assert.equal(result.paymentUncertain, true);
    assert.equal(result.enforcementLayer, 'settlement_confirmation');
    assert.equal(result.status, 504);
  });

  test(`guardedFetch reports HTTP 408 after a signed ${name} payment as uncertain`, async () => {
    const result = await guardedFetch(url, {
      purpose: 'signal', maxAmount: '0.01', commitment: order,
      fetchImpl: async () => Response.json({ priceXLM: '0.01' }, { status: 402 }),
      pay: () => attempt(name, pay, { onSigned: () => new Response('Request timeout', { status: 408 }) }).promise,
    });
    assert.equal(result.code, 'PaymentOutcomeUncertain');
    assert.equal(result.paymentUncertain, true);
    if (name === 'MPP') assert.equal(result.invoiceId, vault.invoiceId);
  });
}

const required = decodePaymentRequiredHeader(quoteHeaders.x402['PAYMENT-REQUIRED']);
const x402Headers = (offers, fields = {}) => ({
  'PAYMENT-REQUIRED': encodePaymentRequiredHeader({ ...required, ...fields,
    accepts: offers.map(o => ({ ...required.accepts[0], ...o })) }),
});

test('x402 skips expired offers and refuses an invalid or expired quote before signing', async t => {
  const sign = t.mock.method(Keypair.prototype, 'sign');
  const expired = { expires: '2000-01-01T00:00:00Z' };
  for (const headers of [x402Headers([expired]), x402Headers([{ expires: '2099-02-30T00:00:00Z' }]),
    x402Headers([{}], { expiresAt: 946684800 }), x402Headers([{ expiresAt: 'bad' }], { expires: 4070908800 })]) {
    const { promise, calls } = attempt('x402', payHttp402FromVault, { headers });
    await assert.rejects(promise, /expir/i);
    assert.deepEqual(calls, { total: 1, signed: 0 });
  }
  assert.equal(sign.mock.callCount(), 0);
  const headers = x402Headers([expired, { expiresAt: '4070908800000' }]);
  const { promise, calls } = attempt('x402', payHttp402FromVault, { headers });
  const result = await promise;
  assert.equal(decodePaymentSignatureHeader(result.headers['PAYMENT-SIGNATURE']).accepted.expiresAt, '4070908800000');
  assert.deepEqual(calls, { total: 2, signed: 1 });
  assert.equal(sign.mock.callCount(), 1);
});

test('old millisecond timestamps never become future seconds on either payment path', async t => {
  const sign = t.mock.method(Keypair.prototype, 'sign');
  for (const expires of [946684800000, '946684800000']) {
    const challenge = createMppStellarChargeChallenge(charge);
    challenge.request.expires = expires;
    for (const [rail, pay, headers] of [
      ['MPP', payMppFromVault, { 'WWW-Authenticate': serializeMppChallenge(challenge) }],
      ['x402', payHttp402FromVault, x402Headers([{ expires }])],
    ]) {
      const { promise, calls } = attempt(rail, pay, { headers });
      await assert.rejects(promise, /expir/i);
      assert.deepEqual(calls, { total: 1, signed: 0 });
    }
  }
  assert.equal(sign.mock.callCount(), 0);
});

test('x402 selects the sponsored positive string price before authorizing', async t => {
  const sign = t.mock.method(Keypair.prototype, 'sign');
  for (const bad of [{ amount: 100000 }, { amount: '0' }, { extra: { areFeesSponsored: false } }]) {
    for (const offers of [[bad, {}], [{}, bad]]) {
      const { promise, calls } = attempt('x402', payHttp402FromVault, { headers: x402Headers(offers) });
      const result = await promise;
      const { accepted } = decodePaymentSignatureHeader(result.headers['PAYMENT-SIGNATURE']);
      assert.deepEqual(accepted, required.accepts[0]);
      assert.deepEqual(calls, { total: 2, signed: 1 });
    }
  }
  assert.equal(sign.mock.callCount(), 6);
});

test('x402 stops if a quote expires during either simulation, without switching offers', async t => {
  const rpc = esm.rpc.Server.prototype, simulate = rpc.simulateTransaction;
  const sign = t.mock.method(Keypair.prototype, 'sign');
  const expires = Date.now() + 60_000;
  let now, expireAfterSigning;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(rpc, 'simulateTransaction', async tx => {
    if (!!tx.operations[0].auth.length === expireAfterSigning) now = expires;
    return simulate(tx);
  });
  const headers = x402Headers([{ expires }, {}]);
  for (expireAfterSigning of [false, true]) {
    now = expires - 60_000;
    const { promise, calls } = attempt('x402', payHttp402FromVault, { headers });
    await assert.rejects(promise, /expir/i);
    assert.deepEqual(calls, { total: 1, signed: 0 });
    assert.equal(sign.mock.callCount(), Number(expireAfterSigning));
  }
});

test('MPP selects a live sponsored offer matching the order and signs once', async t => {
  const sign = t.mock.method(Keypair.prototype, 'sign');
  const offer = (change, fields) => {
    const challenge = createMppStellarChargeChallenge({ ...charge, ...change });
    Object.assign(challenge.request, fields);
    return serializeMppChallenge(challenge);
  };
  const live = offer({ id: 'live', expires: '2099-01-01T00:00:00Z' });
  const stale = offer({ expires: '2000-01-01T00:00:00Z' });
  const invalid = [offer({}, { amount: '0x186a0' }), offer({}, { expires: 'bad' }), offer({ feePayer: false })];
  for (const offers of [[stale, offer({ recipient: other }), ...invalid, live], [live, stale]]) {
    const headers = { 'WWW-Authenticate': offers.join(', ') };
    const { promise, calls } = attempt('MPP', payMppFromVault, { headers });
    assert.equal((await promise).challengeId, 'live');
    assert.deepEqual(calls, { total: 2, signed: 1 });
  }
  assert.equal(sign.mock.callCount(), 2);
});

test('MPP does not send a payment if the price expires while signing', async t => {
  const expires = Date.now() + 60_000;
  const headers = { 'WWW-Authenticate': serializeMppChallenge(createMppStellarChargeChallenge({
    ...charge, expires: new Date(expires),
  })) };
  const sign = Keypair.prototype.sign;
  t.mock.method(Keypair.prototype, 'sign', function (...args) {
    t.mock.method(Date, 'now', () => expires);
    return sign.apply(this, args);
  });
  const { promise, calls } = attempt('MPP', payMppFromVault, { headers });
  await assert.rejects(promise, /expired before sending/);
  assert.deepEqual(calls, { total: 1, signed: 0 });
});

test('MPP validates maxBodyBytes before requesting a quote and accepts zero', async () => {
  for (const maxBodyBytes of [-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const { promise, calls } = attempt('MPP', payMppFromVault, { options: { maxBodyBytes } });
    await assert.rejects(promise, { name: 'RangeError', message: /maxBodyBytes/ });
    assert.deepEqual(calls, { total: 0, signed: 0 });
  }
  const { promise } = attempt('MPP', payMppFromVault, { options: { maxBodyBytes: 0 }, onSigned: () => new Response(null) });
  assert.equal((await promise).status, 200);
});

test('x402 marks a payment uncertain when the settlement header is malformed', async () => {
  const { promise } = attempt('x402', payHttp402FromVault, {
    onSigned: () => new Response('OK', { headers: { 'PAYMENT-RESPONSE': '%%%' } }),
  });
  await assert.rejects(promise, (error) => error.paymentUncertain === true && /Malformed PAYMENT-RESPONSE/.test(error.message));
});

test('guardedFetch refuses an approved order it cannot send, before any request', async () => {
  for (const patch of [{ method: 'POST' }, { body: 'abc' }]) {
    const result = await guardedFetch(url, {
      purpose: 'signal', maxAmount: '0.01', commitment: { ...order, ...patch },
      fetchImpl: () => assert.fail('fetch called'), pay: () => assert.fail('pay called'),
    });
    assert.equal(result.code, 'MandateMismatch');
    assert.equal(result.enforcementLayer, 'layer1_sdk_presign');
  }
});
