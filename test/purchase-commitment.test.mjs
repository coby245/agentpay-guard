import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guardedFetch } from '../sdk/guarded-fetch.mjs';
import {
  computePurchaseCommitment, serializePurchaseCommitment,
  verifyPurchaseCommitment, premiumSignalCommitment, canonicalizeQuery,
  normalizePurchaseDescriptor,
} from '../sdk/purchase-commitment.mjs';

const base = premiumSignalCommitment({
  merchant: 'GCQ4WP3EC5KDXNWZRRBXV4PYBR6TPOSMLRIREZXWFTYTKKSCQCESAW6Q',
  asset: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
  amountBoundStroops: '30000000', // 3 XLM per-purchase bound
  expiryLedger: '7274430',
});

test('v1 backward compat: legacy descriptor (no version/query) hashes as registered on-chain', () => {
  const legacy = { ...base };
  delete legacy.version; delete legacy.query;
  assert.equal(normalizePurchaseDescriptor(legacy).version, 1);
  assert.equal(serializePurchaseCommitment(legacy), [
    'agentpay-guard/purchase-commitment',
    'version=1',
    'network=15:stellar:testnet',
    'asset=56:CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    'merchant=56:GCQ4WP3EC5KDXNWZRRBXV4PYBR6TPOSMLRIREZXWFTYTKKSCQCESAW6Q',
    'method=3:GET',
    'origin=21:http://127.0.0.1:4020',
    'path=18:/api/merchant/data',
    'sku=21:premium-market-signal',
    'bodyHash=0:',
    'amountBoundStroops=8:30000000',
    'expiryLedger=7:7274430',
    '',
  ].join('\n'));
  assert.equal(
    computePurchaseCommitment(legacy),
    '1c27098ceab4d61e4df71de12d3f60ff6610887012c19e138b857d0ce167fa34',
  );
  assert.equal(verifyPurchaseCommitment(legacy,
    '1c27098ceab4d61e4df71de12d3f60ff6610887012c19e138b857d0ce167fa34').version, 1);
  // v1 path carrying a query is rejected, never silently hashed.
  assert.throws(
    () => computePurchaseCommitment({ ...legacy, path: '/api/merchant/data?tier=pro' }),
    /v1 descriptor path must not contain a query/,
  );
});

test('v2 test vector: new mandates bind canonical query (empty here)', () => {
  assert.equal(base.version, 2);
  assert.equal(serializePurchaseCommitment(base), [
    'agentpay-guard/purchase-commitment',
    'version=2',
    'network=15:stellar:testnet',
    'asset=56:CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    'merchant=56:GCQ4WP3EC5KDXNWZRRBXV4PYBR6TPOSMLRIREZXWFTYTKKSCQCESAW6Q',
    'method=3:GET',
    'origin=21:http://127.0.0.1:4020',
    'path=18:/api/merchant/data',
    'query=0:',
    'sku=21:premium-market-signal',
    'bodyHash=0:',
    'amountBoundStroops=8:30000000',
    'expiryLedger=7:7274430',
    '',
  ].join('\n'));
  assert.equal(
    computePurchaseCommitment(base),
    '1b6ff01ea7398ee35b7f9b6173b7e3c4a44308d857d30f254e202df3dad392df',
  );
});

test('premium signal orders bind a Unicode path to the HTTP pathname', async () => {
  const path = '/free/cà phê';
  const query = 'q=sữa+đá&x=1&x=2';
  const url = new URL(`${base.origin}${path}?${query}`);
  const commitment = premiumSignalCommitment({ ...base, path, query });
  const requests = [];
  const opts = {
    commitment, maxAmount: 2, purpose: base.sku,
    pay: () => assert.fail('free request'),
    fetchImpl: (target) => { requests.push(target); return Response.json({ ok: true }); },
  };
  assert.equal((await guardedFetch(`${base.origin}${path}?${query}`, opts)).decision, 'allow');
  assert.equal(commitment.path, url.pathname);
  assert.equal(computePurchaseCommitment(commitment),
    computePurchaseCommitment({ ...base, path: url.pathname, query }));
  assert.equal((await guardedFetch(`${base.origin}/free/ca phe?${query}`, opts)).code, 'MandateMismatch');
  assert.deepEqual(requests, [url.href]);
});

test('premium signal paths keep the original ASCII and embedded query rules', () => {
  for (const path of ['/free/c%C3%A0%20ph%C3%AA', '/free/one two', 'api/data']) {
    assert.equal(computePurchaseCommitment(premiumSignalCommitment({ ...base, path })),
      computePurchaseCommitment({ ...base, path }));
  }
  const order = premiumSignalCommitment({ ...base, path: '/café?tier=pro', query: 'tier=basic' });
  assert.throws(() => computePurchaseCommitment(order), /disagree/);
});

test('v2 query canonicalization: reorder, encoding, duplicates, empty', () => {
  // Reorder of distinct keys: same canonical form, same hash.
  assert.equal(canonicalizeQuery('b=2&a=1'), 'a=1&b=2');
  assert.equal(canonicalizeQuery('?a=1&b=2'), 'a=1&b=2');
  assert.equal(
    computePurchaseCommitment({ ...base, query: 'tier=pro&region=eu' }),
    computePurchaseCommitment({ ...base, query: 'region=eu&tier=pro' }),
  );
  // Encoding: '+', '%20' and literal space are the same value; '%2B' is not.
  assert.equal(canonicalizeQuery('a=+b'), 'a=%20b');
  assert.equal(canonicalizeQuery('a=%20b'), 'a=%20b');
  assert.equal(canonicalizeQuery('a=%2Bb'), 'a=%2Bb');
  assert.equal(canonicalizeQuery('a=%7Euser'), 'a=~user');
  assert.notEqual(
    computePurchaseCommitment({ ...base, query: 'a=+b' }),
    computePurchaseCommitment({ ...base, query: 'a=%2Bb' }),
  );
  // Duplicate keys: stable order preserved, so swapping values differs.
  assert.equal(canonicalizeQuery('a=1&b=9&a=2'), 'a=1&a=2&b=9');
  assert.notEqual(
    computePurchaseCommitment({ ...base, query: 'a=1&a=2' }),
    computePurchaseCommitment({ ...base, query: 'a=2&a=1' }),
  );
  // Empty forms all canonicalize to '' and hash like the base descriptor.
  for (const q of ['', '?', null, undefined, new URLSearchParams()]) {
    assert.equal(canonicalizeQuery(q), '');
  }
  assert.equal(computePurchaseCommitment({ ...base, query: '?' }), computePurchaseCommitment(base));
  // Bare key, object and pair-array inputs.
  assert.equal(canonicalizeQuery('flag&x=1'), 'flag=&x=1');
  assert.equal(canonicalizeQuery({ b: '2', a: ['1', '2'] }), 'a=1&a=2&b=2');
  assert.equal(canonicalizeQuery([['b', '2'], ['a', '1']]), 'a=1&b=2');
  // Malformed encoding / fragment rejected.
  assert.throws(() => canonicalizeQuery('a=%zz'), /malformed percent-encoding/);
  assert.throws(() => canonicalizeQuery('a=1#frag'), /fragment/);
});

test('v2 tampered query -> different hash; path query lifted into field', () => {
  const mandated = { ...base, query: 'tier=basic' };
  const h = computePurchaseCommitment(mandated);
  for (const q of ['tier=pro', 'tier=basic&extra=1', '', 'tier=basic&tier=pro']) {
    assert.notEqual(computePurchaseCommitment({ ...base, query: q }), h, q);
    assert.equal(verifyPurchaseCommitment({ ...base, query: q }, h).ok, false);
  }
  // Query embedded in path hashes identically to the explicit field.
  assert.equal(
    computePurchaseCommitment({ ...base, path: '/api/merchant/data?tier=basic', query: undefined }),
    h,
  );
  assert.throws(
    () => computePurchaseCommitment({ ...base, path: '/api/merchant/data?tier=pro', query: 'tier=basic' }),
    /disagree/,
  );
});

test('adversarial: same purpose label, different purchase -> different hash', () => {
  const h = computePurchaseCommitment(base);
  const variants = [
    { ...base, path: '/api/merchant/premium-plus' },          // different endpoint
    { ...base, sku: 'premium-market-signal-pro' },            // different SKU
    { ...base, asset: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA' }, // USDC not XLM
    { ...base, merchant: 'GADTBPEMB7QF5VGTMFLLS46RSIDTIA3ROKMBXOLV2ZUAQULZBZHVQXUQ' },
    { ...base, origin: 'http://127.0.0.1:9999' },
    { ...base, method: 'POST' },
    { ...base, amountBoundStroops: '500000000' },             // bound widened 3 -> 50 XLM
    { ...base, expiryLedger: '9999999' },
    { ...base, network: 'stellar:pubnet' },
    { ...base, body: '{"tier":"premium"}' },                  // body added
  ];
  for (const v of variants) {
    assert.notEqual(computePurchaseCommitment(v), h, JSON.stringify(v));
    assert.equal(verifyPurchaseCommitment(v, h).ok, false);
  }
});

test('verify: exact descriptor passes, price above bound fails', () => {
  const h = computePurchaseCommitment(base);
  assert.equal(verifyPurchaseCommitment(base, h, { amountStroops: 15_000_000n }).ok, true);
  const over = verifyPurchaseCommitment(base, h, { amountStroops: 30_000_001n });
  assert.equal(over.ok, false);
  assert.match(over.reasons.join(), /exceeds committed bound/);
});

test('normalization: origin trailing slash / method case do not fork the hash', () => {
  const h = computePurchaseCommitment(base);
  assert.equal(computePurchaseCommitment({ ...base, origin: 'http://127.0.0.1:4020/', method: 'get' }), h);
});

test('missing fields are rejected, not silently hashed', () => {
  assert.throws(() => computePurchaseCommitment({ ...base, merchant: '' }), /missing field "merchant"/);
  assert.throws(() => computePurchaseCommitment({ ...base, sku: '', bodyHash: '' }), /sku or bodyHash/);
  assert.throws(() => computePurchaseCommitment({ ...base, amountBoundStroops: '0' }), /positive integer/);
});
test('an explicit invoice amount must be positive, integral and exact', () => {
  const hash = computePurchaseCommitment(base);
  for (const amountStroops of [0n, -1n, '0', '1.5', '0x20', '', null, undefined, true, [], Number.MAX_SAFE_INTEGER + 1]) {
    const result = verifyPurchaseCommitment(base, hash, { amountStroops });
    assert.equal(result.ok, false);
    assert.match(result.reasons[0], /positive integer/);
  }
  for (const amountStroops of [1, 1n, '30000000']) {
    assert.equal(verifyPurchaseCommitment(base, hash, { amountStroops }).ok, true);
  }
});
