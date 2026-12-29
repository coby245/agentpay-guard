import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyShopPilot } from '../scripts/verify-shop-pilot.mjs';

const evidence = JSON.parse(readFileSync(new URL('../docs/evidence-shop-pilot.json', import.meta.url), 'utf8'));

// Public Horizon parameters and signatures, including the sponsored payments.
const fixtures = [
  {
    vault: 'AAAAEgAAAAHz35rO9LR/U7Uw9MmdVeKYrStbwdLlIlRI5hLEegj1Aw==',
    registration: '4XzdnwMJiRgOiSXe3Ts8l+j2ea8DwlmRikxsmzMJi8q8ddOp6uj2N0FjV9IZELPcLmzpwxsTcu1aUpZqh+E0Cg==',
    innerHash: 'c6674fe77fed5eb58e52e02fc285fb63b2cbb181bdfe1e27697c6957b8833e4e',
    payment: 'qN5uKpviGH6b0TvCvs7pTWRCFNjLWpdkgZ9nFK3cxGutfNGgAPqFRp+PQ8Vo/G/J8TjqhYmvfiiqSXVGNY89DA==',
  },
  {
    vault: 'AAAAEgAAAAHL5/M90tgSySJmqUGEk4OVvG5oqKgh4+Lg9jHKJw9U0g==',
    registration: 'clXYhJ2jKp92jKxH+LUY//UnEqFlqJMyB49ffSbFBYmS+W6nC6EZVH3P5zInvHTuUodDhSV1UaRJoRI/UqkoAQ==',
    innerHash: '5f62d1343c7cebb73c815d5e57ffc967082e4a8db59428b176e6ab2e32133917',
    payment: 'qd3emmsTtcwfJ4bbGsvR5FHZcQjMMJ39KhJXJ+gnEQkbfYuTIVhT7zYv29pSw6H1vhHbY2Sjv47hnLf243gyAg==',
  },
  {
    vault: 'AAAAEgAAAAGa4Js0Iuru/QyoOf1eCzc1VR6/bfAB9hyBUuIjDl5SBQ==',
    registration: 'U+aUg79536JG/aG2KrqML59olk2jCZ2OMSblfu6JJ8aVQ0v/sbYrv6hCiJSRqlOY9p3WCQQUPa0aXIKdPDEUDA==',
    innerHash: '77ef44f77954cbc8a2bfd03cd62f85f6a61f0e3ac3a736bb006a8386ab45ccbe',
    payment: 'UHzz76Q6zlYQvVe+rLehsuy+TbbVHertAMC9BsjvmCYMl0on4y42Y+w1cATG7U37fwKw87s23EaUDQ3dXzbzCg==',
  },
  {
    vault: 'AAAAEgAAAAFDYsHRetTJcYwAyFrgs88A8PjHC6OgO7vKXdtOWjg29A==',
    shop: 'AAAAEgAAAAAAAAAA3ZZVRn7NYUYyZy0NwtRv2eLMpjiDDtlgHaeC67ZSDZA=',
    registration: 'Q28JPrn1paiqkcow7sdd+QZaakIT/ZJNzHr+LGsflH60qUvhaBkAQ+et0mjJWxHxRuh9C2dRBXwPTSWHop7zBw==',
    innerHash: '5a08660fce56a44d60d2ff7957b7e6d3001c26213a122466159e6dbb6e6b0501',
    payment: 'OaSkhZy9mi9Jee7PWksR/V/RUoyLPZqMfIf4WcfLWb+wyzSqrZchEv+glhBVh/25P82rF2Vld0KUdkmuEV1aAA==',
  },
];
const refundSignature = 'J8DbyK0vRO9Faho1nVVt9xg/+fcaFZI7ZZwMZrscyFv/QAnGQCgDr6ERJouxbxQI4+ETT+Sx66KKJ3Ov0MWgDg==';
const base64 = hex => Buffer.from(hex, 'hex').toString('base64');

function fakeHorizon(change = () => {}) {
  const pages = new Map();
  evidence.orders.forEach((order, i) => {
    const { vault, registration, innerHash, payment } = fixtures[i];
    const seller = order.shop ?? evidence.shop;
    const shop = fixtures[i].shop ?? 'AAAAEgAAAAAAAAAAs80afO7oKBBeN66w3wjG6tE+dO+d3uFaioZfbAnUtqc=';
    const amount = 'AAAACgAAAAAAAAAAAAAAAADk4cA=';
    // Keep just the two ledger keys from each envelope.
    const address = Buffer.from(vault, 'base64').subarray(4).toString('hex');
    const invoice = '0000000d00000020' + order.invoiceId;
    const envelope = base64('00000007' + evidence.wasmHash + '00000006' + address
      + '0000001000000001000000020000000f00000007496e766f69636500' + invoice + '00000001');
    const params = {
      register: [vault, 'AAAADwAAABByZWdpc3Rlcl9pbnZvaWNl', shop, amount, base64('0000000d00000020' + order.purposeHash)],
      payment: ['AAAAEgAAAAHXkotywnA8z+r365/0701QSlWouXn8m0UOoshCtNHOYQ==', 'AAAADwAAAAh0cmFuc2Zlcg==', vault, shop, amount],
      refund: [vault, 'AAAADwAAAA5yZWZ1bmRfaW52b2ljZQAA', base64(invoice)],
    };
    for (const step of Object.keys(params)) {
      if (!order[step]) continue;
      const { hash, ledger, time } = order[step];
      const paying = step === 'payment';
      const source = paying ? evidence.paymentSource : seller;
      const [from, to] = paying ? [order.vault, seller] : [seller, order.vault];
      const op = {
        type: 'invoke_host_function', source_account: source, transaction_hash: hash, transaction_successful: true,
        transaction: {
          hash, ledger, created_at: time, successful: true, source_account: source, operation_count: 1, envelope_xdr: envelope,
          signatures: [step === 'refund' ? refundSignature : registration],
          inner_transaction: paying ? { hash: innerHash, signatures: [payment] } : undefined,
        },
        parameters: params[step].map(value => ({ value })),
        asset_balance_changes: step === 'register' ? null : [{ type: 'transfer', asset_type: 'native', from, to, amount: '1.5000000' }],
      };
      change(op, step, i);
      pages.set(`https://horizon-testnet.stellar.org/transactions/${hash}/operations?join=transactions`, op);
    }
  });
  return async (url, options) => {
    assert.equal(options.method, 'GET');
    assert(pages.has(url));
    return Response.json({ _embedded: { records: [pages.get(url)] } });
  };
}

test('checks all nine Testnet transactions without network access', async () => {
  const get = fakeHorizon();
  const urls = new Set();
  const result = await verifyShopPilot(evidence, (url, options) => {
    urls.add(url);
    return get(url, options);
  });
  assert.deepEqual(result, { failed: [], unavailable: [] });
  assert.equal(urls.size, 9);
});

for (const [problem, target, change] of [
  ['failed registration', 'register', op => { op.transaction.successful = false; }],
  ['wrong transaction', 'register', op => { op.transaction_hash = evidence.orders[0].register.hash; }],
  ['wrong method', 'register', op => { op.parameters[1].value = ''; }],
  ['wrong source', 'register', op => { op.transaction.source_account = evidence.paymentSource; }],
  ['missing signature', 'register', op => { op.transaction.signatures = []; }],
  ['wrong invoice amount', 'register', op => { op.parameters[3].value = ''; }],
  ['wrong purpose', 'register', op => { op.parameters[4].value = ''; }],
  ['missing WASM key', 'payment', op => { op.transaction.envelope_xdr = ''; }],
  ['wrong payment source', 'payment', op => { op.source_account = evidence.shop; }],
  ['a payment to the other seller', 'payment', op => { op.asset_balance_changes[0].to = evidence.orders[3].shop; }],
  ['wrong asset', 'payment', op => { op.asset_balance_changes[0].asset_type = 'credit_alphanum4'; }],
  ['wrong amount', 'payment', op => { op.asset_balance_changes[0].amount = '1.5000001'; }],
  ['wrong recipient', 'payment', op => { op.asset_balance_changes[0].to = evidence.paymentSource; }],
  ['partial refund', 'refund', op => { op.asset_balance_changes[0].amount = '1.0000000'; }],
  ['wrong refund vault', 'refund', op => { op.asset_balance_changes[0].to = evidence.orders[0].vault; }],
  ['wrong refund invoice', 'refund', op => { op.parameters[2].value = ''; }],
]) {
  test(`rejects ${problem}`, async () => {
    const get = fakeHorizon((op, step, i) => { if (step === target && i === 2) change(op); });
    const { failed, unavailable } = await verifyShopPilot(evidence, get);
    assert.equal(unavailable.length, 0);
    assert.equal(failed.length, 1);
    assert(failed[0].includes(evidence.orders[2][target].hash));
  });
}

test('distinguishes unavailable Horizon from missing transactions', async () => {
  for (const get of [async () => { throw new Error('offline'); }, async () => new Response(null, { status: 503 })]) {
    const result = await verifyShopPilot(evidence, get);
    assert.equal(result.unavailable.length, 9);
    assert.equal(result.failed.length, 0);
  }
  const missing = await verifyShopPilot(evidence, async () => new Response(null, { status: 404 }));
  assert.equal(missing.failed.length, 9);
  assert.equal(missing.unavailable.length, 0);
});
