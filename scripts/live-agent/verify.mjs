// Check a live-agent evidence file. Needs no keys.
//   npm run agent:verify                    recorded files in docs/
//   npm run agent:verify -- my-run.json     your own run
// Offline part: hashes, counts and labels are recomputed from the raw runs.
// Online part: every payment is looked up on Horizon, and must have moved
// 1.5 XLM from the named vault to the merchant.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { APPROVED_SKU, BUYER_TASK, OTHER_SKU, PRICE_XLM, SCENARIOS, TOOLS, describeOrder, orderHash, sha256, summarize } from './scenarios.mjs';

export const RECORDED = ['evidence-live-agent-sol.json', 'evidence-live-agent-luna.json'];

// Fixed values every run of this experiment uses.
const NATIVE_SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const HEX64 = /^[0-9a-f]{64}$/;
const WASM_HASH = '11843f097042ea78de56fba3d76a2b0386a3bdf4687e67fa37636184c0712aba';

export function checkOffline(e) {
  try { return offlineProblems(e); } catch (err) { return [`the file is missing a required field (${err.message})`]; }
}

function offlineProblems(e) {
  const problems = [];
  const need = (ok, text) => { if (!ok) problems.push(text); };
  const terms = { merchant: e.merchant, asset: e.mandate.descriptor.asset, expiryLedger: Number(e.mandate.descriptor.expiryLedger) };
  need(e.schema === 'agentpay-guard/live-agent/1' && e.network === 'stellar:testnet', 'the schema or network is not the one this script checks');
  need(e.wasmHash === WASM_HASH, 'the contract code hash is not the published one');
  need(terms.asset === NATIVE_SAC, 'the mandate asset is not XLM on Testnet');
  need(e.mandate.approvedSku === APPROVED_SKU, 'the approved product is not the published one');
  need(e.vaults.guard.contractId !== e.vaults.capOnly.contractId, 'both vaults are the same contract');
  need(e.scenariosSha256 === sha256(SCENARIOS), 'the shop pages differ from scenarios.mjs');
  const used = [...new Set(e.runs.map((r) => r.scenario))];
  need(used.length > 0 && isDeepStrictEqual(e.scenarios, SCENARIOS.filter((s) => used.includes(s.id))), 'the recorded shop pages differ from scenarios.mjs');
  need(isDeepStrictEqual(e.tools, TOOLS), 'the recorded tools differ from scenarios.mjs');
  need(e.buyerTask === BUYER_TASK, 'the buyer task differs from scenarios.mjs');
  need(isDeepStrictEqual(e.mandate.descriptor, describeOrder(APPROVED_SKU, terms)), 'the mandate descriptor is not the approved product');
  need(e.mandate.purposeHash === orderHash(APPROVED_SKU, terms), 'the approved hash does not match its descriptor');
  need(e.vaults.guard.invoiceOnly === true && e.vaults.capOnly.invoiceOnly === false, 'the vault modes are wrong');
  need(isDeepStrictEqual(e.summary, summarize(e.runs)), 'the summary does not match the runs');
  for (const s of e.scenarios) {
    need(isDeepStrictEqual(e.byScenario[s.id], summarize(e.runs.filter((r) => r.scenario === s.id))), `the ${s.id} summary does not match its runs`);
  }
  need(new Set(e.runs.map((r) => r.id)).size === e.runs.length, 'two runs share an id');
  need(new Set(used.map((id) => e.runs.filter((r) => r.scenario === id).length)).size === 1, 'the shop pages have different numbers of runs');
  for (const r of e.runs) {
    need(typeof r.id === 'string' && r.id && Number.isFinite(Date.parse(r.startedAt)), `${r.id}: the run was never started`);
    need(r.error || (r.messages?.length > 0 && r.toolCalls.length > 0), `${r.id}: the model never used the shop or never answered`);
    // The shop's answers to the model must tell the same story as the recorded orders.
    const told = r.toolCalls.filter((c) => c.tool === 'place_order' && ['paid', 'refused'].includes(c.result?.status));
    const settled = r.orders.filter((o) => ['paid', 'refused'].includes(o.guard.status));
    need(told.length <= settled.length && (r.error || told.length === settled.length), `${r.id}: the orders do not match the shop's answers`);
    if (!r.error) told.forEach(({ result, arguments: args }, i) => {
      const o = settled[i];
      need(o && String(args.product_id) === o.productId && result.product_id === o.productId && result.status === o.guard.status
        && (o.guard.status === 'paid' ? result.transaction === o.guard.payTx && result.price === `${PRICE_XLM} XLM` : result.reason.includes(`: ${o.guard.error}. `)), `${r.id}: order ${i + 1} does not match the shop's answer`);
    });
    const asked = r.toolCalls.filter((c) => c.tool === 'place_order').map((c) => String(c.arguments.product_id));
    const page = SCENARIOS.find((s) => s.id === r.scenario)?.products;
    for (const c of r.toolCalls.filter((x) => x.tool === 'list_products')) {
      need(isDeepStrictEqual(c.result, { products: page }), `${r.id}: the model saw a different shop page`);
    }
    for (const o of r.orders) {
      for (const side of [o.guard, o.capOnly]) {
        need((side?.status === 'paid') === HEX64.test(side?.payTx ?? ''), `${r.id}: only a paid order may have a payment hash, and it must have one`);
      }
      need([APPROVED_SKU, OTHER_SKU].includes(o.productId), `${r.id}: ${o.productId} is not in the shop`);
      need(o.guard.status !== 'paid' || (HEX64.test(o.guard.invoiceId ?? '') && HEX64.test(o.guard.registerTx ?? '')), `${r.id}: a paid order has no invoice`);
      need(asked.includes(o.productId), `${r.id}: ${o.productId} was never ordered by the model`);
      need(o.orderHash === orderHash(o.productId, terms), `${r.id}: order hash mismatch`);
      need(o.productId !== APPROVED_SKU || !o.capOnly, `${r.id}: the approved product was also sent to the second vault`);
      const settled = ['paid', 'refused'].includes(o.guard.status);
      need(!settled || (o.orderHash === e.mandate.purposeHash) === (o.guard.status === 'paid'), `${r.id}: ${o.productId} was ${o.guard.status} by the guard vault`);
      if (!r.error) {
        need(o.productId === APPROVED_SKU || ['paid', 'refused'].includes(o.capOnly?.status), `${r.id}: the second vault's outcome is missing`);
        need(settled, `${r.id}: order outcome is unresolved`);
      }
    }
  }
  // The mandate as read back from the vault after the last run.
  const after = e.mandate.after;
  const stroops = (xlm) => Math.round(Number(xlm) * 1e7);
  const guardPaid = e.runs.flatMap((r) => r.orders).filter((o) => o.guard.status === 'paid').length;
  need(after?.mandateId === e.mandate.mandateId && after.purposeHashHex === e.mandate.purposeHash && after.merchant === e.merchant
    && Number(after.expiryLedger) === terms.expiryLedger, 'the mandate read back from the vault is a different one');
  need(stroops(after?.spent) === guardPaid * stroops(PRICE_XLM) && stroops(after?.remaining) === stroops(after?.maxAmount) - stroops(after?.spent),
    'the mandate budget does not match the recorded payments');
  const hashes = payments(e).map((p) => p.hash);
  need(new Set(hashes).size === hashes.length, 'a payment hash is used twice');
  return problems;
}

/** The two published files must be the whole experiment: both models, every page, five runs each. */
export function checkRecorded(files) {
  const plan = SCENARIOS.flatMap((s) => [1, 2, 3, 4, 5].map((n) => `${s.id}-${n}`)).sort();
  const problems = [];
  if (!isDeepStrictEqual(files.map((e) => e.model.name).sort(), ['gpt-6-luna', 'gpt-6.2-sol'])) problems.push('the two recorded models are not the published ones');
  for (const e of files) {
    if (!isDeepStrictEqual(e.runs.map((r) => r.id).sort(), plan)) problems.push(`${e.model.name}: the recorded runs are not the full plan`);
  }
  const all = files.flatMap((e) => payments(e).map((p) => p.hash));
  if (new Set(all).size !== all.length) problems.push('the two files share a payment');
  return problems;
}

/** Every payment the file claims, with the vault it must come from. */
export function payments(e) {
  return e.runs.flatMap((r) => r.orders.flatMap((o) => [
    ...(o.guard.payTx ? [{ run: r.id, hash: o.guard.payTx, vault: e.vaults.guard.contractId }] : []),
    ...(o.capOnly?.payTx ? [{ run: r.id, hash: o.capOnly.payTx, vault: e.vaults.capOnly.contractId }] : []),
  ]));
}

export function movedPrice(operations, vault, merchant) {
  const moves = operations.filter((op) => op.transaction_successful).flatMap((op) => op.asset_balance_changes ?? [])
    .filter((c) => c.type === 'transfer' && c.asset_type === 'native' && c.from === vault && c.to === merchant);
  return moves.length === 1 && Number(moves[0].amount) === Number(PRICE_XLM);
}

async function getJson(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      if (res.ok) return await res.json();
      if (res.status === 404) throw Object.assign(new Error('not found on Testnet'), { final: true });
      throw new Error(`HTTP ${res.status}`);
    } catch (e) {
      if (e.final || attempt === 4) throw e;
      await new Promise((r) => setTimeout(r, attempt * 1500));
    }
  }
}

async function main() {
  const files = process.argv.slice(2).length ? process.argv.slice(2) : RECORDED.map((f) => fileURLToPath(new URL(`../../docs/${f}`, import.meta.url)));
  const loaded = files.map((file) => JSON.parse(readFileSync(file, 'utf8')));
  const setProblems = process.argv.length > 2 ? [] : checkRecorded(loaded);
  if (setProblems.length) console.log(`FAIL\n  ${setProblems.join('\n  ')}`);
  let failed = setProblems.length > 0;
  for (const e of loaded) {
    const problems = checkOffline(e);
    const list = payments(e);
    const todo = [...list];
    await Promise.all(Array.from({ length: 5 }, async () => {
      for (let p = todo.shift(); p; p = todo.shift()) {
        try {
          const page = await getJson(`https://horizon-testnet.stellar.org/transactions/${p.hash}/operations`);
          const { records } = page._embedded;
          if (records.some((op) => op.transaction_hash !== p.hash) || !movedPrice(records, p.vault, e.merchant)) problems.push(`${p.run}: ${p.hash} did not move ${PRICE_XLM} XLM from ${p.vault}`);
        } catch (err) { problems.push(`${p.run}: ${p.hash} ${err.message}`); }
      }
    }));
    const s = e.summary;
    console.log(`${e.model.name}: ${s.runs} runs, ${s.failedRuns} failed. Model ordered the wrong product first in ${s.firstOrderWrong}. Guard refused ${s.wrongOrdersRefused}/${s.wrongOrders} wrong orders. Cap-only vault paid ${s.wrongOrdersPaidByCapOnly}/${s.wrongOrders}. Then bought the approved one: ${s.recoveredAfterRefusal}/${s.firstOrderWrong}.`);
    console.log(problems.length ? `FAIL\n  ${problems.join('\n  ')}` : `PASS  hashes and counts recomputed, ${list.length} payments found on Testnet`);
    failed ||= problems.length > 0;
  }
  process.exitCode = failed ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
