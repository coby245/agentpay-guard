// Tiny JSON-file store for audit log, daily spend, pending approvals and
// merchant invoices. Good enough for a local MVP; swap for a DB in production.
//
// Security properties (audit fixes, 2026-12-16):
//  * Fail closed: a corrupt/unreadable store file (other than "not created
//    yet") throws instead of silently resetting spentToday / redeemed
//    flags, so a damaged store refuses payments rather than forgetting caps.
//  * Atomic writes: write to a temp file in the same directory, fsync,
//    then rename over the target — a crash mid-write cannot truncate state.
//  * Synchronous read-modify-write helpers (reserveSpend, claimPending,
//    invoice claim in merchant.mjs) are atomic with respect to other async
//    work in this single process: no await happens between check and write.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DATA_DIR = process.env.AGENTPAY_DATA_DIR
  ? path.resolve(process.env.AGENTPAY_DATA_DIR)
  : path.resolve(process.cwd(), 'data');

function file(name) {
  return path.join(DATA_DIR, name);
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
    text = fs.readFileSync(file(name), 'utf8');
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

function writeJson(name, value) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const target = file(name);
  const tmp = path.join(DATA_DIR, `.${name}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(value, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, target); // atomic on the same filesystem
}

function requireShape(name, value, ok) {
  if (!ok(value)) throw new StoreCorruptError(name, new Error('unexpected shape'));
  return value;
}
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export const store = {
  audit() {
    return requireShape('audit.json', readJson('audit.json', []), Array.isArray);
  },
  addAudit(entry) {
    const log = this.audit();
    // Provenance label so judges never mistake an off-chain attempt or a
    // simulation rejection for an on-chain event.
    const provenance = entry.provenance || (
      entry.txHash ? 'ON-CHAIN'
      : /BLOCKED|INJECTION/.test(entry.decision || '') ? 'SIMULATION'
      : 'OFF-CHAIN');
    const full = { id: crypto.randomUUID(), ts: new Date().toISOString(), provenance, ...entry };
    log.unshift(full);
    writeJson('audit.json', log.slice(0, 200));
    return full;
  },
  // Daily spend resets on UTC date change.
  spentToday() {
    const s = requireShape('state.json', readJson('state.json', { date: '', spentTodayXLM: 0 }), isPlainObject);
    const spent = Number(s.spentTodayXLM);
    if (!Number.isFinite(spent) || spent < 0) {
      throw new StoreCorruptError('state.json', new Error('spentTodayXLM is not a non-negative number'));
    }
    const today = new Date().toISOString().slice(0, 10);
    return s.date === today ? spent : 0;
  },
  addSpend(amountXLM) {
    const today = new Date().toISOString().slice(0, 10);
    const next = this.spentToday() + Number(amountXLM);
    writeJson('state.json', { date: today, spentTodayXLM: next });
    return next;
  },
  /**
   * Atomically reserve amountXLM against today's daily cap BEFORE any
   * await (signing/submitting). Synchronous check-and-write, so two
   * concurrent payments cannot both pass the cap check. Returns
   * { ok, spentTodayXLM } — when ok is false nothing was reserved.
   * Call releaseSpend() if the payment then fails to submit.
   */
  reserveSpend(amountXLM, dailyCapXLM) {
    const amount = Number(amountXLM);
    const spent = this.spentToday();
    if (!Number.isFinite(amount) || amount <= 0 || spent + amount > Number(dailyCapXLM)) {
      return { ok: false, spentTodayXLM: spent };
    }
    const today = new Date().toISOString().slice(0, 10);
    const next = spent + amount;
    writeJson('state.json', { date: today, spentTodayXLM: next });
    return { ok: true, spentTodayXLM: next };
  },
  /** Roll back a reserveSpend() whose payment never submitted. */
  releaseSpend(amountXLM) {
    const today = new Date().toISOString().slice(0, 10);
    const next = Math.max(0, this.spentToday() - Number(amountXLM));
    writeJson('state.json', { date: today, spentTodayXLM: next });
    return next;
  },
  policy(defaults) {
    const p = readJson('policy.json', defaults);
    if (p === null || p === undefined) return p;
    return requireShape('policy.json', p, isPlainObject);
  },
  savePolicy(policy) {
    writeJson('policy.json', policy);
  },
  pending() {
    return requireShape('pending.json', readJson('pending.json', []), Array.isArray);
  },
  savePending(list) {
    writeJson('pending.json', list);
  },
  /**
   * Atomically claim (remove + return) one pending approval, so two
   * concurrent approve calls cannot both execute the same payment.
   */
  claimPending(id) {
    const list = this.pending();
    const item = list.find((p) => p.id === id);
    if (!item) return null;
    writeJson('pending.json', list.filter((p) => p.id !== id));
    return item;
  },
  invoices() {
    return requireShape('invoices.json', readJson('invoices.json', {}), isPlainObject);
  },
  saveInvoices(map) {
    writeJson('invoices.json', map);
  },
};
