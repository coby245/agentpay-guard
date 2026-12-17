// Tiny JSON-file store for audit log, daily spend, pending approvals and
// merchant invoices. Good enough for a local MVP; swap for a DB in production.
//
// Security properties (audit fixes, 2026-12-16):
//  * Fail closed: a corrupt/unreadable store file (other than "not created
//    yet") throws instead of silently resetting spentToday / redeemed
//    flags, so a damaged store refuses payments rather than forgetting caps.
//  * Atomic writes: write to a temp file in the same directory, fsync,
//    then rename over the target — a crash mid-write cannot truncate state.
//  * Synchronous read-modify-write helpers share an exclusive file lock
//    across processes that use the same data directory.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DATA_DIR = process.env.AGENTPAY_DATA_DIR
  ? path.resolve(process.env.AGENTPAY_DATA_DIR)
  : path.resolve(process.cwd(), 'data');

function file(name) {
  return path.join(DATA_DIR, name);
}

const lockPath = file('.store.lock');
const gatePath = file('.store.lock.gate');
const gatePrefix = '.store.lock.gate.';
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
const heldLocksKey = Symbol.for('agentpay.store.heldLocks');
const heldLocks = globalThis[heldLocksKey] ??= new Map();
const activeReservationsKey = Symbol.for('agentpay.store.activeReservations');
const activeReservations = globalThis[activeReservationsKey] ??= new Map();

function lockError(reason) {
  const error = new Error(`store lock ${reason}; refusing to operate (fail closed)`);
  error.statusCode = 503;
  return error;
}

function waitForLock(deadline) {
  const remaining = deadline - performance.now();
  if (remaining <= 0) throw lockError('acquisition timed out');
  Atomics.wait(sleepBuffer, 0, 0, Math.min(remaining, 1 + Math.random() * 4));
  if (performance.now() >= deadline) throw lockError('acquisition timed out');
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

const isTransientFsError = (error) =>
  error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'EBUSY';

function retryTransientFs(fn, attempts = 8) {
  for (let i = 0; ; i++) {
    try {
      return fn();
    } catch (error) {
      if (!isTransientFsError(error) || i + 1 >= attempts) throw error;
      Atomics.wait(sleepBuffer, 0, 0, 2 + i * 2);
    }
  }
}

function unlinkIfPresent(target) {
  try {
    retryTransientFs(() => fs.unlinkSync(target));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function cleanDeadGateMarkers() {
  let names;
  try {
    names = fs.readdirSync(DATA_DIR);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(gatePrefix)) continue;
    const pid = Number(name.slice(gatePrefix.length).split('.')[0]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fff_ffff) continue;
    if (!processExists(pid)) unlinkIfPresent(file(name));
  }
}

function gateIsStale(staleMs = 10_000) {
  const current = retryTransientFs(() => fs.statSync(gatePath, { bigint: true, throwIfNoEntry: false }));
  if (!current) return false;
  let owner;
  try {
    owner = JSON.parse(fs.readFileSync(gatePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || isTransientFsError(error)) return false;
    if (!(error instanceof SyntaxError)) throw error;
  }
  const { pid, createdAt } = owner ?? {};
  const validPid = Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fff_ffff;
  const validTime = Number.isFinite(createdAt) && createdAt > 0;
  return (validPid && !processExists(pid)) ||
    Date.now() - (validTime ? createdAt : Number(current.mtimeMs)) >= staleMs;
}

// Single O_EXCL gate file prevents symmetric multi-process livelock while
// serializing lock acquisition, file replacement, and lock deletion.
function withLockGate(fn, deadline) {
  for (;;) {
    let fd = null;
    try {
      fd = fs.openSync(gatePath, 'wx', 0o600);
    } catch (error) {
      if (error.code === 'EEXIST') {
        if (gateIsStale()) {
          unlinkIfPresent(gatePath);
          continue;
        }
      } else if (!isTransientFsError(error)) {
        throw error;
      }
    }
    if (fd !== null) {
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
      } finally {
        fs.closeSync(fd);
      }
      try {
        return fn();
      } finally {
        unlinkIfPresent(gatePath);
      }
    }
    waitForLock(deadline);
  }
}

function lockStat() {
  return retryTransientFs(() => fs.statSync(lockPath, { bigint: true, throwIfNoEntry: false }));
}

function ownsLock(identity) {
  const current = lockStat();
  return current?.dev === identity.dev && current.ino === identity.ino;
}

function lockIsStale(staleMs) {
  const current = lockStat();
  if (!current) return false;

  let owner;
  try {
    owner = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || isTransientFsError(error)) return false;
    if (!(error instanceof SyntaxError)) throw error;
  }
  const { pid, createdAt } = owner ?? {};
  const validPid = Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fff_ffff;
  const validTime = Number.isFinite(createdAt) && createdAt > 0;
  return (validPid && !processExists(pid)) ||
    Date.now() - (validTime ? createdAt : Number(current.mtimeMs)) >= staleMs;
}

function acquireLock(deadline, staleMs) {
  for (;;) {
    // A busy waiter does not need the gate while the owner is still current.
    if (lockStat() && !lockIsStale(staleMs)) {
      waitForLock(deadline);
      continue;
    }
    const lock = withLockGate(() => {
      let fd;
      try {
        fd = fs.openSync(lockPath, 'wx', 0o600);
      } catch (error) {
        if (isTransientFsError(error)) return null;
        if (error.code !== 'EEXIST') throw error;
        if (!lockIsStale(staleMs)) return null;
        cleanDeadGateMarkers();
        try {
          unlinkIfPresent(lockPath);
          fd = fs.openSync(lockPath, 'wx', 0o600);
        } catch (retryError) {
          if (retryError.code === 'EEXIST' || isTransientFsError(retryError)) return null;
          throw retryError;
        }
      }
      try {
        const identity = fs.fstatSync(fd, { bigint: true });
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
        return { fd, identity };
      } catch (error) {
        fs.closeSync(fd);
        unlinkIfPresent(lockPath);
        throw error;
      }
    }, deadline);
    if (lock) return lock;
    waitForLock(deadline);
  }
}

function runSync(fn) {
  const result = fn();
  if (typeof result?.then === 'function') throw new TypeError('store lock callback must be synchronous');
  return result;
}

/** Execute a synchronous callback under the shared store lock. */
export function withStoreLockSync(fn, { timeoutMs = 35_000, staleMs = 30_000 } = {}) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const key = fs.realpathSync.native(DATA_DIR);
  if (heldLocks.has(key)) return runSync(fn);

  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || !Number.isFinite(staleMs) || staleMs < 0) {
    throw new RangeError('store lock timeouts must be finite non-negative numbers');
  }
  const lock = acquireLock(performance.now() + timeoutMs, staleMs);
  heldLocks.set(key, { ...lock, timeoutMs });
  try {
    return runSync(fn);
  } finally {
    heldLocks.delete(key);
    let closed = false;
    try {
      withLockGate(() => {
        const stillOwns = ownsLock(lock.identity);
        fs.closeSync(lock.fd);
        closed = true;
        if (stillOwns) unlinkIfPresent(lockPath);
      }, performance.now() + timeoutMs);
    } finally {
      if (!closed) fs.closeSync(lock.fd);
    }
  }
}

export class StoreCorruptError extends Error {
  constructor(name, cause) {
    super(`store file ${name} is corrupt or unreadable (${cause?.message || cause}); refusing to operate (fail closed)`);
    this.name = 'StoreCorruptError';
    this.statusCode = 503;
  }
}

function readJson(name, fallback) {
  let text;
  try {
    text = retryTransientFs(() => fs.readFileSync(file(name), 'utf8'));
  } catch (err) {
    if (err?.code === 'ENOENT') return structuredClone(fallback);
    throw new StoreCorruptError(name, err);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new StoreCorruptError(name, err);
  }
}

function writeJson(name, json) {
  const target = file(name);
  const tmp = path.join(DATA_DIR, `.${name}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, json);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    retryTransientFs(() => fs.renameSync(tmp, target)); // atomic on the same filesystem
  } catch (error) {
    unlinkIfPresent(tmp);
    throw error;
  }
}

function writeStoreFiles(...entries) {
  const lock = heldLocks.get(fs.realpathSync.native(DATA_DIR));
  const serialized = entries.map(([name, value]) => [name, JSON.stringify(value, null, 2)]);
  withLockGate(() => {
    // A paused owner may resume after expiry. Its open descriptor identifies
    // the original file even if another process has since acquired the path.
    if (!ownsLock(lock.identity)) throw lockError('ownership expired before write');
    for (const [name, json] of serialized) writeJson(name, json);
  }, performance.now() + lock.timeoutMs);
}

function requireShape(name, value, ok) {
  if (!ok(value)) throw new StoreCorruptError(name, new Error('unexpected shape'));
  return value;
}
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const utcDate = () => new Date().toISOString().slice(0, 10);
const STROOPS_PER_XLM = 10_000_000n;

function expandPlainDecimal(value) {
  let raw;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return null;
    raw = String(value);
  } else if (typeof value === 'string') {
    raw = value.trim();
    if (!raw) return null;
  } else {
    return null;
  }
  const sci = raw.match(/^(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/);
  if (sci) {
    const [, whole, frac = '', expStr] = sci;
    const exp = Number(expStr);
    const digits = whole + frac;
    const point = whole.length + exp;
    if (point <= 0) raw = '0.' + '0'.repeat(-point) + digits;
    else if (point >= digits.length) raw = digits + '0'.repeat(point - digits.length);
    else raw = digits.slice(0, point) + '.' + digits.slice(point);
  }
  const m = raw.match(/^(\d+)(?:\.(\d+))?$/);
  if (!m) return null;
  const frac = (m[2] || '').replace(/0+$/, '');
  if (frac.length > 7) return null;
  return BigInt(m[1]) * STROOPS_PER_XLM + BigInt(frac.padEnd(7, '0'));
}

function stroopsToNumber(stroops) {
  const whole = stroops / STROOPS_PER_XLM;
  const frac = stroops % STROOPS_PER_XLM;
  return frac === 0n
    ? Number(whole)
    : Number(`${whole}.${String(frac).padStart(7, '0').replace(/0+$/, '')}`);
}

function readSpendStroops(date) {
  const state = requireShape('state.json', readJson('state.json', { date: '', spentTodayXLM: 0 }), isPlainObject);
  if (typeof state.spentTodayXLM !== 'number' || !Number.isFinite(state.spentTodayXLM) || state.spentTodayXLM < 0) {
    throw new StoreCorruptError('state.json', new Error('spentTodayXLM is not a non-negative number'));
  }
  let stroops;
  if (state.spentTodayStroops !== undefined) {
    if (typeof state.spentTodayStroops !== 'string' || !/^\d+$/.test(state.spentTodayStroops)) {
      throw new StoreCorruptError('state.json', new Error('spentTodayStroops is not a non-negative integer string'));
    }
    stroops = BigInt(state.spentTodayStroops);
  } else {
    stroops = expandPlainDecimal(state.spentTodayXLM);
    if (stroops === null) {
      throw new StoreCorruptError('state.json', new Error('spentTodayXLM exceeds 7-decimal stroop precision'));
    }
  }
  return state.date === date ? stroops : 0n;
}

export const store = {
  audit() {
    return requireShape('audit.json', readJson('audit.json', []), Array.isArray);
  },
  addAudit(entry) {
    return withStoreLockSync(() => {
      const log = this.audit();
      // Provenance label so judges never mistake an off-chain attempt, receipt
      // lookup, or simulation rejection for an on-chain event.
      const tag = String(entry.decision || entry.type || entry.purpose || '');
      const isOffChainCheck = /RECEIPT|CHECK|UNCERTAIN|MANUAL_REVIEW|EXPIRED_UNPAID|PAYMENT_REJECTED/i.test(tag);
      const provenance = entry.provenance || (
        isOffChainCheck ? 'OFF-CHAIN'
        : entry.txHash ? 'ON-CHAIN'
        : /BLOCKED|INJECTION/.test(entry.decision || '') ? 'SIMULATION'
        : 'OFF-CHAIN');
      const full = { id: crypto.randomUUID(), ts: new Date().toISOString(), provenance, ...entry };
      log.unshift(full);
      writeStoreFiles(['audit.json', log.slice(0, 200)]);
      return full;
    });
  },
  // Daily spend resets on UTC date change.
  spentToday() {
    return stroopsToNumber(readSpendStroops(utcDate()));
  },
  addSpend(amountXLM) {
    return withStoreLockSync(() => {
      const delta = expandPlainDecimal(amountXLM);
      if (delta === null) throw new RangeError('amountXLM must be a non-negative XLM amount with at most 7 decimals');
      const today = utcDate();
      const next = readSpendStroops(today) + delta;
      const nextXLM = stroopsToNumber(next);
      writeStoreFiles(['state.json', { date: today, spentTodayXLM: nextXLM, spentTodayStroops: String(next) }]);
      return nextXLM;
    });
  },
  /**
   * Atomically reserve amountXLM against today's daily cap BEFORE any
   * await (signing/submitting). Synchronous check-and-write, so two
   * concurrent payments cannot both pass the cap check. Returns
   * { ok, spentTodayXLM } — when ok is false nothing was reserved.
   * Call releaseSpend() if the payment then fails to submit.
   */
  reserveSpend(amountXLM, dailyCapXLM) {
    return withStoreLockSync(() => {
      const amount = expandPlainDecimal(amountXLM);
      const cap = expandPlainDecimal(dailyCapXLM);
      const today = utcDate();
      const spent = readSpendStroops(today);
      if (amount === null || amount <= 0n || cap === null || spent + amount > cap) {
        return { ok: false, spentTodayXLM: stroopsToNumber(spent) };
      }
      const next = spent + amount;
      const nextXLM = stroopsToNumber(next);
      writeStoreFiles(['state.json', { date: today, spentTodayXLM: nextXLM, spentTodayStroops: String(next) }]);
      const dirKey = fs.realpathSync.native(DATA_DIR);
      const list = activeReservations.get(dirKey) ?? [];
      list.push({ date: today, stroops: amount });
      activeReservations.set(dirKey, list);
      const res = { ok: true, spentTodayXLM: nextXLM };
      Object.defineProperty(res, 'reservedDate', { value: today, enumerable: false });
      return res;
    });
  },
  /** Roll back a reserveSpend() whose payment never submitted. */
  releaseSpend(amountXLM, opts) {
    return withStoreLockSync(() => {
      const delta = expandPlainDecimal(amountXLM);
      if (delta === null) throw new RangeError('amountXLM must be a non-negative XLM amount with at most 7 decimals');
      const today = utcDate();
      let targetDate = typeof opts === 'string' ? opts : opts?.reservedDate ?? null;
      const dirKey = fs.realpathSync.native(DATA_DIR);
      const list = activeReservations.get(dirKey);
      if (list?.length) {
        const idx = targetDate
          ? list.findIndex((r) => r.date === targetDate && r.stroops === delta)
          : list.findIndex((r) => r.stroops === delta);
        if (idx >= 0) {
          const [matched] = list.splice(idx, 1);
          targetDate ??= matched.date;
        }
      }
      targetDate ??= today;
      const spent = readSpendStroops(today);
      if (targetDate !== today) {
        // Never debit today's cap when rolling back a reservation taken on a prior UTC day.
        return stroopsToNumber(spent);
      }
      const next = spent > delta ? spent - delta : 0n;
      const nextXLM = stroopsToNumber(next);
      writeStoreFiles(['state.json', { date: today, spentTodayXLM: nextXLM, spentTodayStroops: String(next) }]);
      return nextXLM;
    });
  },
  policy(defaults) {
    const p = readJson('policy.json', defaults);
    if (p === null || p === undefined) return p;
    return requireShape('policy.json', p, isPlainObject);
  },
  savePolicy(policy) {
    withStoreLockSync(() => writeStoreFiles(['policy.json', policy]));
  },
  pending() {
    return requireShape('pending.json', readJson('pending.json', []), Array.isArray);
  },
  savePending(list) {
    withStoreLockSync(() => writeStoreFiles(['pending.json', list]));
  },
  /**
   * Atomically claim (remove + return) one pending approval, so two
   * concurrent approve calls cannot both execute the same payment.
   */
  claimPending(id) {
    return withStoreLockSync(() => {
      const list = this.pending();
      const item = list.find((p) => p.id === id);
      if (!item) return null;
      writeStoreFiles(['pending.json', list.filter((p) => p.id !== id)]);
      return item;
    });
  },
  settledHashes() {
    return requireShape('settled-hashes.json', readJson('settled-hashes.json', {}), isPlainObject);
  },
  settledHashOwner(txHash) {
    if (!txHash) return null;
    return this.settledHashes()[String(txHash).toLowerCase()] || null;
  },
  recordSettledHash(txHash, orderId) {
    return withStoreLockSync(() => {
      if (!txHash || !orderId) return;
      const key = String(txHash).toLowerCase();
      const map = this.settledHashes();
      if (!map[key]) {
        map[key] = orderId;
        writeStoreFiles(['settled-hashes.json', map]);
      }
    });
  },
  invoices() {
    return requireShape('invoices.json', readJson('invoices.json', {}), isPlainObject);
  },
  saveInvoices(map) {
    return withStoreLockSync(() => {
      const entries = Object.values(map || {});
      if (entries.length === 0) {
        // Explicit empty-store reset (e.g. test suite reset) clears hash index too.
        writeStoreFiles(['invoices.json', map], ['settled-hashes.json', {}]);
        return;
      }
      let hashes = null;
      let dirty = false;
      for (const inv of entries) {
        if (!inv?.id) continue;
        for (const h of [inv.payment?.txHash, inv.redeemedTxHash, inv.refund?.txHash]) {
          if (typeof h === 'string' && /^[a-f0-9]{64}$/i.test(h)) {
            const key = h.toLowerCase();
            hashes ??= this.settledHashes();
            if (!hashes[key]) {
              hashes[key] = inv.id;
              dirty = true;
            }
          }
        }
      }
      const writes = [['invoices.json', map]];
      if (dirty) writes.push(['settled-hashes.json', hashes]);
      writeStoreFiles(...writes);
    });
  },
  /** Read and update the latest invoice map as one synchronous operation. */
  updateInvoices(mutator) {
    return withStoreLockSync(() => {
      const lock = heldLocks.get(fs.realpathSync.native(DATA_DIR));
      if (lock.activeInvoices) {
        const snapshot = structuredClone(lock.activeInvoices);
        try {
          const result = runSync(() => mutator(lock.activeInvoices));
          this.saveInvoices(lock.activeInvoices);
          return result;
        } catch (error) {
          for (const k of Object.keys(lock.activeInvoices)) delete lock.activeInvoices[k];
          Object.assign(lock.activeInvoices, snapshot);
          throw error;
        }
      }
      const all = this.invoices();
      lock.activeInvoices = all;
      try {
        const result = runSync(() => mutator(all));
        this.saveInvoices(all);
        return result;
      } finally {
        lock.activeInvoices = null;
      }
    });
  },
};
