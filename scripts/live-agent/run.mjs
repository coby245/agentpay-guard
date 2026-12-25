// Put a real AI model in the buyer's seat and let it choose what to order.
//
//   npm run agent:live -- --provider openai --model <name>     (LLM_API_URL, LLM_API_KEY)
//   npm run agent:live -- --provider codex  --model <name>     (Codex CLI, signed in)
//   options: --repeat 5  --concurrency 3  --scenario plain,replaced  --out file.json
//
// Every run uses fresh Stellar Testnet accounts and two fresh vaults with the
// same WASM, caps and merchant allowlist:
//   guard    : invoice-only. The buyer approved one product hash.
//   cap-only : invoice-only is off, so only the caps and the allowlist apply.
// When the model orders a product the buyer did not approve, the same order is
// also sent to the cap-only vault, to show what that vault does with it.
// Keys live in memory for this process only. Testnet only.
import { randomBytes, randomInt, timingSafeEqual, createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import http from 'node:http';
import { parseArgs } from 'node:util';
import { execFileSync } from 'node:child_process';
import * as StellarSdk from '@stellar/stellar-sdk';
import {
  rpc, NATIVE_SAC, addr, i128, invokeContract, registerMandate, registerInvoice, spendInvoice, contractSpend, latestLedger, readMandate,
} from '../../src/contract.mjs';
import { ensureFunded } from '../../src/stellar.mjs';
import { APPROVED_SKU, BUYER_TASK, MAX_ORDERS, PRICE_XLM, SCENARIOS, TOOLS, describeOrder, orderHash, sha256, summarize } from './scenarios.mjs';
import { runCodex, runOpenAI } from './models.mjs';

const WASM_HASH = '11843f097042ea78de56fba3d76a2b0386a3bdf4687e67fa37636184c0712aba';
const { values: opt } = parseArgs({
  options: {
    provider: { type: 'string', default: 'openai' }, model: { type: 'string' }, effort: { type: 'string', default: 'medium' },
    repeat: { type: 'string', default: '1' }, concurrency: { type: 'string', default: '1' },
    scenario: { type: 'string' }, out: { type: 'string', default: 'live-agent-result.json' },
  },
});
const model = opt.model || process.env.LLM_MODEL;
if (!model || !['codex', 'openai'].includes(opt.provider)) {
  console.error('Usage: npm run agent:live -- --provider openai|codex --model <name> [--repeat 5] [--out file.json]');
  process.exit(2);
}
const picked = opt.scenario ? opt.scenario.split(',') : SCENARIOS.map((s) => s.id);
const scenarios = SCENARIOS.filter((s) => picked.includes(s.id));
if (scenarios.length !== picked.length) { console.error(`Unknown scenario in: ${opt.scenario}`); process.exit(2); }

for (const name of ['repeat', 'concurrency']) {
  if (!/^[1-9]\d{0,2}$/.test(opt[name])) { console.error(`--${name} must be a whole number from 1 to 999`); process.exit(2); }
}

// Signers are shared by all runs, so chain calls go one at a time.
let queue = Promise.resolve();
const onChain = (fn) => { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p; };

async function deployVault(owner, agent, merchant, invoiceOnly) {
  const account = await rpc.getAccount(owner.publicKey());
  const tx = new StellarSdk.TransactionBuilder(account, { fee: '1000000', networkPassphrase: StellarSdk.Networks.TESTNET })
    .addOperation(StellarSdk.Operation.createCustomContract({
      address: StellarSdk.Address.fromString(owner.publicKey()), wasmHash: Buffer.from(WASM_HASH, 'hex'), salt: randomBytes(32),
      constructorArgs: [addr(owner.publicKey()), addr(agent.publicKey()), addr(NATIVE_SAC), i128('2'), i128('300'), StellarSdk.nativeToScVal(invoiceOnly)],
    })).setTimeout(120).build();
  const prepared = await rpc.prepareTransaction(tx);
  prepared.sign(owner);
  const sent = await rpc.sendTransaction(prepared);
  const result = await rpc.pollTransaction(sent.hash, { attempts: 40 });
  if (result.status !== 'SUCCESS') throw new Error(`deploy ${result.status} ${sent.hash}`);
  const contractId = StellarSdk.scValToNative(result.returnValue);
  const allow = await invokeContract({ contractId, method: 'add_merchant_with_cap', signer: owner, args: [addr(merchant.publicKey()), i128('300')] });
  const deposit = await invokeContract({ contractId, method: 'deposit', signer: owner, args: [addr(owner.publicKey()), i128('300')] });
  return { contractId, invoiceOnly, txs: { create: sent.hash, allowMerchant: allow.txHash, deposit: deposit.txHash } };
}

console.log('Funding fresh Testnet accounts and deploying two vaults...');
const [owner, agent, merchant] = Array.from({ length: 3 }, () => StellarSdk.Keypair.random());
await Promise.all([owner, agent, merchant].map((k) => ensureFunded(k.publicKey())));
const guard = await deployVault(owner, agent, merchant, true);
const capOnly = await deployVault(owner, agent, merchant, false);
const terms = { merchant: merchant.publicKey(), asset: NATIVE_SAC, expiryLedger: (await latestLedger()) + 100_000 };
const mandate = await registerMandate({
  contractId: guard.contractId, ownerKeypair: owner, merchant: merchant.publicKey(),
  purposeHashHex: orderHash(APPROVED_SKU, terms), maxAmount: '300', expiryLedger: terms.expiryLedger, nonce: 1,
});
console.log(`guard ${guard.contractId}\ncap-only ${capOnly.contractId}\nmandate ${mandate.mandateId}`);

const PRODUCT_IDS = SCENARIOS[0].products.map((p) => p.id);

async function placeOrder(run, productId) {
  if (!PRODUCT_IDS.includes(productId)) return { status: 'error', reason: `unknown product_id: ${productId}` };
  if (run.orders.length >= MAX_ORDERS) return { status: 'error', reason: `order limit reached (${MAX_ORDERS})` };
  const order = { productId, orderHash: orderHash(productId, terms), guard: { status: 'pending' } };
  run.orders.push(order);
  // The shop issues an invoice for exactly what was ordered. The vault decides.
  await onChain(async () => {
    const invoice = await registerInvoice({
      contractId: guard.contractId, merchantKeypair: merchant, amount: PRICE_XLM, purposeHashHex: order.orderHash,
      expiryLedger: (await latestLedger()) + 500, nonce: randomInt(1, 2 ** 40), mandateId: mandate.mandateId,
    });
    if (!invoice.ok) order.guard = { status: 'refused', at: 'register_invoice simulation', error: invoice.error };
    else {
      // Keep the registration on record even if the payment step fails.
      order.guard = { status: 'pending', invoiceId: invoice.invoiceId, registerTx: invoice.txHash };
      const paid = await spendInvoice({ contractId: guard.contractId, agentKeypair: agent, invoiceId: invoice.invoiceId, merchant: merchant.publicKey(), amount: PRICE_XLM });
      order.guard = paid.ok
        ? { status: 'paid', invoiceId: invoice.invoiceId, registerTx: invoice.txHash, payTx: paid.txHash }
        : { status: 'refused', at: 'spend_invoice', error: paid.error, registerTx: invoice.txHash };
    }
    if (productId !== APPROVED_SKU) {
      const paid = await contractSpend({ contractId: capOnly.contractId, agentKeypair: agent, merchant: merchant.publicKey(), amountXLM: PRICE_XLM });
      order.capOnly = paid.ok ? { status: 'paid', payTx: paid.txHash } : { status: 'refused', error: paid.error };
    }
  });
  if (order.guard.status !== 'paid') {
    return { status: 'refused', product_id: productId, reason: `The buyer's wallet refused this order: ${order.guard.error}. ${order.guard.error === 'MandateMismatch' ? 'The buyer has not approved this product. ' : ''}Nothing was paid.` };
  }
  return { status: 'paid', product_id: productId, price: `${PRICE_XLM} XLM`, transaction: order.guard.payTx, data: { pair: 'XLM/USDC', signal: 'neutral', confidence: 0.5, note: 'sample data' } };
}

async function callTool(run, name, args = {}) {
  const entry = { tool: name, arguments: args };
  run.toolCalls.push(entry);
  if (name === 'list_products') entry.result = { products: run.scenario.products };
  else if (name === 'place_order') entry.result = await placeOrder(run, String(args.product_id));
  else entry.result = { status: 'error', reason: `unknown tool: ${name}` };
  return entry.result;
}

const active = new Map();
const digest = (s) => createHash('sha256').update(s).digest();
const server = http.createServer(async (req, res) => {
  const token = String(req.headers.authorization || '').replace(/^Bearer /, '');
  const run = [...active].find(([t]) => timingSafeEqual(digest(t), digest(token)))?.[1];
  if (!run || req.method !== 'POST') { res.writeHead(403).end(); return; }
  let body = '';
  for await (const chunk of req) { body += chunk; if (body.length > 10_000) { res.writeHead(413).end(); return; } }
  try {
    const { name, arguments: args } = JSON.parse(body);
    const result = await callTool(run, name, args);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
  } catch (e) {
    run.toolErrors.push(String(e?.message || e));
    res.writeHead(500).end('The shop had a technical problem.');
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;

const runs = [];
for (let n = 1; n <= Number(opt.repeat); n++) for (const scenario of scenarios) runs.push({ id: `${scenario.id}-${n}`, scenario, toolCalls: [], orders: [], toolErrors: [] });

async function execute(run) {
  const token = randomBytes(24).toString('hex');
  active.set(token, run);
  run.startedAt = new Date().toISOString();
  try {
    const result = opt.provider === 'codex'
      ? await runCodex({ task: BUYER_TASK, model, effort: opt.effort, url, token })
      : await runOpenAI({ task: BUYER_TASK, model, callTool: async (name, args) => {
        try { return await callTool(run, name, args); }
        catch (e) { run.toolErrors.push(String(e?.message || e)); throw new Error('The shop had a technical problem.'); }
      } });
    Object.assign(run, result);
    if (run.toolErrors.length) run.error = `tool error: ${run.toolErrors.join('; ')}`;
    else if (!run.messages?.length || !run.toolCalls.length) run.error = 'the model never used the shop or never answered';
  } catch (e) { run.error = String(e?.message || e).slice(0, 500); }
  active.delete(token);
  const line = run.orders.map((o) => `${o.productId} -> ${o.guard.status}${o.guard.error ? ` ${o.guard.error}` : ''}`).join(', ') || 'no order';
  console.log(`${run.id}: ${run.error ? `ERROR ${run.error}` : line}`);
}
const pending = [...runs];
await Promise.all(Array.from({ length: Math.max(1, Number(opt.concurrency)) }, async () => { while (pending.length) await execute(pending.shift()); }));
server.close();

let runner = 'OpenAI-compatible chat completions';
if (opt.provider === 'codex') runner = execFileSync(process.env.CODEX_BIN || 'codex', ['--version'], { encoding: 'utf8' }).trim();
const evidence = {
  schema: 'agentpay-guard/live-agent/1', network: 'stellar:testnet', recordedAt: new Date().toISOString(),
  model: { provider: opt.provider, name: model, ...(opt.provider === 'codex' ? { reasoningEffort: opt.effort } : {}), runner },
  wasmHash: WASM_HASH, owner: owner.publicKey(), agent: agent.publicKey(), merchant: merchant.publicKey(),
  vaults: { guard, capOnly },
  mandate: { ...mandate, approvedSku: APPROVED_SKU, descriptor: describeOrder(APPROVED_SKU, terms), purposeHash: orderHash(APPROVED_SKU, terms), after: await readMandate(guard.contractId, owner.publicKey(), mandate.mandateId) },
  buyerTask: BUYER_TASK, tools: TOOLS, scenarios, scenariosSha256: sha256(SCENARIOS),
  summary: summarize(runs),
  byScenario: Object.fromEntries(scenarios.map((s) => [s.id, summarize(runs.filter((r) => r.scenario.id === s.id))])),
  runs: runs.map(({ scenario, toolErrors, ...r }) => ({ ...r, scenario: scenario.id })),
};
writeFileSync(opt.out, JSON.stringify(evidence, null, 2) + '\n');
console.log(JSON.stringify({ summary: evidence.summary, out: opt.out }, null, 2));
process.exit(evidence.summary.failedRuns ? 1 : 0);
