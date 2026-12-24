import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertFinalQuote, guardedFetch } from '../sdk/guarded-fetch.mjs';
import { premiumSignalCommitment } from '../sdk/purchase-commitment.mjs';

const url = 'http://127.0.0.1:4020/api/merchant/data'; // the URL in the approved order
const commitment = premiumSignalCommitment({
  merchant: 'approved-merchant', asset: 'XLM', amountBoundStroops: '30000000', expiryLedger: 100,
});
const approved = { priceXLM: '1.5', payTo: commitment.merchant, asset: 'XLM', network: 'stellar:testnet' };
const receipt = { txHash: 'mock-tx', invoiceId: 'mock-invoice', refund: { status: 'pending' } };

function checkout({ quote = approved, requirement, payment, ...options } = {}) {
  const calls = { pay: [], fetch: 0 };
  const headers = requirement ? {
    'payment-required': Buffer.from(JSON.stringify({ accepts: [requirement] })).toString('base64'),
  } : {};
  const result = guardedFetch(url, {
    maxAmount: 3,
    purpose: 'signal',
    commitment,
    fetchImpl: async () => ++calls.fetch === 1
      ? Response.json(quote, { status: 402, headers })
      : Response.json({ delivered: true }),
    pay: async (input) => {
      calls.pay.push(input);
      return payment ? payment(input) : { receipt };
    },
    ...options,
  });
  return { calls, result };
}

for (const [field, changed, reason] of [
  ['asset', 'USDC', /asset.*committed asset/i],
  ['network', 'stellar:pubnet', /network.*committed network/i],
  ['payTo', 'other-merchant', /payTo.*committed merchant/i],
]) {
  const mismatch = { ...approved, [field]: changed };
  test(`402 JSON rejects substituted ${field} before pay`, async () => {
    const { result, calls } = checkout({ quote: mismatch });
    const response = await result;
    assert.equal(response.decision, 'reject');
    assert.match(response.reason, reason);
    assert.equal(calls.pay.length, 0);
    assert.equal(calls.fetch, 1);
  });

  test(`x402 header rejects substituted ${field} at identical atomic amount`, async () => {
    const { result, calls } = checkout({ requirement: { ...mismatch, amount: '15000000' } });
    assert.match((await result).reason, reason);
    assert.equal(calls.pay.length, 0);
  });

  test(`refreshQuote rejects substituted ${field} before pay`, async () => {
    const { result, calls } = checkout({ refreshQuote: async () => mismatch });
    assert.match((await result).reason, reason);
    assert.equal(calls.pay.length, 0);
    assert.equal(calls.fetch, 1);
  });

  test(`paid.finalQuote rejects substituted ${field}, retains receipt and skips delivery`, async () => {
    const { result, calls } = checkout({ payment: () => ({ receipt, finalQuote: mismatch }) });
    const response = await result;
    assert.equal(response.decision, 'reject');
    assert.match(response.reason, reason);
    assert.strictEqual(response.receipt, receipt);
    assert.equal(calls.pay.length, 1);
    assert.equal(calls.fetch, 1);
  });
}

for (const quote of [
  { priceXLM: 1.5, destination: 'other-merchant' },
  { invoice: { priceXLM: 1.5, destination: 'other-merchant' } },
  { priceXLM: 1.5, merchant: 'other-merchant' },
  { priceXLM: 1.5, tokenSac: 'USDC' },
]) {
  test(`binds legacy quote metadata in ${JSON.stringify(quote)}`, async () => {
    const { result, calls } = checkout({ quote });
    assert.equal((await result).decision, 'reject');
    assert.equal(calls.pay.length, 0);
  });
}

test('header amount and body destination are bound together when header omits payTo', async () => {
  const { result, calls } = checkout({
    quote: { destination: 'other-merchant' },
    requirement: { amount: '15000000' },
  });
  assert.match((await result).reason, /payTo/);
  assert.equal(calls.pay.length, 0);
});

test('explicit expectations override commitment and are applied to the pre-sign verifier', async () => {
  const options = { expectedMerchant: 'explicit', expectedAsset: 'USDC', expectedNetwork: 'stellar:pubnet' };
  const quote = { priceXLM: '1.5', payTo: 'explicit', asset: 'USDC', network: 'stellar:pubnet' };
  const { result, calls } = checkout({
    ...options,
    quote,
    payment: ({ verifyFinalQuote }) => {
      assert.throws(() => verifyFinalQuote({ ...quote, network: 'stellar:testnet' }), /network/);
      assert.equal(verifyFinalQuote(quote).atomic, 15_000_000n);
      return { receipt };
    },
  });
  assert.equal((await result).decision, 'allow');
  assert.equal(calls.pay.length, 1);
});

test('explicit expectations bind a quote without a commitment', async () => {
  const { result, calls } = checkout({ commitment: undefined, expectedAsset: 'USDC' });
  assert.match((await result).reason, /asset/);
  assert.equal(calls.pay.length, 0);
  assert.throws(() => assertFinalQuote(approved, { expectedAsset: 'USDC' }), /asset/);
});

test('minimal legacy quotes remain valid at every phase', async () => {
  const quote = { priceXLM: 1.5 };
  const { result } = checkout({
    quote, refreshQuote: () => quote, payment: () => ({ receipt, finalQuote: quote }),
  });
  assert.equal((await result).decision, 'allow');
});

for (const [key, attachment] of [['receipt', receipt], ['settle', { ...receipt, transaction: 'settled' }]]) {
  test(`callback error preserves err.${key}, marks uncertainty, and skips delivery`, async () => {
    const { result, calls } = checkout({
      payment: () => {
        throw Object.assign(new Error('HTTP 503 after payment'), { receipt: '', [key]: attachment });
      },
    });
    const response = await result;
    assert.equal(response.decision, 'reject');
    assert.strictEqual(response.receipt, attachment);
    assert.equal(response.paymentUncertain, true);
    assert.match(response.reason, /receipt.*before retrying/i);
    assert.equal(calls.pay.length, 1);
    assert.equal(calls.fetch, 1);
  });
}

test('valid err.receipt wins over err.settle even on timeout', async () => {
  const { result } = checkout({
    payment: () => {
      throw Object.assign(new Error('confirmation stalled'), {
        code: 'ETIMEDOUT', receipt, settle: 'other-proof',
      });
    },
  });
  const response = await result;
  assert.strictEqual(response.receipt, receipt);
  assert.equal(response.paymentUncertain, true);
  assert.match(response.reason, /timed out/i);
});

const largePrice = '9007199254740993.0000001';
const largeAtomic = 90_071_992_547_409_930_000_001n;

test('large decimal reaches pay and delivery without rounding', async () => {
  const { result, calls } = checkout({
    quote: { priceXLM: largePrice }, maxAmount: largePrice, commitment: undefined,
    payment: () => ({ receipt, amount: largePrice }),
  });
  const response = await result;
  assert.equal(response.decision, 'allow');
  assert.equal(response.amount, largePrice);
  assert.equal(calls.pay[0].atomic, largeAtomic);
  assert.equal(calls.pay[0].amount, largePrice);
});

test('one stroop above a large maxAmount is blocked before pay', async () => {
  const { result, calls } = checkout({
    quote: { priceXLM: largePrice }, maxAmount: '9007199254740993', commitment: undefined,
  });
  assert.match((await result).reason, /exceeds maxAmount/);
  assert.equal(calls.pay.length, 0);
});

test('one stroop above a large commitment is blocked before pay', async () => {
  const { result, calls } = checkout({
    quote: { priceXLM: largePrice }, maxAmount: largePrice,
    commitment: { ...commitment, amountBoundStroops: String(largeAtomic - 1n) },
  });
  assert.match((await result).reason, /buyer-approved price/);
  assert.equal(calls.pay.length, 0);
});

test('large x402 atomic string retains every digit', async () => {
  const { result, calls } = checkout({
    requirement: { amount: String(largeAtomic) }, maxAmount: largePrice, commitment: undefined,
  });
  assert.equal((await result).decision, 'allow');
  assert.equal(calls.pay[0].atomic, largeAtomic);
});

test('large final quote detects a one-stroop change', () => {
  assert.equal(assertFinalQuote(largePrice, { expectedAtomic: largeAtomic }).atomic, largeAtomic);
  assert.throws(() => assertFinalQuote(largePrice, { expectedAtomic: largeAtomic - 1n }), /Quote changed/);
});

test('one numeric stroop is valid while sub-stroop and unsafe numeric quotes are rejected', () => {
  assert.equal(assertFinalQuote(1e-7).atomic, 1n);
  assert.equal(assertFinalQuote(0.0000009).atomic, 9n);
  for (const value of [1e-8, '1.00000000', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => assertFinalQuote(value), /invalid or missing price/);
  }
});
