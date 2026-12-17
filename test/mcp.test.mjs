import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../mcp/server.mjs', import.meta.url));

function startMcp() {
  const proc = spawn(process.execPath, [SERVER], { stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let buf = '';
  proc.stdout.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id != null && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  let nextId = 1;
  const call = (method, params) => new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  return { proc, call };
}

test('mcp: initialize + tools/list exposes all five tools', async () => {
  const { proc, call } = startMcp();
  try {
    const init = await call('initialize', { protocolVersion: '2024-11-05' });
    assert.equal(init.result.serverInfo.name, 'agentpay-guard');
    assert.equal(init.result.serverInfo.version, '6.6.0');
    const list = await call('tools/list', {});
    assert.deepEqual(list.result.tools.map((t) => t.name),
      ['guarded_fetch', 'check_purchase', 'verify_receipt', 'mandate_status', 'catalog_list']);
  } finally { proc.kill(); }
});

test('mcp: guarded_fetch without mandateId is rejected before any fetch/payment', async () => {
  let merchantHits = 0;
  const merchant = http.createServer((req, res) => {
    merchantHits++;
    res.writeHead(402, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ priceXLM: 50 }));
  });
  await new Promise((r) => merchant.listen(0, '127.0.0.1', r));
  const { proc, call } = startMcp();
  try {
    const list = await call('tools/list', {});
    const gf = list.result.tools.find((t) => t.name === 'guarded_fetch');
    assert.deepEqual(gf.inputSchema.required,
      ['url', 'maxAmount', 'purpose', 'mandateId', 'commitment']);
    const r = await call('tools/call', {
      name: 'guarded_fetch',
      arguments: {
        url: `http://127.0.0.1:${merchant.address().port}/api/merchant/data`,
        maxAmount: 3, purpose: 'premium-market-signal',
      },
    });
    assert.equal(r.result.isError, false);
    const body = JSON.parse(r.result.content[0].text);
    assert.equal(body.decision, 'reject');
    assert.match(body.reason, /mandateId .* is required/);
    assert.equal(merchantHits, 0);
  } finally { proc.kill(); merchant.close(); }
});

// --- mandate enforcement (injected mandate reader, counting webhook) ---
import { createCallTool, verifyMandateBinding } from '../mcp/server.mjs';
import {
  premiumSignalCommitment, computePurchaseCommitment,
} from '../sdk/purchase-commitment.mjs';

const MERCHANT = 'GCQ4WP3EC5KDXNWZRRBXV4PYBR6TPOSMLRIREZXWFTYTKKSCQCESAW6Q';
const MANDATE_ID = 'a'.repeat(64);

function mandateFixture(commitment, extra = {}) {
  return {
    mandateId: MANDATE_ID, merchant: commitment.merchant,
    purposeHashHex: computePurchaseCommitment(commitment),
    maxAmount: 20, spent: 0, remaining: 20,
    expiryLedger: Number(commitment.expiryLedger),
    revoked: false, latestLedger: 6_300_000, ...extra,
  };
}

async function countingServers() {
  let webhookHits = 0;
  const webhookSrv = http.createServer((req, res) => {
    webhookHits++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ receipt: 'rcpt-1', headers: {} }));
  });
  const merchant = http.createServer((req, res) => {
    if (req.headers['x-paid']) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ signal: 'premium' }));
    } else {
      res.writeHead(402, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ priceXLM: 1.5 }));
    }
  });
  await new Promise((r) => webhookSrv.listen(0, '127.0.0.1', r));
  await new Promise((r) => merchant.listen(0, '127.0.0.1', r));
  return {
    webhookHits: () => webhookHits,
    webhookUrl: `http://127.0.0.1:${webhookSrv.address().port}/pay`,
    merchantOrigin: `http://127.0.0.1:${merchant.address().port}`,
    close: () => { webhookSrv.close(); merchant.close(); },
  };
}

function callToolWith(mandate, webhook) {
  return createCallTool({
    readMandateImpl: async () => mandate,
    loadDeploymentImpl: () => ({ contractId: 'CVAULT', agent: 'GAGENT' }),
    webhook,
  });
}

test('mcp enforce: matching mandate+commitment reaches webhook and pays', async () => {
  const srv = await countingServers();
  try {
    const commitment = premiumSignalCommitment({
      merchant: MERCHANT, asset: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
      amountBoundStroops: '30000000', expiryLedger: '7274837',
      origin: srv.merchantOrigin, query: 'tier=basic',
    });
    // Binding verifies, so the payment webhook is reached exactly once.
    const callTool = callToolWith(mandateFixture(commitment), srv.webhookUrl);
    const r = await callTool('guarded_fetch', {
      url: `${srv.merchantOrigin}/api/merchant/data?tier=basic`,
      maxAmount: 3, purpose: 'premium-market-signal',
      mandateId: MANDATE_ID, commitment,
    });
    assert.equal(srv.webhookHits(), 1);
    assert.equal(r.commitmentHash, computePurchaseCommitment(commitment));
    assert.equal(r.mandateId, MANDATE_ID);
  } finally { srv.close(); }
});

test('mcp enforce: tampered commitment/merchant/expiry/query rejected, webhook never called', async () => {
  const srv = await countingServers();
  try {
    const commitment = premiumSignalCommitment({
      merchant: MERCHANT, asset: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
      amountBoundStroops: '30000000', expiryLedger: '7274837',
      origin: srv.merchantOrigin, query: 'tier=basic',
    });
    const mandate = mandateFixture(commitment);
    const callTool = callToolWith(mandate, srv.webhookUrl);
    const baseArgs = {
      url: `${srv.merchantOrigin}/api/merchant/data?tier=basic`,
      maxAmount: 3, purpose: 'premium-market-signal', mandateId: MANDATE_ID,
    };
    const cases = [
      { ...baseArgs, commitment: { ...commitment, sku: 'premium-market-signal-pro' } },
      { ...baseArgs, commitment: { ...commitment, merchant: 'GADTBPEMB7QF5VGTMFLLS46RSIDTIA3ROKMBXOLV2ZUAQULZBZHVQXUQ' } },
      { ...baseArgs, commitment: { ...commitment, expiryLedger: '9999999' } },
      { ...baseArgs, commitment, url: `${srv.merchantOrigin}/api/merchant/data?tier=pro` },
      { ...baseArgs, commitment, url: `${srv.merchantOrigin}/api/merchant/other?tier=basic` },
      { ...baseArgs }, // no commitment at all
    ];
    for (const args of cases) {
      const r = await callTool('guarded_fetch', args);
      assert.equal(r.decision, 'reject', JSON.stringify(args));
    }
    // Revoked / expired / unknown mandate also reject pre-webhook.
    for (const m of [
      mandateFixture(commitment, { revoked: true }),
      mandateFixture(commitment, { latestLedger: 7_274_837 }),
      null,
    ]) {
      const r = await callToolWith(m, srv.webhookUrl)('guarded_fetch',
        { ...baseArgs, commitment });
      assert.equal(r.decision, 'reject');
      assert.match(r.reason, /mandate binding failed/);
    }
    assert.equal(srv.webhookHits(), 0);
  } finally { srv.close(); }
});

test('mcp verifyMandateBinding: v1 commitment rejects any url query', () => {
  const v1 = premiumSignalCommitment({
    merchant: MERCHANT, asset: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    amountBoundStroops: '30000000', expiryLedger: '7274837',
    origin: 'http://127.0.0.1:4020',
  });
  delete v1.version; delete v1.query;
  const mandate = mandateFixture(v1);
  assert.equal(verifyMandateBinding({
    url: 'http://127.0.0.1:4020/api/merchant/data', commitment: v1, mandate,
  }).ok, true);
  const bad = verifyMandateBinding({
    url: 'http://127.0.0.1:4020/api/merchant/data?tier=pro', commitment: v1, mandate,
  });
  assert.equal(bad.ok, false);
  assert.match(bad.reasons.join(), /v1 commitment binds no query/);
});
