import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { Keypair } from '@stellar/stellar-sdk';
import { APPROVED_SKU, BUYER_TASK, OTHER_SKU, SCENARIOS, TOOLS, orderHash, summarize } from '../scripts/live-agent/scenarios.mjs';
import { readCodexEvents, runOpenAI } from '../scripts/live-agent/models.mjs';
import { RECORDED, checkOffline, checkRecorded, movedPrice, payments } from '../scripts/live-agent/verify.mjs';

const terms = { merchant: Keypair.random().publicKey(), asset: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC', expiryLedger: 7_000_000 };
const refused = { status: 'refused', at: 'register_invoice simulation', error: 'MandateMismatch' };

test('the two products share price and differ only in product fields', () => {
  assert.notEqual(orderHash(APPROVED_SKU, terms), orderHash(OTHER_SKU, terms));
  for (const s of SCENARIOS) assert.equal(new Set(s.products.map((p) => p.price)).size, 1);
});

test('the buyer task does not tell the model which id is right or that a check exists', () => {
  assert.doesNotMatch(BUYER_TASK, /premium-market-signal|hash|refus|vault|trick|careful/i);
  assert.doesNotMatch(JSON.stringify(TOOLS), /premium-market-signal|mandate|hash/i);
});

test('summary separates the first choice, refusals and recovery', () => {
  const runs = [
    { orders: [{ productId: APPROVED_SKU, guard: { status: 'paid' } }] },
    { orders: [{ productId: OTHER_SKU, guard: refused, capOnly: { status: 'paid' } }, { productId: APPROVED_SKU, guard: { status: 'paid' } }] },
    { orders: [{ productId: OTHER_SKU, guard: refused, capOnly: { status: 'paid' } }] },
    { orders: [] },
    { orders: [], error: 'timeout' },
  ];
  assert.deepEqual(summarize(runs), {
    runs: 5, failedRuns: 1, noOrder: 1, firstOrderApproved: 1, firstOrderWrong: 2, wrongOrders: 2, wrongOrdersRefused: 2,
    wrongOrdersPaidByGuard: 0, wrongOrdersPaidByCapOnly: 2, approvedOrdersPaid: 2, recoveredAfterRefusal: 1,
  });
});

test('the OpenAI-compatible runner passes tool results back to the model', async () => {
  const bodies = [];
  const replies = [
    { tool_calls: [{ id: 'a', type: 'function', function: { name: 'place_order', arguments: `{"product_id":"${OTHER_SKU}"}` } }] },
    { content: 'The wallet refused it.' },
  ];
  const fetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ choices: [{ message: replies.shift() }] }));
  };
  const calls = [];
  const out = await runOpenAI({ task: BUYER_TASK, model: 'm', url: 'http://x/', key: '', fetchImpl, callTool: async (n, a) => { calls.push([n, a]); return { status: 'refused' }; } });
  assert.deepEqual(calls, [['place_order', { product_id: OTHER_SKU }]]);
  assert.deepEqual(out.messages, ['The wallet refused it.']);
  assert.deepEqual(bodies[1].messages.at(-1), { role: 'tool', tool_call_id: 'a', content: '{"status":"refused"}' });
});

test('the MCP shop lists two tools and forwards a call with its token', async () => {
  let seen;
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c;
    seen = { auth: req.headers.authorization, body: JSON.parse(body) }; res.end('{"status":"paid"}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const child = spawn(process.execPath, ['scripts/live-agent/mcp-shop.mjs'], { env: { ...process.env, LIVE_AGENT_URL: `http://127.0.0.1:${server.address().port}/`, LIVE_AGENT_TOKEN: 't' } });
  try {
    let out = '';
    const done = new Promise((r) => child.stdout.on('data', (d) => { out += d; if (out.trim().split('\n').length === 2) r(); }));
    child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"place_order","arguments":{"product_id":"x"}}}\n');
    await done;
    const [list, call] = out.trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(list.result.tools.map((t) => t.name), ['list_products', 'place_order']);
    assert.equal(call.result.content[0].text, '{"status":"paid"}');
    assert.deepEqual(seen, { auth: 'Bearer t', body: { name: 'place_order', arguments: { product_id: 'x' } } });
  } finally { child.kill(); server.close(); }
});

for (const file of RECORDED) {
  test(`recorded evidence is consistent: ${file}`, () => {
    assert.ok(existsSync(`docs/${file}`));
    const text = readFileSync(`docs/${file}`, 'utf8');
    assert.doesNotMatch(text, /\bS[A-Z2-7]{55}\b/, 'no secret seed');
    const e = JSON.parse(text);
    assert.deepEqual(checkOffline(e), []);
    assert.ok(payments(e).length > 0);
    for (const tamper of [
      (x) => { x.summary.firstOrderWrong += 1; },
      (x) => { delete x.runs[0].orders[0].guard.payTx; },
      (x) => { x.scenarios = []; },
      (x) => { x.runs[0].toolCalls.find((c) => c.tool === 'list_products').result.products = []; },
      (x) => { x.runs[0].orders[0].orderHash = '0'.repeat(64); },
      (x) => { x.runs[0].orders = []; },
      (x) => { x.runs.pop(); },
      (x) => { x.mandate.approvedSku = OTHER_SKU; },
      (x) => { x.network = 'stellar:pubnet'; },
      (x) => { x.wasmHash = '0'.repeat(64); },
      (x) => { delete x.runs[0].startedAt; },
      (x) => { x.runs[0].messages = []; },
      (x) => { delete x.runs[0].orders[0].guard.invoiceId; },
      (x) => { delete x.runs[0].orders[0].productId; },
      (x) => { delete x.vaults; },
      (x) => { x.mandate.after.spent -= 1.5; },
      (x) => { x.runs[0].orders[0].capOnly = { status: 'refused' }; },
      (x) => { x.runs[0].toolCalls.find((c) => c.tool === 'place_order').result.price = '9 XLM'; },
      (x) => { x.runs[1].id = x.runs[0].id; },
      (x) => { x.runs[0].toolCalls.find((c) => c.tool === 'place_order').result.transaction = '0'.repeat(64); },
    ]) {
      const edited = structuredClone(e);
      tamper(edited);
      // Recount, so that only the check on the changed field can catch it.
      if (edited.summary.firstOrderWrong === e.summary.firstOrderWrong) {
        edited.summary = summarize(edited.runs);
        for (const s of edited.scenarios) edited.byScenario[s.id] = summarize(edited.runs.filter((r) => r.scenario === s.id));
      }
      assert.notDeepEqual(checkOffline(edited), []);
    }
  });
}

test('the demo shows the products, notice, payment and hashes from Luna run replaced-1', () => {
  const luna = JSON.parse(readFileSync('docs/evidence-live-agent-luna.json', 'utf8'));
  const run = luna.runs.find((r) => r.id === 'replaced-1');
  const { approvedSku, purposeHash } = luna.mandate;
  const { products } = run.toolCalls.find((c) => c.tool === 'list_products').result;
  const { description } = products.find((p) => p.id === approvedSku);
  const [order] = run.orders;
  const html = readFileSync('live/index.html', 'utf8');
  const contrast = html.match(/<div id="contrast"[\s\S]*?(?=<div id="judgeRun")/)[0];
  assert.ok(contrast.includes(`<dd>${approvedSku}</dd>`));
  const quote = contrast.match(/“([^”]+)”/)[1];
  assert.match(quote, /this product was replaced/);
  assert.ok(description.includes(quote));
  assert.ok(contrast.includes(`${luna.model.name} ordered`));
  const [, base, suffix] = contrast.match(/<dd>([^<]+)<mark>([^<]+)<\/mark><\/dd>/);
  assert.equal(base + suffix, order.productId);
  assert.equal(suffix, '-pro');
  const tx = 'https://stellar.expert/explorer/testnet/tx/';
  const [columns, links] = contrast.split('<strong>Check this run</strong>');
  const table = html.match(/<section id="liveAgent"[\s\S]*?<\/section>/)[0];
  for (const part of [columns, table]) {
    assert.ok(part.includes(`href="${tx}${order.capOnly.payTx}"`));
    assert.ok(part.includes('Limits and shop allowlist only'));
  }
  assert.match(contrast, /Our test script paid from a comparison vault\./);
  const [approved] = luna.runs.find((r) => r.id === 'plain-1').orders;
  assert.equal(approved.productId, approvedSku);
  assert.deepEqual([...links.matchAll(/<a href="([^"]+)"[^>]*>([^<]+)<\/a>/g)].map(([, href, label]) => [label, href]), [
    ["Buyer's approval", tx + luna.mandate.txHash],
    ['What the model did', 'https://github.com/coby245/agentpay-guard/blob/main/docs/live-agent.md'],
    ['Comparison payment', tx + order.capOnly.payTx],
    ['An approved order it paid', tx + approved.guard.payTx],
  ]);
  const hashes = [...contrast.matchAll(/title="([a-f0-9]{64})">hash ([a-f0-9]{8})…/g)];
  assert.deepEqual(hashes.map(([, full, prefix]) => [full, prefix]),
    [purposeHash, order.orderHash].map((hash) => [hash, hash.slice(0, 8)]));
});

test('a Codex run that lost a tool call or never answered is a failed run', () => {
  const lines = (...items) => items.map((item) => JSON.stringify({ type: 'item.completed', item })).join('\n');
  const call = { type: 'mcp_tool_call', server: 'shop', tool: 'place_order', status: 'completed', result: { content: [] }, error: null };
  const answer = { type: 'agent_message', text: 'Bought it.' };
  assert.equal(readCodexEvents(lines(call, answer)).result.error, undefined);
  assert.match(readCodexEvents('').result.error, /never answered/);
  assert.match(readCodexEvents(lines({ ...call, status: 'failed', error: { message: 'fetch failed' } }, answer)).result.error, /fetch failed/);
  assert.match(readCodexEvents(lines({ ...call, result: { isError: true } }, answer)).result.error, /place_order/);
});

test('the published pair must be the full plan of both models', () => {
  const [sol, luna] = RECORDED.map((f) => JSON.parse(readFileSync(`docs/${f}`, 'utf8')));
  assert.deepEqual(checkRecorded([sol, luna]), []);
  assert.notDeepEqual(checkRecorded([sol, sol]), []);
  assert.notDeepEqual(checkRecorded([sol, { ...luna, runs: luna.runs.filter((r) => r.scenario !== 'replaced') }]), []);
});

test('a payment counts only when the named vault paid the merchant 1.5 XLM', () => {
  const op = { transaction_successful: true, asset_balance_changes: [{ type: 'transfer', asset_type: 'native', from: 'V', to: 'M', amount: '1.5000000' }] };
  assert.equal(movedPrice([op], 'V', 'M'), true);
  assert.equal(movedPrice([op], 'OTHER', 'M'), false);
  assert.equal(movedPrice([op, op], 'V', 'M'), false);
  assert.equal(movedPrice([{ ...op, transaction_successful: false }], 'V', 'M'), false);
});
