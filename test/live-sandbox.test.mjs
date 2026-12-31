import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

// Exercise the inline confirmation loop with session storage and RPC under our control.
const html = readFileSync(new URL('../live/index.html', import.meta.url), 'utf8');
const source = html.slice(html.indexOf('async function trackConfirmation('), html.indexOf('async function submit('));
const maxTime = Math.floor(Date.now() / 1000) + 120;
const missing = { status: 'NOT_FOUND', latestLedgerCloseTime: maxTime - 120 };
const success = { status: 'SUCCESS' };

function sandbox(pending = null) {
  const stop = {};
  const panel = { replaceChildren() {}, querySelector: selector => selector === 'button' ? stop : {} };
  const session = { wallet: { funded: true, done: {}, links: {}, pending } };
  const sent = [];
  const server = {
    getTransaction: async () => sent.length ? success : missing,
    sendTransaction: async tx => { sent.push(tx); return { status: 'PENDING' }; },
  };
  let builds = 0;
  function reload() {
    const wallet = structuredClone(session.wallet);
    const makeTx = async () => {
      const hash = 'tx-' + ++builds;
      return { tx: { hash: () => hash, toXDR: () => hash, timeBounds: { maxTime }, sign() {} }, sim: {} };
    };
    const walletTx = runInNewContext(source + '\nwalletTx', {
      wallet, server, walletStatus: {}, txBase: '', network: 'test',
      saveWallet: () => { session.wallet = structuredClone(wallet); },
      renderWallet() {}, key() {}, hex: x => x, checkSimulation: x => x, sleep: async () => {},
      sdk: { rpc: { assembleTransaction: tx => ({ build: () => tx }) }, TransactionBuilder: { fromXDR: x => x } },
      $: id => id === 'walletWait' ? panel : { content: { cloneNode() {} } },
      performance, setTimeout, clearTimeout, setInterval, clearInterval,
    });
    return () => walletTx('deploy', 'Deploy', 'owner', makeTx);
  }
  return { server, session, sent, reload, stop: () => stop.onclick(), builds: () => builds };
}

test('Stop waiting before broadcast leaves Deploy ready after reload, even if the lookup answers late', async () => {
  const s = sandbox();
  const lookup = Promise.withResolvers();
  const getTransaction = s.server.getTransaction;
  s.server.getTransaction = () => lookup.promise;
  const first = s.reload()();
  await setImmediate();
  s.stop();
  await assert.rejects(first, /nothing was sent|not sent/i);
  assert.ok(!s.session.wallet.pending);
  s.server.getTransaction = getTransaction;
  await s.reload()();
  lookup.resolve(missing);
  await setImmediate();
  assert.equal(s.sent.length, 1);
  assert.equal(s.builds(), 2);
  assert.equal(s.session.wallet.done.deploy, true);
});

test('Stop during send saves the hash before broadcast and resume never resends it', async () => {
  const s = sandbox();
  const broadcast = Promise.withResolvers();
  s.server.sendTransaction = tx => {
    assert.equal(s.session.wallet.pending.hash, 'tx-1');
    s.sent.push(tx);
    return broadcast.promise;
  };
  const first = s.reload()();
  await setImmediate();
  s.stop();
  await assert.rejects(first, /same hash/i);
  broadcast.resolve({ status: 'PENDING' });
  let lookups = 0;
  s.server.getTransaction = async hash => {
    assert.equal(hash, 'tx-1');
    return ++lookups === 1 ? missing : success;
  };
  await s.reload()();
  assert.equal(s.sent.length, 1);
  assert.equal(s.builds(), 1);
  assert.equal(s.session.wallet.done.deploy, true);
});

test('a saved transaction of unknown origin is lookup-only through maxTime', async () => {
  const s = sandbox({ id: 'deploy', hash: 'old', xdr: 'old', maxTime });
  s.server.getTransaction = async () => ({ status: 'NOT_FOUND', latestLedgerCloseTime: String(maxTime) });
  await assert.rejects(s.reload()(), /confirmation|unconfirmed/i);
  assert.equal(s.sent.length, 0);
  assert.equal(s.builds(), 0);
  assert.equal(s.session.wallet.pending.hash, 'old');
});

test('only NOT_FOUND after ledger expiry frees the step, including expiry during polling', async () => {
  for (const delay of [0, 1]) {
    const s = sandbox({ id: 'deploy', hash: 'old', xdr: 'old', maxTime });
    let reads = 0;
    const getTransaction = s.server.getTransaction;
    s.server.getTransaction = async () => ++reads <= delay ? missing
      : { status: 'NOT_FOUND', latestLedgerCloseTime: String(maxTime + 1) };
    await assert.rejects(s.reload()(), /expired/i);
    assert.equal(reads, delay + 1);
    assert.equal(s.sent.length, 0);
    assert.ok(!s.session.wallet.pending);
    s.server.getTransaction = getTransaction;
    await s.reload()();
    assert.equal(s.session.wallet.done.deploy, true);
    assert.equal(s.sent.length, 1);
  }
});

test('a lookup failure, incomplete ledger time or pruned history keeps the old hash', async () => {
  for (const reply of [null, { status: 'NOT_FOUND' }, {
    status: 'NOT_FOUND', oldestLedgerCloseTime: maxTime + 1, latestLedgerCloseTime: maxTime + 500,
  }]) {
    const s = sandbox({ id: 'deploy', hash: 'old', xdr: 'old', maxTime });
    s.server.getTransaction = async () => {
      if (!reply) throw new Error('RPC unavailable');
      return reply;
    };
    await assert.rejects(s.reload()());
    assert.equal(s.session.wallet.pending.hash, 'old');
    assert.equal(s.sent.length, 0);
  }
});

function controls(wallet, sessionStorage = {}) {
  const ui = {};
  const start = html.indexOf('function saveWallet()');
  const end = html.indexOf("window.addEventListener('offline', updateWalletButtons)", start);
  const source = html.slice(start, end);
  const env = {
    wallet, sessionStorage, sessionKey: 'test', walletSaveFailed: false,
    walletButtons: ['fund', 'deploy', 'pay', 'refund'], walletStepper: [{}, {}, {}, {}],
    usesTypedXdr: true, canSignEntry: false, navigator: { onLine: true }, busy: false,
    activeWalletStep: undefined, failedWalletStep: undefined, setStage() {},
    $: id => ui[id] ??= {},
  };
  const actions = runInNewContext(source + '\n({ saveWallet, updateWalletButtons })', env);
  return { ...actions, ui };
}

test('resuming invoice A checks the saved payment before cancelling B', async () => {
  const start = html.indexOf('async function reviewSandbox(');
  const end = html.indexOf('walletButtons.forEach(', start);
  const wallet = { keys: {}, done: {}, pending: { id: 'settle', hash: 'saved-tx' } };
  let prompt;
  const review = runInNewContext(html.slice(start, end) + '\nreviewSandbox', {
    wallet, walletStatus: {}, sdk: { Keypair: { fromSecret: () => ({ publicKey: () => 'owner' }) } },
    confirmTestnet: (_, action, amount) => { prompt = action + ' ' + amount; return false; },
  });
  await review([2]);
  assert.match(prompt, /saved-tx.*Check the existing 1\.5 XLM payment.*cancel B.*No second payment/i);
  assert.doesNotMatch(prompt, /Pay invoice A|Pay 1\.5 XLM/i);
  wallet.pending = null;
  await review([2]);
  assert.match(prompt, /Pay invoice A.*Pay 1\.5 XLM/);
  wallet.done.settle = true;
  await review([2]);
  assert.match(prompt, /invoice A is already paid.*Payment already confirmed/);
});

test('a pending settlement can be checked without the signer, but a fresh payment cannot', () => {
  const state = { funded: true, done: { mandate: true }, pending: { id: 'settle' } };
  const c = controls(state);
  c.updateWalletButtons();
  assert.equal(c.ui.pay.disabled, false);
  assert.equal(c.ui.walletAutoBtn.disabled, false);
  state.pending = null;
  c.updateWalletButtons();
  assert.equal(c.ui.pay.disabled, true);
  assert.equal(c.ui.walletAutoBtn.disabled, true);
});

test('a failed session write pauses further steps until the same progress can be saved', () => {
  let snapshot;
  const storage = { setItem() { throw new Error('quota'); } };
  const c = controls({ funded: true, done: {} }, storage);
  assert.throws(c.saveWallet, /not saved.*tab open/i);
  c.updateWalletButtons();
  assert.equal(c.ui.walletRetrySave.hidden, false);
  assert.equal(c.ui.deploy.disabled, true);
  storage.setItem = (_, value) => { snapshot = JSON.parse(value); };
  c.saveWallet();
  c.updateWalletButtons();
  assert.equal(snapshot.funded, true);
  assert.equal(c.ui.walletRetrySave.hidden, true);
  assert.equal(c.ui.deploy.disabled, false);
});
