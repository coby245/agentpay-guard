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

test('mcp: initialize + tools/list exposes guarded_fetch and mandate_status', async () => {
  const { proc, call } = startMcp();
  try {
    const init = await call('initialize', { protocolVersion: '2024-11-05' });
    assert.equal(init.result.serverInfo.name, 'agentpay-guard');
    const list = await call('tools/list', {});
    assert.deepEqual(list.result.tools.map((t) => t.name), ['guarded_fetch', 'mandate_status']);
  } finally { proc.kill(); }
});

test('mcp: guarded_fetch rejects over-budget 402 without paying (local server)', async () => {
  const merchant = http.createServer((req, res) => {
    res.writeHead(402, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ priceXLM: 50 }));
  });
  await new Promise((r) => merchant.listen(0, '127.0.0.1', r));
  const { proc, call } = startMcp();
  try {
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
    assert.match(body.reason, /exceeds maxAmount/);
  } finally { proc.kill(); merchant.close(); }
});
