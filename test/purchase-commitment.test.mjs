import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computePurchaseCommitment, serializePurchaseCommitment,
  verifyPurchaseCommitment, premiumSignalCommitment,
} from '../sdk/purchase-commitment.mjs';

const base = premiumSignalCommitment({
  merchant: 'GCQ4WP3EC5KDXNWZRRBXV4PYBR6TPOSMLRIREZXWFTYTKKSCQCESAW6Q',
  asset: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
  amountBoundStroops: '30000000', // 3 XLM per-purchase bound
  expiryLedger: '7274430',
});

test('test vector: canonical serialization + hash are stable', () => {
  assert.equal(serializePurchaseCommitment(base), [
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
    computePurchaseCommitment(base),
    '1c27098ceab4d61e4df71de12d3f60ff6610887012c19e138b857d0ce167fa34',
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
