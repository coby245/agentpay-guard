import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';
import { createMppStellarChargeChallenge, deserializeMppChallenge } from '../sdk/mpp-wire.mjs';
import { guardedFetch } from '../sdk/guarded-fetch.mjs';
import { fittingOffers } from '../x402/vault-x402.mjs';
import { startLocalMppChargeServer } from '../x402/vault-mpp.mjs';
import { summarizePilotDirectory, validatePilotReport } from '../scripts/verify-pilot-reports.mjs';

process.env.AGENTPAY_DATA_DIR = mkdtempSync(join(tmpdir(), 'apg-input-'));
process.env.APG_API_TOKEN = 'local-test-token';
const { createApp } = await import('../src/server.mjs');
test.after(() => rmSync(process.env.AGENTPAY_DATA_DIR, { recursive: true, force: true }));

const charge = {
  amountStroops: '100000', currency: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
  recipient: Keypair.random().publicKey(),
};

test('two MPP quotes issued in the same millisecond have different ids', async (t) => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const server = await startLocalMppChargeServer({
    ...charge, feePayerSecret: Keypair.random().secret(), rpcUrl: 'https://offline.invalid',
  });
  try {
    const [a, b] = await Promise.all([fetch(server.url), fetch(server.url)]);
    const id = (r) => deserializeMppChallenge(r.headers.get('www-authenticate')).id;
    assert.notEqual(id(a), id(b));
    await Promise.all([a.text(), b.text()]);
  } finally { await server.close(); }
});

test('an MPP amount that a JavaScript number cannot hold exactly is refused', () => {
  assert.throws(() => createMppStellarChargeChallenge({ ...charge, amountStroops: 2 ** 53 }), /string or bigint/);
  assert.equal(createMppStellarChargeChallenge({ ...charge, amountStroops: '9007199254740993' }).request.amount, '9007199254740993');
});

test('MCP answers every request that has an id and checks argument types', () => {
  const lines = [
    { id: 'n', method: 'notifications/initialized' },
    { method: 'notifications/initialized' },
    { id: 'u', method: 'tools/call', params: { name: 'verify_receipt', arguments: { txHash: ['a'] } } },
  ].map((m) => JSON.stringify({ jsonrpc: '2.0', ...m })).join('\n');
  const proc = spawnSync(process.execPath, ['mcp/server.mjs'], { input: `${lines}\n`, encoding: 'utf8', timeout: 30_000 });
  assert.equal(proc.status, 0, proc.stderr);
  const replies = proc.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(replies.map((r) => [r.id, r.error?.code]), [['n', -32601], ['u', -32602]]);
});

test('a wallet takes the first offer that fits the order, and refuses when none does', async () => {
  const good = { scheme: 'exact', network: 'stellar:testnet', payTo: 'SHOP', asset: 'XLM', amount: '100000' };
  const bad = [{ ...good, payTo: 'OTHER' }, { ...good, asset: 'USDC' }, { ...good, amount: '90000000' }];
  const buy = async (accepts) => {
    const paid = [];
    const header = Buffer.from(JSON.stringify({ x402Version: 2, accepts })).toString('base64');
    const result = await guardedFetch('http://shop.test/x', {
      maxAmount: 1, purpose: 'data', expectedMerchant: 'SHOP', expectedAsset: 'XLM', expectedNetwork: 'stellar:testnet',
      fetchImpl: async () => (paid.length ? new Response('{"ok":true}') : new Response(null, { status: 402, headers: { 'payment-required': header } })),
      pay: async ({ quote, verifyFinalQuote }) => {
        verifyFinalQuote({ headers: new Headers({ 'payment-required': header }) });
        paid.push(quote);
        return { receipt: { txHash: 'a'.repeat(64) } };
      },
    });
    return { paid, result };
  };
  const { paid, result } = await buy([...bad, good]);
  assert.equal(result.decision, 'allow', result.reason);
  assert.deepEqual(paid, [good]);
  const none = await buy(bad);
  assert.deepEqual([none.result.decision, none.result.code, none.paid.length], ['reject', 'QuotePayeeMismatch', 0]);

  const limits = { payTo: 'SHOP', asset: 'XLM', maxAtomic: 10_000_000n };
  assert.deepEqual(fittingOffers([...bad, good], limits), [good]);
  assert.deepEqual(fittingOffers(bad, limits), bad);
});

test('MCP request ids must be a string or an integer', () => {
  const lines = ['null', '1.5', '7', '"s"'].map((id) => `{"jsonrpc":"2.0","id":${id},"method":"ping"}`);
  const proc = spawnSync(process.execPath, ['mcp/server.mjs'], { input: lines.join('\n') + '\n', encoding: 'utf8', timeout: 30_000 });
  assert.deepEqual(proc.stdout.trim().split('\n').map((l) => JSON.parse(l)).map((r) => [r.id, r.error?.code]), [[null, -32600], [null, -32600], [7, undefined], ['s', undefined]]);
});

test('the dashboard rejects malformed previews and amounts before doing anything', async () => {
  const { server } = await createApp({
    wallets: { ownerPublic: Keypair.random().publicKey(), agent: Keypair.random(), merchant: Keypair.random() },
    deployment: null,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const post = async (path, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-apg-token': 'local-test-token' },
      body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  try {
    const preview = (rest) => post('/api/judge/preview', rest);
    for (const order of [null, [], false, 'abc', { sku: 7 }, { query: '%zz' }]) {
      assert.equal((await preview({ action: 'evaluate-order', order })).status, 400, JSON.stringify(order));
    }
    for (const scenarioId of ['unknown', false]) assert.equal((await preview({ action: 'mcp-walkthrough', scenarioId })).status, 400);
    const brokenUtf8 = Buffer.concat([Buffer.from('{"action":"evaluate-order","order":{"sku":"'), Buffer.from([0xc3]), Buffer.from('"}}')]);
    assert.equal((await preview(brokenUtf8)).status, 400);
    assert.equal((await preview({ action: 'evaluate-order' })).body.ok, true);
    for (const amountXLM of [0, -1, null, '', true, [3]]) {
      assert.equal((await post('/api/demo/contract-spend', { amountXLM })).status, 400, JSON.stringify(amountXLM));
    }
  } finally { await new Promise((r) => server.close(r)); }
});

test('pilot reports are counted once and cannot report success with a failure diagnostic', () => {
  const step = (id, rest) => ({ id, elapsedMs: 1, exitCode: 0, diagnostic: null, ...rest });
  const report = {
    schema: 'agentpay-guard/pilot-session@1', version: '6.6', surface: 'cli', participantType: 'external_developer_self_reported',
    consentToQuote: true, technicalChecksPassed: true, eligibleAsExternalTraction: true, elapsedMs: 6,
    feedback: { interpretation: 'request_details', balanceEffect: 'no_change', firstBlocker: 'none', workflowFit: 'before_payment' },
    steps: [
      step('request_check', { commandExitCodes: { approved: 0, changedSku: 1 } }),
      step('comparison', { source: 'live_testnet', status: 'MATCH', rows: ['approved', 'query', 'sku'].map((name, i) => (
        { name, ledger: 6282076, verdict: i ? 'MandateMismatch (#16)' : 'ACCEPT', diagnostic: null })) }),
      step('merchant_isolation'),
    ],
  };
  assert.deepEqual(validatePilotReport(report).errors, []);
  const failed = structuredClone(report);
  failed.steps[2].diagnostic = 'merchant_check_failed';
  assert.equal(validatePilotReport(failed).valid, false);

  const dir = mkdtempSync(join(tmpdir(), 'apg-pilot-'));
  try {
    writeFileSync(join(dir, 'a.json'), JSON.stringify(report));
    writeFileSync(join(dir, 'b.json'), JSON.stringify(Object.fromEntries(Object.entries(report).reverse())));
    const summary = summarizePilotDirectory(dir);
    assert.deepEqual([summary.ok, summary.uniqueEligibleSelfReportedCount, summary.quotableExternalCount], [true, 1, 1]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
