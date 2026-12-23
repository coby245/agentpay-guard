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

const requireX402 = createRequire(new URL('../x402/package.json', import.meta.url));
const { encodePaymentRequiredHeader } = requireX402('@x402/core/http');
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
const quoteHeaders = {
  MPP: { 'WWW-Authenticate': serializeMppChallenge(createMppStellarChargeChallenge({
    amountStroops: '100000', currency: order.asset, recipient: order.merchant,
  })) },
  x402: { 'PAYMENT-REQUIRED': encodePaymentRequiredHeader({
    x402Version: 2, resource: { url, description: 'Signal', mimeType: 'text/plain' },
    accepts: [{
      scheme: 'exact', network: order.network, amount: '100000', asset: order.asset, payTo: order.merchant,
      maxTimeoutSeconds: 60, extra: { areFeesSponsored: true },
    }],
  }) },
};

function attempt(name, pay, { patch = {}, options = {}, onSigned = () => new Response('OK') } = {}) {
  const commitment = { ...order, ...patch };
  const calls = { total: 0, signed: 0 };
  const promise = pay({
    url, vaultContractId: vault.contractId, invoiceId: vault.invoiceId,
    agentSecret: esm.Keypair.random().secret(),
    commitment, approvedCommitmentHash: computePurchaseCommitment(commitment),
    ...options,
    fetchImpl: async (_url, init) => {
      calls.total++;
      if (!init.headers) return new Response(null, { status: 402, headers: quoteHeaders[name] });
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
}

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
