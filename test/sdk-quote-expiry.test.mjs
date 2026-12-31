import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assertFinalQuote, createMppStellarChargeChallenge, guardedFetch, serializeMppChallenge,
} from '../sdk/guarded-fetch.mjs';
import { premiumSignalCommitment } from '../sdk/purchase-commitment.mjs';

const commitment = premiumSignalCommitment({
  merchant: 'merchant', asset: 'XLM', amountBoundStroops: '20000000', expiryLedger: 5000,
});
const { merchant, asset, network } = commitment;
const amount = '15000000';
const past = Date.now() - 3_600_000;
const future = Date.now() + 3_600_000;
const iso = ms => new Date(ms).toISOString();
const challenge = (options = {}) => createMppStellarChargeChallenge({
  amountStroops: amount, recipient: merchant, currency: asset, network, expires: iso(future), ...options,
});
const offer = expiresAt => ({ scheme: 'exact', payTo: merchant, asset, network, amount, expiresAt });
const x402 = (...accepts) => ({ x402Version: 2, accepts });

function response(quote) {
  const headers = quote.accepts
    ? { 'payment-required': Buffer.from(JSON.stringify(quote)).toString('base64') }
    : { 'www-authenticate': [quote].flat().map(serializeMppChallenge).join(', ') };
  return new Response(null, { status: 402, headers });
}

async function checkout(quote, options = {}) {
  const calls = [];
  let reads = 0;
  const result = await guardedFetch(commitment.origin + commitment.path, {
    purpose: commitment.sku, maxAmount: 2, commitment,
    fetchImpl: async () => ++reads === 1 ? response(quote) : Response.json({ delivered: true }),
    pay: input => {
      calls.push(input);
      return { receipt: 'mock-tx' };
    },
    ...options,
  });
  return { result, calls, reads };
}

for (const [label, makeQuote] of [
  ['MPP', ms => challenge({ expires: iso(ms) })],
  ['x402 ISO', ms => x402(offer(iso(ms)))],
  ['x402 seconds', ms => x402(offer(Math.floor(ms / 1000)))],
  ['x402 milliseconds', ms => x402(offer(ms))],
]) {
  const stale = makeQuote(past);
  const fresh = makeQuote(future);

  test(`${label} checks expiry on the first 402 and on refresh before pay`, async () => {
    for (const [initial, options] of [[stale, {}], [fresh, { refreshQuote: () => stale }]]) {
      const { result, calls, reads } = await checkout(initial, options);
      assert.equal(calls.length, 0);
      assert.equal(reads, 1);
      assert.equal(result.decision, 'reject');
      assert.match(result.reason, /expir/i);
    }
  });

  test(`${label} checks the selected offer in both final quote verifiers`, async () => {
    const { result, calls } = await checkout(fresh);
    assert.equal(result.decision, 'allow');
    for (const verify of [assertFinalQuote, calls[0].verifyFinalQuote]) {
      assert.equal(verify(fresh).atomic, BigInt(amount));
      assert.throws(() => verify(stale), /expir/i);
      assert.throws(() => verify(response(stale)), /expir/i);
    }
  });
}

test('x402 selects the live offer and checks its expiry even when a different price is current', async () => {
  const stale = offer(iso(past));
  const live = offer(iso(future));
  const { result, calls } = await checkout(x402(stale, live));
  assert.equal(result.decision, 'allow');
  assert.deepEqual(calls[0].quote, live);
  assert.throws(() => calls[0].verifyFinalQuote(x402({ ...live, amount: '18000000' }, stale)));
  assert.equal(calls[0].verifyFinalQuote(x402(stale, live)).ok, true);
});

test('x402 rejects ambiguous or impossible offer expiry times', async () => {
  for (const expiry of ['123456789012', '2099-02-30T00:00:00Z']) {
    const quote = x402(offer(expiry));
    assert.equal((await checkout(quote)).calls.length, 0);
    assert.throws(() => assertFinalQuote(quote), /expir/i);
  }
});

for (const [label, initial, expired] of [
  ['MPP expiresAt', challenge(), { ...challenge(), expiresAt: iso(past) }],
  ['x402 invoice', x402(offer()), { ...offer(), invoice: { expiresAt: iso(past) } }],
  ['x402 invoice with header', x402(offer()), { headers: response(x402(offer(future))).headers, invoice: { expiresAt: iso(past) } }],
  ['x402 envelope', x402(offer()), { ...x402(offer(future)), expiresAt: iso(past) }],
  ['x402 envelope expires', x402(offer()), { ...x402(offer(future)), expires: iso(past) }],
]) {
  test(label + ' expiry applies to refreshed quotes before payment', async () => {
    const { result, calls } = await checkout(initial, { refreshQuote: () => expired });
    assert.equal(calls.length, 0);
    assert.match(result.reason, /expired/i);
    assert.throws(() => assertFinalQuote(expired), /expired/i);
  });
}

test('the selected quote can expire during refresh or just before signing its request', async t => {
  let now = past;
  t.mock.method(Date, 'now', () => now);
  for (const initial of [challenge(), { ...x402(offer()), expiresAt: String(future) }]) {
    now = past;
    const { calls } = await checkout(initial, { refreshQuote: () => { now = future; return 1.5; } });
    assert.equal(calls.length, 0);
    now = past;
    const { calls: [payment] } = await checkout(initial);
    now = future;
    assert.throws(() => payment.verifyFinalQuote(payment.quote), /expir/i);
    assert.throws(() => payment.verifyFinalQuote(structuredClone(payment.quote)), /expir/i);
  }
});

for (const [protocol, initial, headers] of [
  ['MPP', challenge(), { Authorization: 'Payment credential' }],
  ['x402', x402(offer(future)), { 'Payment-Signature': 'credential' }],
]) {
  test(`${protocol} blocks an expired signed GET after pay but still delivers a confirmed checkout`, async t => {
    let now;
    t.mock.method(Date, 'now', () => now);
    for (const confirmed of [false, true]) {
      now = past;
      const receipt = { invoiceId: 'order' };
      const { result, reads } = await checkout(initial, {
        pay: () => {
          now = future;
          return { headers, receipt, ...(confirmed ? { paymentState: 'confirmed' } : {}) };
        },
      });
      if (confirmed) {
        assert.equal(reads, 2);
        assert.equal(result.decision, 'allow');
        assert.equal(result.receipt.invoiceId, 'order');
      } else {
        assert.equal(reads, 1);
        assert.equal(result.code, 'PaymentRejected');
        assert.equal(result.receipt, null);
        assert.equal(result.invoiceId, 'order');
        assert.match(result.reason, /expired/i);
      }
    }
  });
}

test('MPP request expiry applies when the challenge has no expiry', async () => {
  const stale = challenge({ expires: undefined });
  stale.request.expires = String(Math.floor(past / 1000));
  assert.throws(() => assertFinalQuote(stale), /expir/i);
  assert.throws(() => assertFinalQuote(stale.request), /expir/i);
  assert.equal((await checkout(stale)).calls.length, 0);
});

test('MPP selects the first live challenge matching the order and both price limits', async () => {
  const selected = challenge();
  const candidates = [
    challenge({ expires: iso(past) }), challenge({ network: 'stellar:pubnet' }),
    challenge({ currency: 'USDC' }), challenge({ recipient: 'other' }),
    challenge({ amountStroops: '30000000' }), selected, challenge({ amountStroops: '10000000' }),
  ];
  for (const options of [{ maxAmount: 4 }, { commitment: { ...commitment, amountBoundStroops: '40000000' } }]) {
    const { result, calls } = await checkout(candidates, options);
    assert.equal(result.decision, 'allow');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].mppChallenge.id, selected.id);
    assert.deepEqual(calls[0].quote, selected.request);
    assert.equal(calls[0].verifyFinalQuote(response(candidates)).atomic, BigInt(amount));
  }
});

test('MPP selection uses the actual charge fields and Stellar network', async () => {
  const missingAsset = challenge();
  delete missingAsset.request.currency;
  const wrongAsset = challenge({ currency: 'USDC' });
  wrongAsset.request.asset = asset;
  const wrongPayee = challenge({ recipient: 'other' });
  wrongPayee.request.payTo = merchant;
  const selected = challenge({ network: 'testnet' });
  const { calls } = await checkout([missingAsset, wrongAsset, wrongPayee, selected]);
  assert.equal(calls[0].mppChallenge.id, selected.id);
  assert.throws(() => calls[0].verifyFinalQuote(wrongAsset), /asset/);
  assert.throws(() => calls[0].verifyFinalQuote(wrongPayee), /payTo/);
  const noNetwork = challenge();
  delete noNetwork.request.methodDetails.network;
  const other = challenge({ network: 'stellar:pubnet' });
  const pubnet = await checkout([noNetwork, other], { expectedNetwork: 'stellar:pubnet' });
  assert.equal(pubnet.calls[0].mppChallenge.id, other.id);
});

for (const [change, code] of [
  [{ network: 'stellar:pubnet' }, 'QuoteNetworkMismatch'],
  [{ currency: 'USDC' }, 'QuoteAssetMismatch'],
  [{ recipient: 'other' }, 'QuotePayeeMismatch'],
  [{ amountStroops: '30000000' }, 'QuoteAmountExceeded'],
]) {
  test(`MPP keeps ${code} when no challenge fits`, async () => {
    const { result, calls } = await checkout([challenge(change), challenge(change)]);
    assert.equal(calls.length, 0);
    assert.equal(result.code, code);
  });
}
