import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import * as cockpit from '../live/judge-cockpit.mjs';

const html = readFileSync(new URL('../live/index.html', import.meta.url), 'utf8');
const stalled = () => new Promise(() => {});
const rejected = code => ({ error: 'Error(Contract, #' + code + ')', latestLedger: 100 });
const state = balance => ({ result: { retval: {
  balance, daily_cap: 100, per_tx_cap: 50, remaining_today: 20,
} }, latestLedger: 100 });

// Run the page's actual click handlers with a small DOM and controlled network replies.
function page(simulateTransaction) {
  const elements = new Map();
  const $ = id => {
    if (!elements.has(id)) elements.set(id, {
      dataset: {}, style: {}, classList: { contains: () => false }, addEventListener() {},
      set innerHTML(value) { this.markup = value; this.textContent = value.replace(/<[^>]*>/g, ''); },
      get innerHTML() { return this.markup; },
      focus() {}, select() {},
    });
    return elements.get(id);
  };
  const sdk = {
    Contract: class { call(method) { return method; } getFootprint() { return this; } },
    Account: class {}, Networks: { TESTNET: 'test' },
    TransactionBuilder: class {
      addOperation(op) { this.op = op; return this; }
      setTimeout() { return this; }
      build() { return this.op; }
    },
    nativeToScVal: x => x, scValToNative: x => x,
    rpc: {
      Api: { isSimulationError: r => Boolean(r.error) },
      Server: class {
        async getAccount() { return {}; }
        async getLatestLedger() { return { sequence: 100 }; }
        simulateTransaction(op) { return simulateTransaction(op); }
      },
    },
  };
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const copy = html.slice(html.indexOf('async function copyWithFallback('), html.indexOf('const judgeStages ='));
  const probes = html.slice(html.indexOf("$('probePqOwnerBtn').onclick"), html.indexOf("$('runMcpDemo').onclick"));
  const navigator = { onLine: true, clipboard: {} };
  const handlers = runInNewContext(script + '\n' + copy + probes + '\n({ load, sim, simReplay, copyWithFallback })', {
    document: { getElementById: $ }, window: { StellarSdk: sdk, addEventListener() {} },
    StellarSdk: sdk, navigator, sdk, cockpitModule: Promise.resolve(cockpit), setTimeout, clearTimeout, URL,
  });
  return { $, sdk, navigator, ...handlers };
}

test('direct and stranger spend, replay and refresh cannot overwrite a later click, even on error', async () => {
  for (const first of ['direct', 'stranger', 'replay', 'refresh']) {
    for (const fail of [false, true]) {
      const slow = Promise.withResolvers();
      let calls = 0;
      const p = page(op => ++calls === 1 ? slow.promise : rejected(op === 'spend_invoice' ? 10 : 21));
      const old = first === 'refresh' ? p.load() : first === 'replay' ? p.simReplay()
        : p.sim(1, first, first);
      await setImmediate();
      if (first === 'replay') await p.sim(2, 'merchant', 'new spend');
      else await p.simReplay();
      const latest = p.$('out').textContent;
      assert.match(latest, first === 'replay' ? /new spend/ : /Replay blocked/);
      if (fail) slow.reject(new Error('late failure'));
      else slow.resolve(first === 'refresh' ? state(100) : rejected(first === 'replay' ? 10 : 21));
      await old;
      assert.equal(p.$('out').textContent, latest, first);
      assert.doesNotMatch(p.$('railRefresh').textContent ?? '', /reading chain/i);
    }
  }
});

test('a newer refresh owns the balance, ledger and output', async () => {
  const slow = Promise.withResolvers();
  let calls = 0;
  const p = page(op => ++calls === 1 ? slow.promise : op === 'get_state' ? state(20000000) : rejected(21));
  const old = p.load();
  await setImmediate();
  await p.load();
  slow.resolve(state(10000000));
  await old;
  assert.equal(p.$('balance').textContent, '2 XLM');
  assert.match(p.$('out').textContent, /Live state/);
  assert.match(p.$('railRefresh').innerHTML, /ledger/);
});

test('a stale clipboard failure cannot replace the other copy button’s status or select old text', async () => {
  const p = page();
  const first = Promise.withResolvers();
  p.navigator.clipboard.writeText = text => text === 'old' ? first.promise : Promise.resolve();
  const status = p.$('customCopyStatus');
  const old = p.copyWithFallback('old', 'xdrCopyFallback', 'customXdrText', status);
  await p.copyWithFallback('new', 'problemCopyFallback', 'problemJsonText', status);
  first.reject(new Error('denied'));
  await old;
  assert.equal(status.textContent, 'Copied to clipboard.');
  assert.ok(!p.$('customXdrText').value);
});

test('More tests ends a stalled read and a later refresh can succeed', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let slow = true;
  const p = page(op => slow ? stalled() : op === 'get_state' ? state(20000000) : rejected(21));
  const reading = p.load();
  await setImmediate();
  t.mock.timers.tick(12_000);
  await Promise.race([reading, setImmediate()]);
  assert.doesNotMatch(p.$('railRefresh').textContent, /reading chain/i);
  assert.match(p.$('out').textContent, /timed out/i);
  slow = false;
  await p.load();
  assert.equal(p.$('balance').textContent, '2 XLM');
});

for (const [name, button, output] of [
  ['PQ', 'probePqOwnerBtn', 'pqOwnerProbeResult'],
  ['Mainnet', 'probeMainnetBtn', 'mainnetProbeResult'],
]) {
  test(name + ' releases its button after stalled RPC reads and accepts a retry', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const p = page();
    let slow = true;
    const read = () => slow ? stalled() : Promise.resolve({ entries: [] });
    p.sdk.rpc.Server = class { getLatestLedger = read; getLedgerEntries = read; };
    const running = p.$(button).onclick();
    assert.equal(p.$(button).disabled, true);
    for (let i = 0; i < (name === 'Mainnet' ? 2 : 1); i++) {
      await setImmediate();
      t.mock.timers.tick(12_000);
    }
    await Promise.race([running, setImmediate()]);
    assert.equal(p.$(button).disabled, false);
    assert.match(p.$(output).textContent, /timed out/i);
    slow = false;
    await p.$(button).onclick();
    assert.match(p.$(output).textContent, /received 0|invalid mainnet ledger/i);
  });
}

test('Mainnet also bounds the Horizon body and aborts stalled requests', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { sdk } = page();
  const config = cockpit.MAINNET_PROBE_CONFIG;
  const entry = contract => ({ val: { contractData: {
    contract, val: { instance: { executable: contract === config.vaultContractId
      ? { type: 'contractExecutableWasm', wasmHash: Buffer.from(config.wasmSha256, 'hex') }
      : { type: 'contractExecutableStellarAsset' } } },
  } } });
  sdk.Address = { fromScAddress: x => x };
  sdk.rpc.Server = class {
    async getLatestLedger() { return { sequence: 100, protocolVersion: 30 }; }
    async getLedgerEntries(...keys) {
      return { entries: keys.length === 1 ? [entry(config.vaultContractId)]
        : [entry(config.nativeXlmSac), entry(config.circleUsdcSac)] };
    }
  };
  const signals = [];
  const reading = cockpit.probeBrowserMainnetProtocol30(sdk, ['https://rpc.invalid'], {
    fetchImpl: async (_, options) => { signals.push(options?.signal); return { ok: true, json: stalled }; },
  });
  await setImmediate();
  t.mock.timers.tick(12_000);
  await assert.rejects(Promise.race([reading, setImmediate()]), /timed out/i);
  assert.equal(signals.length, 14);
  assert.ok(signals.every(signal => signal.aborted));
});

test('MPP and PQ show the approximate TTL date on both copies of the demo', () => {
  assert.equal(html.match(/to about February 28, 2027/g)?.length, 2);
  assert.doesNotMatch(html, /past Feb 2027/);
  assert.equal(readFileSync(new URL('../public/index.html', import.meta.url), 'utf8'), html);
});
