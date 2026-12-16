import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guardedFetch } from '../sdk/guarded-fetch.mjs';

const res = (status, body, headers = {}) => ({
  status,
  headers: { get: (k) => headers[k.toLowerCase()] ?? null },
  clone() { return this; },
  async json() { if (body == null) throw new Error('no json'); return body; },
});

test('guardedFetch: free resource -> allow, pay never called', async () => {
  let payCalls = 0;
  const r = await guardedFetch('https://m.example/data', {
    maxAmount: 3, purpose: 'premium-market-signal',
    pay: async () => { payCalls++; },
    fetchImpl: async () => res(200, { signal: 'up' }),
  });
  assert.equal(r.decision, 'allow');
  assert.equal(r.amount, 0);
  assert.equal(payCalls, 0);
  assert.deepEqual(r.data, { signal: 'up' });
});

test('guardedFetch: over-budget 402 -> reject before payment', async () => {
  let payCalls = 0;
  const r = await guardedFetch('https://m.example/data', {
    maxAmount: 3, purpose: 'premium-market-signal',
    pay: async () => { payCalls++; return { receipt: 'x' }; },
    fetchImpl: async () => res(402, { priceXLM: 50 }),
  });
  assert.equal(r.decision, 'reject');
  assert.equal(r.amount, 50);
  assert.equal(payCalls, 0);
});

test('guardedFetch: within budget -> pay once, retry, allow with receipt', async () => {
  let calls = 0; const paid = [];
  const r = await guardedFetch('https://m.example/data', {
    maxAmount: 3, purpose: 'premium-market-signal',
    pay: async (q) => { paid.push(q); return { receipt: 'tx-abc', headers: { 'x-payment': 'proof' } }; },
    fetchImpl: async (url, opts) => {
      calls++;
      if (!opts?.headers?.['x-payment']) return res(402, { invoice: { priceXLM: 1.5 } });
      return res(200, { signal: 'paid-data' });
    },
  });
  assert.equal(r.decision, 'allow');
  assert.equal(r.amount, 1.5);
  assert.equal(r.receipt, 'tx-abc');
  assert.equal(paid.length, 1);
  assert.equal(paid[0].purpose, 'premium-market-signal');
  assert.equal(calls, 2);
});

test('guardedFetch: x402 payment-required header quote is parsed', async () => {
  const header = Buffer.from(JSON.stringify({
    accepts: [{ amount: '100000', asset: 'USDC' }], // 0.01 token (1e7 atomic)
  })).toString('base64');
  const r = await guardedFetch('https://m.example/x402', {
    maxAmount: 0.005, purpose: 'premium-market-signal',
    pay: async () => ({ receipt: 'should-not-happen' }),
    fetchImpl: async () => res(402, null, { 'payment-required': header }),
  });
  assert.equal(r.decision, 'reject');
  assert.equal(r.amount, 0.01);
});

test('guardedFetch: policy gate blocking pay -> reject with reason', async () => {
  const r = await guardedFetch('https://m.example/data', {
    maxAmount: 3, purpose: 'premium-market-signal',
    pay: async () => { throw new Error('amount exceeds per-tx cap'); },
    fetchImpl: async () => res(402, { priceXLM: 1.5 }),
  });
  assert.equal(r.decision, 'reject');
  assert.match(r.reason, /per-tx cap/);
});
