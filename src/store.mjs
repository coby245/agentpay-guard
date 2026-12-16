// Tiny JSON-file store for audit log, daily spend, pending approvals and
// merchant invoices. Good enough for a local MVP; swap for a DB in production.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DATA_DIR = process.env.AGENTPAY_DATA_DIR
  ? path.resolve(process.env.AGENTPAY_DATA_DIR)
  : path.resolve(process.cwd(), 'data');

function file(name) {
  return path.join(DATA_DIR, name);
}
function readJson(name, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file(name), 'utf8'));
  } catch {
    return structuredClone(fallback);
  }
}
function writeJson(name, value) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(file(name), JSON.stringify(value, null, 2));
}

export const store = {
  audit() {
    return readJson('audit.json', []);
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
    const s = readJson('state.json', { date: '', spentTodayXLM: 0 });
    const today = new Date().toISOString().slice(0, 10);
    return s.date === today ? Number(s.spentTodayXLM || 0) : 0;
  },
  addSpend(amountXLM) {
    const today = new Date().toISOString().slice(0, 10);
    const next = this.spentToday() + Number(amountXLM);
    writeJson('state.json', { date: today, spentTodayXLM: next });
    return next;
  },
  policy(defaults) {
    return readJson('policy.json', defaults);
  },
  savePolicy(policy) {
    writeJson('policy.json', policy);
  },
  pending() {
    return readJson('pending.json', []);
  },
  savePending(list) {
    writeJson('pending.json', list);
  },
  invoices() {
    return readJson('invoices.json', {});
  },
  saveInvoices(map) {
    writeJson('invoices.json', map);
  },
};
