import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { test } from 'node:test';
import { serveLive } from '../scripts/serve-live.mjs';
import { computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';

const previewPath = '/api/judge/mcp-preview';
const statusPath = '/api/judge/status';
const expectedStatus = {
  ok: true,
  version: '6.6.0',
  mode: 'local-live-server',
  mcpTools: ['catalog_list', 'mandate_status', 'check_purchase', 'guarded_fetch', 'verify_receipt'],
  flagshipVault: 'CAFAXY4KCV6KXLEMDQ2B7AY62SY4ZGW7ANBHS3NA42HFDYUXL4RI5ZC4',
  usdcVault: 'CA7BE5CFSKLIS72TSY4QMGOZCU275Z64BQSERZGJVOY2WQDK722GKZJ5',
};

async function withServer(t) {
  const server = serveLive(0);
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  await once(server, 'listening');
  const { address, port } = server.address();
  assert.equal(address, '127.0.0.1');
  return `http://${address}:${port}`;
}

function postPreview(base, body) {
  return fetch(base + previewPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
}

function postChunked(url, chunks) {
  return new Promise((resolve, reject) => {
    const outgoing = request(url, { method: 'POST', headers: { 'Transfer-Encoding': 'chunked' } }, (incoming) => {
      const body = [];
      incoming.on('data', (chunk) => body.push(chunk));
      incoming.on('error', reject);
      incoming.on('end', () => resolve({
        status: incoming.statusCode,
        text: Buffer.concat(body).toString('utf8'),
      }));
    });
    outgoing.on('error', reject);
    for (const chunk of chunks) outgoing.write(chunk);
    outgoing.end();
  });
}

const assets = [
  ['/', 'index.html', 'text/html'],
  ['/index.html', 'index.html', 'text/html'],
  ['/compare.mjs', 'compare.mjs', 'text/javascript'],
  ['/chaos.mjs', 'chaos.mjs', 'text/javascript'],
  ['/judge-cockpit.mjs', 'judge-cockpit.mjs', 'text/javascript'],
  ['/stellar-sdk.min.js?v=6.6', 'stellar-sdk.min.js', 'text/javascript'],
  ['/stellar-sdk.min.js.LICENSE.txt', 'stellar-sdk.min.js.LICENSE.txt', 'text/plain'],
];

for (const [path, filename, mime] of assets) {
  test(`GET and HEAD serve ${path} with exact bytes and MIME type`, { timeout: 10_000 }, async (t) => {
    const base = await withServer(t);
    const expected = await readFile(new URL(`../live/${filename}`, import.meta.url));
    const get = await fetch(base + path);
    assert.equal(get.status, 200);
    assert.equal(get.headers.get('content-type'), `${mime}; charset=utf-8`);
    assert.deepEqual(Buffer.from(await get.arrayBuffer()), expected);

    const head = await fetch(base + path, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-type'), get.headers.get('content-type'));
    assert.equal(Number(head.headers.get('content-length')), expected.length);
    assert.equal(await head.text(), '');
  });
}

test('status GET and HEAD expose only public Judge Cockpit metadata', { timeout: 10_000 }, async (t) => {
  const base = await withServer(t);
  const get = await fetch(base + statusPath);
  assert.equal(get.status, 200);
  assert.equal(get.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(get.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await get.json(), expectedStatus);

  const head = await fetch(base + statusPath, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-type'), get.headers.get('content-type'));
  assert.equal(head.headers.get('content-length'), get.headers.get('content-length'));
  assert.equal(await head.text(), '');
});

test('the asset allowlist and method restrictions are enforced', { timeout: 10_000 }, async (t) => {
  const base = await withServer(t);
  for (const [path] of [...assets, [statusPath]]) {
    const response = await fetch(base + path, { method: 'POST' });
    assert.equal(response.status, 405, path);
    assert.equal(response.headers.get('allow'), 'GET, HEAD', path);
  }
  for (const method of ['GET', 'HEAD', 'PUT', 'OPTIONS']) {
    const response = await fetch(base + previewPath, { method });
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get('allow'), 'POST', method);
    if (method === 'HEAD') assert.equal(await response.text(), '');
    else assert.equal((await response.json()).ok, false);
  }
  for (const path of ['/README.md', '/.env', '/%2e%2e%2fsrc/server.mjs', '/api/judge/unknown']) {
    assert.equal((await fetch(base + path)).status, 404, path);
  }
});

test('preview rejects malformed bodies and invalid request shapes without echoing input', { timeout: 10_000 }, async (t) => {
  const base = await withServer(t);
  const marker = 'private-test-marker';
  for (const body of [
    '',
    `{"${marker}":`,
    Buffer.from([0xff]),
    'null',
    '[]',
    '{}',
    JSON.stringify({ action: marker }),
    JSON.stringify({ action: 'evaluate-order', order: null }),
    JSON.stringify({ action: 'evaluate-order', order: [] }),
    JSON.stringify({ action: 'evaluate-order', order: { priceXLM: true } }),
    JSON.stringify({ action: 'evaluate-order', order: { query: { [marker]: true } } }),
    JSON.stringify({ action: 'mcp-walkthrough', scenarioId: marker }),
  ]) {
    const response = await postPreview(base, body);
    assert.equal(response.status, 400);
    const json = await response.json();
    assert.equal(json.ok, false);
    assert.equal(JSON.stringify(json).includes(marker), false);
  }
  assert.deepEqual(await (await fetch(base + statusPath)).json(), expectedStatus);
});

test('preview caps declared and chunked bodies at 16384 UTF-8 bytes', { timeout: 10_000 }, async (t) => {
  const base = await withServer(t);
  const prefix = '{"padding":"';
  const suffix = '"}';
  const exact = prefix + 'é'.repeat((16_384 - prefix.length - suffix.length) / 2) + suffix;
  assert.equal(Buffer.byteLength(exact), 16_384);
  const acceptedForParsing = await postPreview(base, exact);
  assert.equal(acceptedForParsing.status, 400);
  assert.equal((await acceptedForParsing.json()).error, 'Invalid preview action or scenario');

  const tooLarge = await postPreview(base, exact + ' ');
  assert.equal(tooLarge.status, 413);
  assert.equal((await tooLarge.json()).ok, false);

  const chunked = await postChunked(base + previewPath, [exact.slice(0, 4000), exact.slice(4000), ' ']);
  assert.equal(chunked.status, 413);
  assert.deepEqual(JSON.parse(chunked.text), { ok: false, error: 'Request body exceeds 16384 bytes' });
  assert.deepEqual(await (await fetch(base + statusPath)).json(), expectedStatus);
});

test('preview evaluates orders and verifies their hashes against the three Flagship vectors', { timeout: 10_000 }, async (t) => {
  const base = await withServer(t);
  const evidence = JSON.parse(await readFile(new URL('../docs/evidence-v64-flagship.json', import.meta.url), 'utf8'));
  const variants = [
    {},
    { query: '?tier=pro' },
    { sku: 'premium-market-signal-pro' },
  ];
  for (const [index, order] of variants.entries()) {
    const response = await postPreview(base, JSON.stringify({
      action: 'evaluate-order', order: { priceXLM: '1.5', ...order, secret: 'private-test-marker' },
    }));
    assert.equal(response.status, 200, JSON.stringify(order));
    const result = await response.json();
    assert.equal(result.ok, true);
    assert.equal(result.action, 'evaluate-order');
    assert.equal(result.hash, evidence.comparison.cases[index].hash);
    assert.equal(result.matchesApprovedHash, index === 0);
    assert.equal(result.amountStroops, '15000000');
    assert.equal(result.layer1Sdk.allowed, true);
    assert.equal(result.layer2Soroban.expectedAllowed, index === 0);
    assert.equal(result.verifiedByNodeBackend, true);
    assert.equal(JSON.stringify(result).includes('private-test-marker'), false);
  }

  const bait = await postPreview(base, JSON.stringify({ action: 'evaluate-order', order: { priceXLM: 1.5, asset: 'USDC' } }));
  assert.equal(bait.status, 200);
  const result = await bait.json();
  assert.equal(result.layer1Sdk.code, 'QuoteAssetMismatch');
  assert.equal(result.verifiedByNodeBackend, true);
});

test('preview accepts an exact-limit valid request and preserves the invalid quote verdict', { timeout: 10_000 }, async (t) => {
  const base = await withServer(t);
  const body = JSON.stringify({ action: 'evaluate-order', order: { priceXLM: '1.50000001' } });
  const exact = body.padEnd(16_384);
  const response = await postChunked(base + previewPath, [exact.slice(0, 100), exact.slice(100)]);
  assert.equal(response.status, 200);
  const result = JSON.parse(response.text);
  assert.equal(result.layer1Sdk.code, 'InvalidQuoteAmount');
  assert.equal(result.layer2Soroban.expectedAllowed, false);
  assert.equal(result.verifiedByNodeBackend, true);

  const malformedQuery = await postPreview(base, JSON.stringify({ action: 'evaluate-order', order: { query: '%zz' } }));
  assert.equal(malformedQuery.status, 400);
  assert.deepEqual(await malformedQuery.json(), { ok: false, error: 'Invalid candidate order' });
});

test('preview returns the module’s walkthrough for all three scenarios', { timeout: 10_000 }, async (t) => {
  const base = await withServer(t);
  const { runMcpWalkthrough } = await import('../live/judge-cockpit.mjs');
  for (const [providedId, expectedId] of [
    [undefined, 'happy-path'],
    ['http-503-recovery', 'http-503-recovery'],
    ['asset-bait-blocked', 'asset-bait-blocked'],
  ]) {
    const response = await postPreview(base, JSON.stringify({ action: 'mcp-walkthrough', scenarioId: providedId }));
    assert.equal(response.status, 200, expectedId);
    const result = await response.json();
    assert.deepEqual(result.steps, runMcpWalkthrough(expectedId));
    assert.deepEqual(result.steps.map(({ tool }) => tool), expectedStatus.mcpTools);
    const commitment = result.steps.find(({ tool }) => tool === 'check_purchase').request.params.arguments.commitment;
    assert.equal(result.commitmentHash, computePurchaseCommitment(commitment));
    assert.equal(result.ok, true);
    assert.equal(result.action, 'mcp-walkthrough');
    assert.equal(result.scenarioId, expectedId);
    assert.equal(result.verifiedByNodeBackend, true);
  }
});
