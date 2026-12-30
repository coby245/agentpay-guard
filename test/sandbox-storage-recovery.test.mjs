import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../live/index.html', import.meta.url), 'utf8');
function section(from, to) {
  const start = html.indexOf(from);
  const end = html.indexOf(to, start);
  assert.ok(start >= 0 && end > start, from);
  return html.slice(start, end);
}
const script = [
  section('let walletSaveFailed = false;', "window.addEventListener('offline', updateWalletButtons)"),
  section("$('walletRetrySave').onclick =", 'async function fundWallet('),
  section('async function trackConfirmation(', 'async function submit('),
  '({ walletAction, walletTx })',
].join('\n');
const maxTime = 2000;
const missing = { status: 'NOT_FOUND', latestLedgerCloseTime: 1885 };
const success = { status: 'SUCCESS' };

function harness() {
  const ui = { confirmationControls: { content: { cloneNode() {} } } };
  const stop = {};
  ui.walletWait = { replaceChildren() {}, querySelector: s => s === 'button' ? stop : {} };
  const state = {
    stored: { funded: true, done: {}, links: {}, pending: null },
    writes: 0, builds: 0, sends: [], reads: [], now: 1900, elapsed: 0,
    lookup: () => state.sends.length ? success : missing,
  };
  function open() {
    const wallet = structuredClone(state.stored);
    const context = {
      wallet, walletStatus: {}, sessionKey: 'dummy',
      sessionStorage: { setItem(_, value) {
        if (++state.writes === state.failWrite) throw new Error('quota');
        state.stored = JSON.parse(value);
      } },
      walletButtons: ['fund', 'deploy', 'pay', 'refund'], walletStepper: [{}, {}, {}, {}],
      usesTypedXdr: false, canSignEntry: false, navigator: { onLine: true }, busy: false,
      activeWalletStep: undefined, failedWalletStep: undefined, setStage() {},
      $: id => ui[id] ??= {}, crypto: { subtle: {} }, txBase: '',
      key() {}, hex: x => x, checkSimulation: x => x, sleep: async () => {},
      sdk: { rpc: { assembleTransaction: tx => ({ build: () => tx }) } },
      server: {
        getTransaction(hash) { state.reads.push(hash); return state.lookup(); },
        async sendTransaction(tx) { state.sends.push(tx.hash()); return { status: 'PENDING' }; },
      },
      Date: { now: () => state.now * 1000 }, performance: { now: () => state.elapsed },
      setInterval, clearInterval, setTimeout, clearTimeout,
    };
    const { walletAction, walletTx } = runInNewContext(script + '\nfunction renderWallet(){updateWalletButtons()}', context);
    function run() {
      return walletAction(() => walletTx('deploy', 'Deploy', 'dummy', async () => {
        const id = 'fake-' + ++state.builds;
        return { tx: { hash: () => id, timeBounds: { maxTime }, sign() {} }, sim: {} };
      }));
    }
    return { run, wallet, status: context.walletStatus };
  }
  return { state, ui, open, stop: () => stop.onclick() };
}

test('a failed pre-send save blocks retry until storage recovers and leaves no phantom hash', async () => {
  const { state, ui, open } = harness();
  state.failWrite = 1;
  const tab = open();
  await tab.run();
  assert.match(tab.status.textContent, /not saved/i);
  assert.equal(ui.walletRetrySave.hidden, false);
  assert.equal(ui.deploy.disabled, true);
  assert.equal(tab.wallet.pending, null);
  await tab.run();
  assert.equal(state.builds, 1);
  assert.deepEqual(state.sends, []);
  ui.walletRetrySave.onclick();
  assert.equal(state.stored.pending, null);
  assert.equal(ui.deploy.disabled, false);
  await open().run();
  assert.deepEqual(state.sends, ['fake-2']);
  assert.equal(state.stored.done.deploy, true);
});

test('saving confirmed progress again after a quota failure does not repeat the operation', async () => {
  const { state, ui, open } = harness();
  state.failWrite = 2;
  const tab = open();
  await tab.run();
  assert.match(tab.status.textContent, /not saved/i);
  assert.equal(state.stored.pending.hash, 'fake-1');
  assert.equal(tab.wallet.done.deploy, true);
  assert.equal(ui.deploy.disabled, true);
  ui.walletRetrySave.onclick();
  assert.equal(state.stored.pending, null);
  assert.equal(state.stored.links.Deploy, 'fake-1');
  assert.equal(state.stored.done.deploy, true);
  await open().run();
  assert.equal(state.builds, 1);
  assert.deepEqual(state.sends, ['fake-1']);
  assert.deepEqual(state.reads, ['fake-1', 'fake-1']);
});

test('a fresh operation expires during initial lookup by either ledger or local time', async () => {
  for (const reason of ['ledger', 'local']) {
    const { state, ui, open } = harness();
    const tab = open();
    state.lookup = () => {
      if (reason === 'local') state.now = maxTime;
      return reason === 'ledger' ? { ...missing, latestLedgerCloseTime: String(maxTime + 1) } : missing;
    };
    await tab.run();
    assert.match(tab.status.textContent, /expired before sending/i);
    assert.equal(ui.deploy.disabled, false);
    assert.equal(state.writes, 0);
    assert.equal(tab.wallet.pending, null);
    assert.deepEqual(state.sends, []);
  }
});

test('a delayed lookup past the UI deadline cannot start a send even if the timer has not fired', async () => {
  const { state, open } = harness();
  const tab = open();
  state.lookup = () => { state.elapsed = 60001; return missing; };
  await tab.run();
  assert.match(tab.status.textContent, /60 seconds.*not sent/i);
  assert.equal(state.writes, 0);
  assert.deepEqual(state.sends, []);
});

test('stopping both a post-send poll and a resumed lookup ignores late responses and preserves the final result', async () => {
  const { state, open, stop, ui } = harness();
  const late = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const deferred = Promise.withResolvers();
    late.push(deferred);
    state.lookup = () => state.sends.length ? deferred.promise : missing;
    const tab = open();
    const task = tab.run();
    await setImmediate();
    assert.equal(ui.walletWait.hidden, false);
    stop();
    await task;
    assert.match(tab.status.textContent, /same hash/i);
    assert.equal(state.stored.pending.hash, 'fake-1');
    assert.equal(ui.walletWait.hidden, true);
  }
  state.lookup = () => success;
  await open().run();
  late[1].resolve({ status: 'FAILED' });
  late[0].resolve({ ...missing, latestLedgerCloseTime: maxTime + 1, oldestLedgerCloseTime: 1800 });
  await setImmediate();
  assert.equal(state.writes, 2);
  assert.equal(state.stored.pending, null);
  assert.equal(state.stored.done.deploy, true);
  assert.equal(state.stored.links.Deploy, 'fake-1');
  assert.equal(state.builds, 1);
  assert.deepEqual(state.sends, ['fake-1']);
  assert.deepEqual(state.reads, Array(4).fill('fake-1'));
});
