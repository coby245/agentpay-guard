import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guardedFetch, toProblemDetails } from '../sdk/guarded-fetch.mjs';
import { computePurchaseCommitment, premiumSignalCommitment } from '../sdk/purchase-commitment.mjs';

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

test('audit includes the approved commitment on allowed and rejected requests', async () => {
  const commitment = premiumSignalCommitment({
    merchant: 'shop', asset: 'XLM', amountBoundStroops: '20000000', expiryLedger: 100,
  });
  for (const [priceXLM, decision] of [[1, 'allow'], [3, 'reject']]) {
    const events = [];
    const result = await guardedFetch(commitment.origin + commitment.path, {
      maxAmount: 2, purpose: 'signal', commitment,
      fetchImpl: (_, init) => init.headers ? Response.json({}) : Response.json({ priceXLM }, { status: 402 }),
      pay: () => ({ receipt: 'tx' }),
      audit: event => events.push(event),
    });
    assert.equal(result.decision, decision);
    assert.equal(events.length, 1);
    assert.equal(events[0].decision, decision);
    assert.equal(events[0].commitmentHash, computePurchaseCommitment(commitment));
  }
});

for (const [label, audit] of [
  ['synchronous', () => { throw new Error('private detail'); }],
  ['asynchronous', async () => { throw new Error('private detail'); }],
]) {
  test(`${label} audit failures warn once without disclosing details or changing the decision`, async t => {
    const warn = t.mock.method(console, 'warn', () => {});
    const result = await guardedFetch('https://m.example/private', {
      maxAmount: 2, purpose: 'private purpose', audit,
      fetchImpl: () => Response.json({ ok: true }),
      pay: () => assert.fail('free request'),
    });
    assert.equal(result.decision, 'allow');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(warn.mock.callCount(), 1);
    const message = warn.mock.calls[0].arguments.join(' ');
    assert.match(message, /audit/i);
    assert.doesNotMatch(message, /private|[\r\n]/);
  });
}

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
test('invalid prices and quotes above the committed limit stop before pay', async () => {
  const commitment = premiumSignalCommitment({
    origin: 'https://m.example', path: '/data',
    merchant: 'test', asset: 'XLM', amountBoundStroops: '30000000', expiryLedger: 100,
  });
  let payments = 0;
  for (const priceXLM of [0, -1, true, '0.00000001', 3.0000001, 4]) {
    const result = await guardedFetch('https://m.example/data', {
      maxAmount: 5, purpose: 'signal', commitment,
      fetchImpl: async () => res(402, { priceXLM }),
      pay: async () => { payments++; },
    });
    assert.equal(result.decision, 'reject');
  }
  assert.equal(payments, 0);
});

test('a new price or failed delivery preserves the receipt without paying twice', async () => {
  for (const next of [2.5, 4, null]) {
    let payments = 0;
    const result = await guardedFetch('https://m.example/data', {
      maxAmount: 3, purpose: 'signal',
      fetchImpl: async () => {
        if (!payments) return res(402, { priceXLM: 1.5 });
        if (next === null) throw new Error('offline');
        return res(402, { priceXLM: next });
      },
      pay: async () => { payments++; return { receipt: 'tx-1' }; },
    });
    assert.equal(payments, 1);
    assert.equal(result.receipt, 'tx-1');
    assert.equal(result.decision, 'reject');
    assert.match(result.reason, next === null ? /Delivery/ : /Price changed/);
  }
});

test('missing or blank receipt from pay callback rejects without retrying delivery', async () => {
  for (const badPaid of [null, undefined, {}, { receipt: '' }, { receipt: '   ' }]) {
    let fetchCalls = 0;
    let payCalls = 0;
    const r = await guardedFetch('https://m.example/data', {
      maxAmount: 3,
      purpose: 'signal',
      fetchImpl: async () => { fetchCalls++; return res(402, { priceXLM: 1.5 }); },
      pay: async () => { payCalls++; return badPaid; },
    });
    assert.equal(payCalls, 1);
    assert.equal(fetchCalls, 1); // never retried without a receipt
    assert.equal(r.decision, 'reject');
    assert.equal(r.receipt, null);
    assert.match(r.reason, /no receipt/);
  }
});

test('initial fetch timeout and hung response body stop cleanly before pay', async () => {
  const never = () => new Promise(() => {});
  let payCalls = 0;

  // 1) Initial fetch hangs
  const r1 = await guardedFetch('https://m.example/data', {
    maxAmount: 3,
    purpose: 'signal',
    timeoutMs: 35,
    fetchImpl: () => never(),
    pay: async () => { payCalls++; return { receipt: 'x' }; },
  });
  assert.equal(r1.decision, 'reject');
  assert.equal(r1.receipt, null);
  assert.match(r1.reason, /timed out/i);

  // 2) 402 quote body hangs
  const hung402 = {
    status: 402,
    headers: { get: () => null },
    clone() { return this; },
    json: () => never(),
  };
  const r2 = await guardedFetch('https://m.example/data', {
    maxAmount: 3,
    purpose: 'signal',
    timeoutMs: 35,
    fetchImpl: async () => hung402,
    pay: async () => { payCalls++; return { receipt: 'x' }; },
  });
  assert.equal(r2.decision, 'reject');
  assert.equal(r2.receipt, null);
  assert.match(r2.reason, /Timed out reading 402 quote body/);

  // 3) Free 200 body hangs
  const hung200 = { ...hung402, status: 200 };
  const r3 = await guardedFetch('https://m.example/data', {
    maxAmount: 3,
    purpose: 'signal',
    timeoutMs: 35,
    fetchImpl: async () => hung200,
    pay: async () => { payCalls++; return { receipt: 'x' }; },
  });
  assert.equal(r3.decision, 'reject');
  assert.equal(r3.receipt, null);
  assert.match(r3.reason, /Timed out reading response body/);
  assert.equal(payCalls, 0);
});

test('hung delivery body after payment times out and preserves receipt without double paying', async () => {
  let payCalls = 0;
  const r = await guardedFetch('https://m.example/data', {
    maxAmount: 3,
    purpose: 'signal',
    timeoutMs: 40,
    fetchImpl: async () => {
      if (!payCalls) return res(402, { priceXLM: 1.5 });
      return {
        status: 200,
        headers: { get: () => null },
        clone() { return this; },
        json: () => new Promise(() => {}),
      };
    },
    pay: async () => { payCalls++; return { receipt: 'tx-hung-body' }; },
  });
  assert.equal(payCalls, 1);
  assert.equal(r.decision, 'reject');
  assert.equal(r.receipt, 'tx-hung-body');
  assert.match(r.reason, /Timed out reading delivery response/);
});

test('last-second quote change before signing is blocked via refreshQuote and verifyFinalQuote', async () => {
  const commitment = premiumSignalCommitment({
    origin: 'https://m.example', path: '/data',
    merchant: 'G' + 'A'.repeat(55),
    asset: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    amountBoundStroops: '30000000',
    expiryLedger: 7000000,
  });

  // 1) refreshQuote detects price changed from 1.5 -> 2.0 before pay is called
  let payCalls = 0;
  const r1 = await guardedFetch('https://m.example/data', {
    maxAmount: 3,
    purpose: 'signal',
    commitment,
    refreshQuote: async () => ({ priceXLM: 2.0 }),
    fetchImpl: async () => res(402, { priceXLM: 1.5 }),
    pay: async () => { payCalls++; return { receipt: 'should-not-run' }; },
  });
  assert.equal(payCalls, 0);
  assert.equal(r1.decision, 'reject');
  assert.match(r1.reason, /Quote changed from 1\.5 to 2/);

  // 2) verifyFinalQuote inside pay callback blocks changed price, expired quote, or tampered commitment
  for (const liveInvoice of [
    { priceXLM: 1.75 },
    { priceXLM: 1.5, expiresAt: new Date(0).toISOString() },
    { priceXLM: 1.5, commitment: { ...commitment, sku: 'wrong-sku' } },
  ]) {
    const r2 = await guardedFetch('https://m.example/data', {
      maxAmount: 3,
      purpose: 'signal',
      commitment,
      fetchImpl: async () => res(402, { priceXLM: 1.5 }),
      pay: async ({ verifyFinalQuote }) => {
        verifyFinalQuote(liveInvoice);
        return { receipt: 'should-not-sign' };
      },
    });
    assert.equal(r2.decision, 'reject');
    assert.equal(r2.receipt, null);
  }

  // 3) Malformed expiry string in final quote is rejected
  const r3 = await guardedFetch('https://m.example/data', {
    maxAmount: 3,
    purpose: 'signal',
    commitment,
    fetchImpl: async () => res(402, { priceXLM: 1.5 }),
    pay: async ({ verifyFinalQuote }) => {
      verifyFinalQuote({ priceXLM: 1.5, expiresAt: 'invalid-date' });
      return { receipt: 'should-not-sign' };
    },
  });
  assert.equal(r3.decision, 'reject');
  assert.match(r3.reason, /malformed expiry/i);
});

test('truncated delivery JSON, array receipts, and hung pay callbacks reject safely', async () => {
  // 1) Truncated JSON on HTTP 200 delivery after payment preserves receipt and rejects
  const broken200 = new Response('{"signal":', { status: 200, headers: { 'content-type': 'application/json' } });
  const r1 = await guardedFetch('https://m.example/data', {
    maxAmount: 3,
    purpose: 'signal',
    fetchImpl: async (_, opts) => (opts?.headers ? broken200 : Response.json({ priceXLM: 1.5 }, { status: 402 })),
    pay: async () => ({ receipt: 'tx-broken-json' }),
  });
  assert.equal(r1.decision, 'reject');
  assert.equal(r1.receipt, 'tx-broken-json');
  assert.match(r1.reason, /Malformed or unreadable delivery JSON/);

  // 2) Array receipt like [null] is rejected without retrying delivery
  let fetches = 0;
  const r2 = await guardedFetch('https://m.example/data', {
    maxAmount: 3,
    purpose: 'signal',
    fetchImpl: async () => { fetches++; return Response.json({ priceXLM: 1.5 }, { status: 402 }); },
    pay: async () => ({ receipt: [null] }),
  });
  assert.equal(r2.decision, 'reject');
  assert.equal(fetches, 1);

  // 3) Hung pay callback times out with paymentUncertain flag
  const r3 = await guardedFetch('https://m.example/data', {
    maxAmount: 3,
    purpose: 'signal',
    timeoutMs: 35,
    fetchImpl: async () => Response.json({ priceXLM: 1.5 }, { status: 402 }),
    pay: () => new Promise(() => {}),
  });
  assert.equal(r3.decision, 'reject');
  assert.equal(r3.paymentUncertain, true);
});

test('an approved order cannot pay for another URL, unless the caller turns the check off', async () => {
  const commitment = premiumSignalCommitment({
    origin: 'https://m.example', path: '/data',
    merchant: 'approved-merchant', asset: 'XLM', amountBoundStroops: '30000000', expiryLedger: 100,
  });
  for (const [url, options, paid] of [
    ['https://m.example/data', {}, 1],
    ['https://m.example/data-pro', {}, 0],
    ['https://m.example/data?tier=pro', {}, 0],
    ['https://other.example/data', {}, 0],
    ['https://m.example/data-pro', { enforceCommitmentUrl: false }, 1],
  ]) {
    let payments = 0;
    let requests = 0;
    const r = await guardedFetch(url, {
      maxAmount: 3, purpose: 'signal', commitment, ...options,
      fetchImpl: async () => { requests++; return payments ? res(200, { ok: true }) : res(402, { priceXLM: 1.5 }); },
      pay: async () => { payments++; return { receipt: 'tx' }; },
    });
    assert.equal(payments, paid, url);
    if (!paid) {
      assert.equal(requests, 0);
      assert.equal(r.code, 'MandateMismatch');
    }
  }
});

async function checkout(pay, expectedGets = 1) {
  let gets = 0;
  const result = await guardedFetch('https://m.example/data', {
    maxAmount: 3, purpose: 'signal', pay,
    fetchImpl: async () => ++gets === 1 ? res(402, { priceXLM: 1.5 }) : res(503, {}),
  });
  assert.equal(gets, expectedGets);
  return result;
}

test('confirmed payment survives a failed delivery reported by the callback', async () => {
  const receipt = { invoiceId: 'order-A', paymentState: 'confirmed' };
  const result = await checkout(() => ({ receipt, status: 'failed', success: false }), 2);
  assert.equal(result.code, 'DeliveryVerificationFailed');
  assert.deepEqual(result.receipt, receipt);
  assert.equal(toProblemDetails(result).signedStroops, 'settled_see_receipt');
  const settle = { success: true, transaction: 'ab'.repeat(32) };
  const split = await checkout(() => ({ receipt: { invoiceId: 'order-A' }, settle, status: 'pending' }), 2);
  assert.equal(split.receipt.txHash, settle.transaction);
  assert.equal(toProblemDetails(split).signedStroops, 'settled_see_receipt');
  const delivery = await checkout(() => ({ receipt: { txHash: settle.transaction }, delivery: 'failed' }), 2);
  assert.equal(delivery.code, 'DeliveryVerificationFailed');
});

function assertUncertain(result) {
  const problem = toProblemDetails(result);
  for (const value of [result, problem]) {
    assert.equal(value.code, 'PaymentOutcomeUncertain');
    assert.equal(value.status, 504);
    assert.equal(value.paymentUncertain, true);
    assert.equal(value.enforcementLayer, 'settlement_confirmation');
    assert.equal(value.signedStroops, 'unknown_reconcile_before_retry');
  }
}

test('invalid delivery headers preserve checkout evidence without another GET', async () => {
  const invoiceId = 'order-A';
  const receipt = { invoiceId, txHash: 'cd'.repeat(32) };
  for (const headers of [{ 'X-Product': 'dự báo' }, { 'bad header': 'private' }]) {
    for (const paid of [{ receipt }, { receipt, paymentState: 'confirmed' }, { receipt, amount: 2 }]) {
      const result = await checkout(() => ({ ...paid, headers }));
      assert.equal(result.code, 'DeliveryVerificationFailed');
      assert.deepEqual(result.receipt, receipt);
      assert.equal(toProblemDetails(result).signedStroops, 'settled_see_receipt');
      assert.doesNotMatch(result.reason, /private|ByteString/);
    }
    const unknown = await checkout(() => ({ receipt: { invoiceId }, headers }));
    assertUncertain(unknown);
    assert.equal(unknown.invoiceId, invoiceId);
  }
});

test('an invoice ID alone cannot confirm a checkout', async () => {
  const invoiceId = 'order-A';
  for (const paid of [{ invoiceId }, { receipt: { invoiceId } }, { settle: { invoiceId } }]) {
    const result = await checkout(() => paid);
    assertUncertain(result);
    assert.equal(result.invoiceId, invoiceId);
    assert.equal(result.receipt.invoiceId, invoiceId);
  }
});

test('malformed checkout metadata and a broken new quote cannot erase payment evidence', async () => {
  const receipt = { invoiceId: 'order-A', txHash: 'cd'.repeat(32) };
  const malformed = { toString: 'bad' };
  const result = await checkout(() => ({ receipt, httpStatus: malformed }));
  assert.deepEqual(result.receipt, receipt);
  assert.notEqual(toProblemDetails(result).signedStroops, '0');
  const unknown = await checkout(() => ({ invoiceId: receipt.invoiceId, httpStatus: 409, signedStroops: malformed }));
  assertUncertain(unknown);
  assert.equal(unknown.invoiceId, receipt.invoiceId);
  for (const reply of [res(402, { x402Version: malformed }), { status: 200, headers: { get: 'bad' } }]) {
    const retry = await guardedFetch('https://m.example/data', {
      maxAmount: 3, purpose: 'signal', pay: () => ({ receipt }),
      fetchImpl: (_, init) => init.headers ? reply : res(402, { priceXLM: 1 }),
    });
    assert.equal(retry.code, 'DeliveryVerificationFailed');
    assert.deepEqual(retry.receipt, receipt);
  }
});

test('a purchased order status is data when checkout has already paid and the GET is unsigned', async () => {
  const data = { status: 'pending', order: 'SO-1' };
  const result = await guardedFetch('https://m.example/data', {
    maxAmount: 3, purpose: 'order status', pay: () => ({ receipt: 'tx' }),
    fetchImpl: (_, init) => init.headers ? res(200, data) : res(402, { priceXLM: 1 }),
  });
  assert.equal(result.decision, 'allow');
  assert.deepEqual(result.data, data);
});

test('unverified, incomplete or malformed receipts require reconciliation', async () => {
  const txHash = 'cd'.repeat(32);
  for (const receipt of [
    { txHash, paymentState: 'verification_failed' }, { invoiceId: 'order-A', delivery: 'checkout_in_progress' },
    { txHash, success: 0 }, { txHash, success: 'false' }, { amount: 1.5 },
    { transaction: txHash, network: 'stellar:testnet' }, { success: true, transaction: '', network: 'stellar:testnet' },
  ]) {
    const result = await checkout(() => ({ receipt }));
    assertUncertain(result);
    if (receipt.txHash || receipt.transaction) assert.deepEqual(result.receipt, receipt);
  }
});

test('explicit unsigned refusals stay unpaid even with an invoice ID', async () => {
  const receipt = { invoiceId: 'order-A' };
  for (const reply of [
    { receipt, success: false, signedStroops: '0' }, { receipt, success: false, paymentUncertain: false },
    { receipt: { ...receipt, paymentState: 'expired_unsubmitted' } },
  ]) {
    const result = await checkout(() => reply);
    assert.equal(result.code, 'PaymentRejected');
    assert.equal(toProblemDetails(result).signedStroops, '0');
  }
});

test('lost fetch responses, broken JSON and CLI uncertainty agree with Problem Details', async () => {
  for (const pay of [
    () => { throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_SOCKET' } }); },
    () => new Response('{"receipt":').json(),
  ]) assertUncertain(await checkout(pay));
  const txHash = 'cd'.repeat(32);
  const error = Object.assign(new Error('lost reply'), { code: 'PaymentOutcomeUncertain', details: { txHash } });
  const cli = await checkout(() => { throw error; });
  assert.equal(cli.receipt.txHash, txHash);
  assertUncertain(cli);
  const problem = toProblemDetails({ decision: 'reject', code: error.code, status: 402 });
  assert.equal(problem.paymentUncertain, true);
  assert.equal(problem.signedStroops, 'unknown_reconcile_before_retry');
  const refused = await checkout(() => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }); });
  assert.equal(refused.code, 'PaymentRejected');
  const result = await checkout(() => { throw new Error('simulation failed: Error(Contract, #6)'); });
  assert.equal(result.code, 'PerTxCapExceeded');
  assert.equal(toProblemDetails(result).signedStroops, '0');
});
