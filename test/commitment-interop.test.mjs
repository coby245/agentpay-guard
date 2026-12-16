import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  computePurchaseCommitment,
  verifyPurchaseCommitment,
} from '../sdk/purchase-commitment.mjs';

const mandate = {
  version: 2,
  network: 'stellar:testnet',
  asset: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
  merchant: 'GCQ4WP3EC5KDXNWZRRBXV4PYBR6TPOSMLRIREZXWFTYTKKSCQCESAW6Q',
  amountBoundStroops: '30000000',
  expiryLedger: '7274430',
};

test('the verifier accepts the published v2 premium signal vector', () => {
  const descriptor = {
    ...mandate,
    method: 'GET',
    origin: 'http://127.0.0.1:4020',
    path: '/api/merchant/data',
    query: '',
    sku: 'premium-market-signal',
    bodyHash: '',
  };
  // Published in docs/purchase-commitment.md.
  const purposeHash = '1b6ff01ea7398ee35b7f9b6173b7e3c4a44308d857d30f254e202df3dad392df';

  assert.deepEqual(verifyPurchaseCommitment(descriptor, purposeHash), {
    ok: true,
    commitmentHash: purposeHash,
    version: 2,
    reasons: [],
  });
});

test('equivalent query forms match a fixed v2 vector with a UTF-8 SKU', () => {
  const descriptor = {
    ...mandate,
    method: 'get',
    origin: 'https://MERCHANT.example/catalog',
    path: 'api/weather',
    sku: 'données-météo',
  };
  const rawQuery = '?format=json&city=H%C3%A0+N%E1%BB%99i&%63ity=A%2bB';
  const pairs = [['city', 'Hà Nội'], ['format', 'json'], ['city', 'A+B']];
  // Python hashlib, from the spec's LF-delimited UTF-8 serialization.
  // The query is city=H%C3%A0%20N%E1%BB%99i&city=A%2BB&format=json.
  const purposeHash = '39198cfe0e14a5590825331eabdecc24891e88ba4eefd56854555ed1c6141230';
  const variants = {
    'raw query': { ...descriptor, query: rawQuery },
    URLSearchParams: { ...descriptor, query: new URLSearchParams(rawQuery) },
    'pair array': { ...descriptor, query: pairs },
    'object with repeated values': {
      ...descriptor,
      query: { format: 'json', city: ['Hà Nội', 'A+B'] },
    },
    'query embedded in the path': { ...descriptor, path: `api/weather${rawQuery}` },
    'equivalent explicit and embedded queries': {
      ...descriptor,
      path: `api/weather${rawQuery}`,
      query: pairs,
    },
  };

  for (const [inputForm, purchase] of Object.entries(variants)) {
    assert.equal(computePurchaseCommitment(purchase), purposeHash, inputForm);
  }
});

test('a body-only POST matches the v2 vector and accepts the exact price ceiling', () => {
  const descriptor = {
    ...mandate,
    method: 'POST',
    origin: 'https://merchant.example',
    path: '/api/reports',
    query: '',
    sku: '',
  };
  const body = '{"report":"météo","days":2}';
  // Both digests were computed independently with Python hashlib.
  const bodyHash = 'a32c6eba48c33399aa542afafe55d70b7b3b476c0255c5aca0b41e160797d93b';
  const purposeHash = 'f32b5f4b233f5001bd3f5609be0c3a0404c9de1cd397ebfd4f1ff734b9218f11';

  assert.equal(computePurchaseCommitment({ ...descriptor, body }), purposeHash);
  assert.deepEqual(
    verifyPurchaseCommitment({ ...descriptor, bodyHash }, purposeHash, {
      amountStroops: 30_000_000n,
    }),
    { ok: true, commitmentHash: purposeHash, version: 2, reasons: [] },
  );
});
