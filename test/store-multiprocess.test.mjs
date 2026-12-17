import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const workerFile = fileURLToPath(import.meta.url);
const storeUrl = new URL('../src/store.mjs', import.meta.url);
const hash = (number) => number.toString(16).padStart(64, '0');
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function waitForFile(file) {
  const deadline = performance.now() + 8_000;
  while (!fs.existsSync(file)) {
    if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${file}`);
    Atomics.wait(sleepBuffer, 0, 0, 5);
  }
}

const actions = {
  reserve({ store }) {
    return Array.from({ length: 5 }, () => store.reserveSpend(0.5, 5.0).ok);
  },
  claim({ store }) {
    return store.claimPending('shared');
  },
  invoice({ store }, index) {
    const id = `invoice-${index}`;
    const receipt = store.updateInvoices((all) => {
      all[id] = { id, payment: { txHash: hash(index) } };
      return all[id];
    });
    store.recordSettledHash(hash(index + 100), id);
    store.recordSettledHash(hash(255).toUpperCase(), id);
    return receipt;
  },
  audit({ store }, index) {
    store.addAudit({ decision: 'PAYMENT_CHECK', worker: index });
    store.addSpend(1);
    store.releaseSpend(0.5);
    return index;
  },
  expire({ store, withStoreLockSync }) {
    const dir = process.env.AGENTPAY_DATA_DIR;
    try {
      withStoreLockSync(() => {
        fs.writeFileSync(path.join(dir, 'old-owner-ready'), '');
        waitForFile(path.join(dir, 'new-owner-ready'));
        store.addSpend(10);
      });
      assert.fail('The expired owner wrote to the store');
    } catch (error) {
      assert.match(error.message, /ownership expired before write.*fail closed/);
      fs.writeFileSync(path.join(dir, 'old-owner-finished'), '');
      return error.statusCode;
    }
  },
  crash({ withStoreLockSync }) {
    withStoreLockSync(() => process.exit(0));
  },
};

async function runWorker() {
  const api = await import(storeUrl);
  const [action, index] = process.argv.slice(3);
  const start = once(process, 'message');
  process.send({ ready: true });
  await start;
  process.send({ result: actions[action](api, Number(index)) }, (error) => {
    if (error) throw error;
    process.disconnect();
  });
}

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentpay-store-'));
  const previous = process.env.AGENTPAY_DATA_DIR;
  process.env.AGENTPAY_DATA_DIR = dir;
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  try {
    const url = new URL(storeUrl);
    url.searchParams.set('dataDir', dir);
    return { dir, ...await import(url) };
  } finally {
    if (previous === undefined) delete process.env.AGENTPAY_DATA_DIR;
    else process.env.AGENTPAY_DATA_DIR = previous;
  }
}

function createWorker(t, dir, action, index = 0) {
  const child = fork(workerFile, ['--store-worker', action, String(index)], {
    env: { ...process.env, AGENTPAY_DATA_DIR: dir },
    execArgv: [],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  let result;
  child.on('message', (message) => { if ('result' in message) result = message.result; });
  const done = once(child, 'close').then(([code, signal]) => {
    assert.equal(code, 0, `Worker ${action}/${index} exited with ${code ?? signal}`);
    return result;
  });
  // A failed child may exit before the test finishes waiting for all peers.
  done.catch(() => {});
  const ready = Promise.race([
    once(child, 'message').then(([message]) => assert.deepEqual(message, { ready: true })),
    done.then(() => assert.fail(`Worker ${action}/${index} exited before the barrier`)),
  ]);
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await done.catch(() => {});
    }
  });
  return { child, ready, done, start: () => child.send('start') };
}

async function runWorkers(t, dir, action, count) {
  const workers = Array.from({ length: count }, (_, index) => createWorker(t, dir, action, index));
  try {
    await Promise.all(workers.map(({ ready }) => ready));
    for (const worker of workers) worker.start();
    return await Promise.all(workers.map(({ done }) => done));
  } finally {
    await Promise.allSettled(workers.map(async ({ child, done }) => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await done.catch(() => {});
    }));
  }
}

if (process.argv[2] === '--store-worker') {
  await runWorker();
} else {
  const options = { timeout: 25_000 };

  test('eight processes reserve exactly 5 XLM across forty attempts', options, async (t) => {
    const { dir, store } = await setup(t);
    const results = (await runWorkers(t, dir, 'reserve', 8)).flat();
    assert.equal(results.length, 40);
    assert.equal(results.filter((ok) => ok === true).length, 10);
    assert.equal(results.filter((ok) => ok === false).length, 30);
    assert.equal(store.spentToday(), 5.0);
  });

  test('six processes can claim the shared approval only once', options, async (t) => {
    const { dir, store } = await setup(t);
    const pending = { id: 'shared', amountXLM: 0.5 };
    store.savePending([pending, { id: 'other' }]);
    const results = await runWorkers(t, dir, 'claim', 6);
    assert.deepEqual(results.filter((result) => result !== null), [pending]);
    assert.equal(results.filter((result) => result === null).length, 5);
    assert.deepEqual(store.pending(), [{ id: 'other' }]);
  });

  test('six invoice writers retain every invoice and transaction hash', options, async (t) => {
    const { dir, store } = await setup(t);
    const receipts = await runWorkers(t, dir, 'invoice', 6);
    assert.deepEqual(store.invoices(), Object.fromEntries(receipts.map((receipt) => [receipt.id, receipt])));
    for (let index = 0; index < receipts.length; index++) {
      assert.equal(store.settledHashOwner(hash(index)), `invoice-${index}`);
      assert.equal(store.settledHashOwner(hash(index + 100)), `invoice-${index}`);
    }
    const sharedHash = hash(255);
    const owner = store.settledHashOwner(sharedHash);
    assert.ok(receipts.some(({ id }) => id === owner));
    store.recordSettledHash(sharedHash.toUpperCase(), 'replacement');
    assert.equal(store.settledHashOwner(sharedHash), owner);
    assert.equal(Object.keys(store.settledHashes()).length, 13);
  });

  test('recovers an abandoned lock and a gate marker from a nonexistent PID', options, async (t) => {
    const { dir, store } = await setup(t);
    const lock = path.join(dir, '.store.lock');
    const marker = path.join(dir, '.store.lock.gate.99999999.abandoned');
    fs.writeFileSync(lock, JSON.stringify({ pid: 99999999, createdAt: Date.now() }));
    fs.writeFileSync(marker, '');
    assert.deepEqual(await runWorkers(t, dir, 'audit', 6), [0, 1, 2, 3, 4, 5]);
    assert.deepEqual(store.audit().map(({ worker }) => worker).sort(), [0, 1, 2, 3, 4, 5]);
    assert.equal(store.spentToday(), 3);
    assert.equal(fs.existsSync(lock), false);
    assert.equal(fs.existsSync(marker), false);
  });

  test('recovers a fresh lock left by an actual process exit', options, async (t) => {
    const { dir, store } = await setup(t);
    const worker = createWorker(t, dir, 'crash');
    await worker.ready;
    worker.start();
    await worker.done;
    const lock = path.join(dir, '.store.lock');
    assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, worker.child.pid);
    assert.equal(store.addSpend(1), 1);
    assert.equal(fs.existsSync(lock), false);
  });

  test('nested store calls reuse the lock and release it when a callback throws', options, async (t) => {
    const { dir, store, withStoreLockSync } = await setup(t);
    const lock = path.join(dir, '.store.lock');
    assert.equal(withStoreLockSync(() => {
      const original = fs.readFileSync(lock, 'utf8');
      const { pid, createdAt } = JSON.parse(original);
      assert.equal(pid, process.pid);
      assert.ok(Number.isFinite(createdAt));
      const result = withStoreLockSync(() => store.updateInvoices((all) => {
        store.savePolicy({ dailyCapXLM: 5 });
        store.savePending([{ id: 'nested' }]);
        all.nested = { id: 'nested' };
        return 'saved';
      }), { timeoutMs: 0 });
      assert.equal(fs.readFileSync(lock, 'utf8'), original);
      return result;
    }), 'saved');
    assert.throws(() => store.updateInvoices((all) => {
      all.unwritten = { id: 'unwritten' };
      throw new Error('callback failed');
    }), /callback failed/);
    assert.equal(fs.existsSync(lock), false);
    assert.deepEqual(store.invoices(), { nested: { id: 'nested' } });
    assert.deepEqual(store.policy(null), { dailyCapXLM: 5 });
    assert.equal(store.claimPending('nested').id, 'nested');
  });

  test('a fresh lock held by a live PID times out without changing state', options, async (t) => {
    const { dir, store, withStoreLockSync } = await setup(t);
    const lock = path.join(dir, '.store.lock');
    const original = JSON.stringify({ pid: process.pid, createdAt: Date.now() });
    fs.writeFileSync(lock, original);
    assert.throws(() => withStoreLockSync(() => store.addSpend(1), { timeoutMs: 35 }), {
      message: /store lock acquisition timed out.*fail closed/,
      statusCode: 503,
    });
    assert.equal(store.spentToday(), 0);
    assert.equal(fs.readFileSync(lock, 'utf8'), original);
  });

  test('expiry fences the former live owner from writing or deleting its replacement lock', options, async (t) => {
    const { dir, store, withStoreLockSync } = await setup(t);
    const worker = createWorker(t, dir, 'expire');
    await worker.ready;
    worker.start();
    waitForFile(path.join(dir, 'old-owner-ready'));
    withStoreLockSync(() => {
      const lock = path.join(dir, '.store.lock');
      assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, process.pid);
      fs.writeFileSync(path.join(dir, 'new-owner-ready'), '');
      waitForFile(path.join(dir, 'old-owner-finished'));
      assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, process.pid);
      assert.equal(store.addSpend(1), 1);
    }, { staleMs: 5 });
    assert.equal(await worker.done, 503);
    assert.equal(store.spentToday(), 1);
  });

  test('corrupt state fails closed and the failed operation releases the lock', options, async (t) => {
    const { dir, store, StoreCorruptError } = await setup(t);
    const state = path.join(dir, 'state.json');
    const corrupt = '{broken';
    fs.writeFileSync(state, corrupt);
    for (const attempt of [() => store.spentToday(), () => store.reserveSpend(0.5, 5)]) {
      assert.throws(attempt, (error) => error instanceof StoreCorruptError
        && error.statusCode === 503 && /state\.json.*fail closed/.test(error.message));
    }
    assert.equal(fs.readFileSync(state, 'utf8'), corrupt);
    assert.equal(fs.existsSync(path.join(dir, '.store.lock')), false);
  });

  test('exact stroops math prevents 1-stroop large-cap drift, accepts 0.1+0.2=0.3, and rejects null spentTodayXLM', options, async (t) => {
    const { dir, store, StoreCorruptError } = await setup(t);
    // Exact decimal 0.1 + 0.2 === 0.3
    assert.deepEqual(store.reserveSpend(0.1, 0.3), { ok: true, spentTodayXLM: 0.1 });
    assert.deepEqual(store.reserveSpend(0.2, 0.3), { ok: true, spentTodayXLM: 0.3 });
    assert.deepEqual(store.reserveSpend(0.0000001, 0.3), { ok: false, spentTodayXLM: 0.3 });
    store.releaseSpend(0.3);
    assert.equal(store.spentToday(), 0);

    // Exact 1-stroop cap enforcement at 2,000,000,000 XLM
    assert.deepEqual(store.reserveSpend(2_000_000_000, 2_000_000_000), { ok: true, spentTodayXLM: 2_000_000_000 });
    assert.deepEqual(store.reserveSpend(0.0000001, 2_000_000_000), { ok: false, spentTodayXLM: 2_000_000_000 });

    // Nested updateInvoices preserves both inner and outer invoice mutations
    const txInner = hash(701);
    store.updateInvoices((outer) => {
      outer.base = { id: 'base' };
      store.updateInvoices((inner) => {
        inner.inner = { id: 'inner', payment: { txHash: txInner } };
        return inner.inner;
      });
      assert.ok(store.invoices().inner);
      outer.outer = { id: 'outer' };
    });
    assert.deepEqual(Object.keys(store.invoices()).sort(), ['base', 'inner', 'outer']);
    assert.equal(store.settledHashOwner(txInner), 'inner');

    // spentTodayXLM: null must fail closed (StoreCorruptError), never coerce to 0
    const today = new Date().toISOString().slice(0, 10);
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ date: today, spentTodayXLM: null }));
    assert.throws(() => store.reserveSpend(1, 1), (err) => err instanceof StoreCorruptError && err.statusCode === 503);
  });
}
