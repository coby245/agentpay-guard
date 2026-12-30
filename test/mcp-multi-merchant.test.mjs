import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { StrKey } from '@stellar/stellar-sdk';
import { TOOLS, createCallTool } from '../mcp/server.mjs';
import { computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';
import { buildServiceCommitment, getCatalogService, listCatalogServices } from '../src/catalog.mjs';

const ASSET = StrKey.encodeContract(Buffer.alloc(32, 42));
const CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 43));
const SOURCE = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 44));
const EXPIRY = 7_275_845;
const services = listCatalogServices();
const fixtures = services.map((service, index) => {
  const merchant = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, index + 1));
  const origin = `https://merchant-${index + 1}.example.test`;
  const commitment = buildServiceCommitment({
    sku: service.sku, merchant, asset: ASSET, expiryLedger: EXPIRY,
    query: { region: 'EU', tier: 'standard' }, origin,
  });
  const mandateId = String(index + 1).repeat(64);
  const mandate = {
    merchant, purposeHashHex: computePurchaseCommitment(commitment),
    expiryLedger: EXPIRY, latestLedger: EXPIRY - 1, revoked: false,
  };
  return {
    service,
    mandate,
    args: {
      commitment, mandateId, purpose: service.sku, maxAmount: service.priceXLM,
      url: `${origin}${service.path}?tier=standard&region=EU`,
    },
  };
});

function setup(overrides = {}) {
  const mandateReads = [];
  const merchantRequests = [];
  const payments = [];
  const callTool = createCallTool({
    webhook: '',
    localCheckoutUrl: '',
    loadDeploymentImpl: () => ({ contractId: CONTRACT_ID, agent: SOURCE }),
    readMandateImpl: async (contractId, source, mandateId) => {
      mandateReads.push({ contractId, source, mandateId });
      return fixtures.find(({ args }) => args.mandateId === mandateId)?.mandate;
    },
    fetchImpl: async (url, init) => {
      merchantRequests.push(url);
      assert.equal(init.redirect, 'error');
      const fixture = fixtures.find(({ args }) => args.url === url);
      assert.ok(fixture, `unexpected merchant URL: ${url}`);
      if (init.headers?.['x-paid'] === fixture.args.mandateId) {
        return Response.json({ sku: fixture.service.sku });
      }
      return Response.json({ priceXLM: fixture.service.priceXLM }, { status: 402 });
    },
    payAdapter: async (request) => {
      payments.push(request);
      request.verifyFinalQuote(request.quote);
      return { receipt: 'mock-confirmed', headers: { 'x-paid': request.mandateId } };
    },
    ...overrides,
  });
  return { callTool, mandateReads, merchantRequests, payments };
}

test('verify_receipt matches a completed refund by either hash and checks the invoice', async () => {
  const invoiceId = 'local-order';
  const txHash = 'ab'.repeat(32);
  const refundHash = 'cd'.repeat(32);
  const body = { invoiceId, txHash, refund: { status: 'refunded', txHash: refundHash.toUpperCase() } };
  const { callTool } = setup({ fetchImpl: async () => Response.json(body) });
  const lookup = (ids) => callTool('verify_receipt', { localReceiptUrl: 'http://localhost/receipt', ...ids });

  for (const ids of [{ txHash }, { txHash: refundHash }, { invoiceId, txHash: refundHash }]) {
    const result = await lookup(ids);
    assert.equal(result.alreadySettled, true);
    assert.equal(result.safeToRetryWithoutPaying, true);
    assert.deepEqual(result.localReceipt, { status: 200, body });
    assert.deepEqual(result.reasons, []);
  }
  for (const ids of [{ invoiceId: 'other', txHash: refundHash }, { invoiceId, txHash: 'ef'.repeat(32) }]) {
    const result = await lookup(ids);
    assert.equal(result.alreadySettled, false);
    assert.equal(result.safeToRetryWithoutPaying, false);
    assert.equal(result.localReceipt, null);
  }
  body.refund.status = 'pending';
  assert.equal((await lookup({ txHash: refundHash })).alreadySettled, false);
});

test('catalog_list is discoverable as a read-only tool and returns three sample services over stdio', () => {
  const catalogTool = TOOLS.find(({ name }) => name === 'catalog_list');
  assert.equal(catalogTool.annotations.readOnlyHint, true);
  const messages = [
    { method: 'initialize' },
    { method: 'tools/list' },
    { method: 'tools/call', params: { name: 'catalog_list', arguments: {} } },
  ];
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../mcp/server.mjs', import.meta.url))], {
    input: messages.map((message, id) => JSON.stringify({ jsonrpc: '2.0', id, ...message })).join('\n') + '\n',
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  const replies = new Map(result.stdout.trim().split('\n').map((line) => {
    const { id, result } = JSON.parse(line);
    return [id, result];
  }));
  assert.equal(replies.get(0).serverInfo.version, '6.6.0');
  assert.deepEqual(replies.get(1).tools.map(({ name }) => name),
    ['guarded_fetch', 'check_purchase', 'verify_receipt', 'mandate_status', 'catalog_list']);
  assert.equal(replies.get(2).isError, false);
  const catalog = JSON.parse(replies.get(2).content[0].text);
  assert.deepEqual(catalog.services.map(({ sku, path, priceXLM, amountBoundStroops }) =>
    [sku, path, priceXLM, amountBoundStroops]), [
    ['premium-market-signal', '/api/merchant/data', 1.5, '30000000'],
    ['soroban-contract-risk-score', '/api/risk/score', 2.0, '40000000'],
    ['maritime-eta-feed', '/api/logistics/eta', 1.0, '20000000'],
  ]);
  assert.equal(new Set(catalog.services.map(({ merchantName }) => merchantName)).size, 3);
  assert.match(catalog.mandateInstructions.join(' '), /daily sub-cap.*separate mandate/);
});

test('catalog commitments normalize v2 fields, reject unknown SKUs, and preserve catalog entries', () => {
  const [fixture] = fixtures;
  const { commitment } = fixture.args;
  assert.deepEqual(commitment, {
    version: 2, network: 'stellar:testnet', asset: ASSET, merchant: fixture.mandate.merchant,
    method: 'GET', origin: 'https://merchant-1.example.test', path: '/api/merchant/data',
    query: 'region=EU&tier=standard', sku: 'premium-market-signal', bodyHash: '',
    amountBoundStroops: '30000000', expiryLedger: String(EXPIRY),
  });
  assert.equal(getCatalogService(commitment.sku), fixture.service);
  assert.equal(getCatalogService('missing'), undefined);
  assert.throws(() => buildServiceCommitment({ sku: 'missing' }), /unknown catalog SKU/);
  assert.throws(() => buildServiceCommitment({ ...commitment, origin: fixture.args.url }), /catalog origin/);
  assert.throws(() => { fixture.service.path = '/changed'; }, TypeError);
  assert.equal(listCatalogServices().length, 3);
});

for (const { service, args, mandate } of fixtures) {
  test(`guarded_fetch verifies and pays for ${service.sku} through the injected adapter`, async () => {
    const { callTool, mandateReads, merchantRequests, payments } = setup({
      localCheckoutUrl: 'http://127.0.0.1:4021/checkout',
      webhook: 'https://webhook.example.test/pay',
    });
    const result = await callTool('guarded_fetch', args);
    assert.equal(result.decision, 'allow');
    assert.equal(result.amount, service.priceXLM);
    assert.equal(result.mandateId, args.mandateId);
    assert.deepEqual(result.data, { sku: service.sku });
    assert.deepEqual(mandateReads, [{ contractId: CONTRACT_ID, source: SOURCE, mandateId: args.mandateId }]);
    assert.deepEqual(merchantRequests, [args.url, args.url]);
    assert.equal(payments.length, 1);
    assert.equal(payments[0].contractId, CONTRACT_ID);
    assert.equal(payments[0].commitmentHash, mandate.purposeHashHex);
    assert.deepEqual(payments[0].commitment, args.commitment);
    assert.equal(payments[0].atomic, BigInt(service.priceXLM * 1e7));
    assert.equal(payments[0].signal.aborted, false);
  });
}

const market = fixtures[0].args;
const risk = fixtures[1].args;
const maritime = fixtures[2].args;
const attacks = [
  ['another merchant URL', { ...market, url: risk.url }, /url origin/],
  ['another merchant URL with its descriptor', { ...risk, mandateId: market.mandateId }, /commitment merchant/],
  ['maritime SKU swapped to risk SKU', { ...maritime, commitment: { ...maritime.commitment, sku: risk.commitment.sku } }, /purpose_hash/],
  ['unapproved query parameter', { ...maritime, url: `${maritime.url}&priority=express` }, /url query/],
  ['missing commitment', { ...market, commitment: undefined }, /commitment descriptor is required/],
  ['missing mandate id', { ...market, mandateId: undefined }, /mandateId .* is required/],
];

for (const [label, args, reason] of attacks) {
  test(`guarded_fetch rejects ${label} before merchant HTTP or adapter invocation`, async () => {
    const { callTool, merchantRequests, payments } = setup();
    const result = await callTool('guarded_fetch', args);
    assert.equal(result.decision, 'reject');
    assert.match(result.reason, reason);
    assert.equal(merchantRequests.length, 0);
    assert.equal(payments.length, 0);
  });
}

test('APG_LOCAL_CHECKOUT_URL POSTs the approved checkout to loopback before retrying delivery', async (t) => {
  const checkout = 'http://127.0.0.1:4021/checkout';
  const previousUrl = process.env.APG_LOCAL_CHECKOUT_URL;
  process.env.APG_LOCAL_CHECKOUT_URL = checkout;
  t.after(() => {
    if (previousUrl === undefined) delete process.env.APG_LOCAL_CHECKOUT_URL;
    else process.env.APG_LOCAL_CHECKOUT_URL = previousUrl;
  });
  const calls = [];
  const { callTool } = setup({
    localCheckoutUrl: undefined,
    payAdapter: undefined,
    webhook: 'https://webhook.example.test/pay',
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (url === checkout) {
        return Response.json({ receipt: 'local-payment', headers: { 'x-paid': 'local-payment' } });
      }
      if (init.headers?.['x-paid'] === 'local-payment') return Response.json({ signal: 'ready' });
      return Response.json({ priceXLM: 1.5 }, { status: 402 });
    },
  });
  const result = await callTool('guarded_fetch', market);
  assert.equal(result.decision, 'allow');
  assert.deepEqual(result.data, { signal: 'ready' });
  assert.deepEqual(calls.map(({ url }) => url), [market.url, checkout, market.url]);
  const { init } = calls[1];
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(init.body), {
    contractId: CONTRACT_ID, url: market.url, amount: 1.5, amountStroops: '15000000',
    purpose: market.purpose, mandateId: market.mandateId, commitment: market.commitment,
    commitmentHash: fixtures[0].mandate.purposeHashHex, quote: { priceXLM: 1.5 },
  });
});

test('guarded_fetch gives configuration guidance when no rail is configured for a paid quote', async () => {
  const { callTool } = setup({ payAdapter: undefined });
  const result = await callTool('guarded_fetch', market);
  assert.equal(result.decision, 'reject');
  assert.match(result.reason, /payAdapter.*APG_LOCAL_CHECKOUT_URL.*APG_PAY_WEBHOOK/);
});

test('guarded_fetch can return a free response without a configured payment rail', async () => {
  const { callTool } = setup({
    payAdapter: undefined,
    fetchImpl: async () => Response.json({ signal: 'free' }),
  });
  const result = await callTool('guarded_fetch', market);
  assert.equal(result.decision, 'allow');
  assert.equal(result.amount, 0);
  assert.deepEqual(result.data, { signal: 'free' });
});

test('guarded_fetch rejects an over-budget quote before invoking the adapter', async () => {
  const { callTool, payments } = setup();
  const result = await callTool('guarded_fetch', { ...market, maxAmount: 1 });
  assert.equal(result.decision, 'reject');
  assert.match(result.reason, /exceeds maxAmount/);
  assert.equal(payments.length, 0);
});

test('a changed final quote keeps the receipt and blocks delivery', async () => {
  const { callTool, merchantRequests } = setup({
    payAdapter: async () => ({
      receipt: 'mock-settlement',
      finalQuote: { priceXLM: 1 },
    }),
  });
  const result = await callTool('guarded_fetch', market);
  assert.equal(result.decision, 'reject');
  assert.match(result.reason, /changed/i);
  assert.equal(result.receipt, 'mock-settlement');
  assert.deepEqual(merchantRequests, [market.url]);
});

test('local checkout timeout aborts the request and cancels a stalled response stream', async () => {
  const checkout = 'http://127.0.0.1:4021/checkout';
  let checkoutSignal;
  let cancelled = false;
  const { callTool } = setup({
    localCheckoutUrl: checkout,
    payAdapter: undefined,
    fetchImpl: async (url, init) => {
      if (url !== checkout) return Response.json({ priceXLM: 1.5 }, { status: 402 });
      checkoutSignal = init.signal;
      return new Response(new ReadableStream({ cancel() { cancelled = true; } }));
    },
  });
  const result = await callTool('guarded_fetch', { ...market, timeoutMs: 50 });
  assert.equal(result.decision, 'reject');
  assert.equal(result.paymentUncertain, true);
  assert.equal(checkoutSignal.aborted, true);
  assert.equal(cancelled, true);
});

test('a local checkout URL outside loopback never receives a payment request', async () => {
  const { callTool, merchantRequests } = setup({
    localCheckoutUrl: 'https://checkout.example.test/pay',
    payAdapter: undefined,
  });
  const result = await callTool('guarded_fetch', market);
  assert.equal(result.decision, 'reject');
  assert.match(result.reason, /must be a loopback HTTP/);
  assert.deepEqual(merchantRequests, [market.url]);
});
