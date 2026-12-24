// Unit tests for pure policy evaluation + audit accounting (no network).
// Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync, utimesSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  evaluatePolicy, parseAudit, approvedTodayFromEvents, approvedTodayFromAudit,
  reconcileReservations, acquireAuditLock,
} from "./policy-gate.mjs";
import { premiumSignalCommitment, computePurchaseCommitment } from "../sdk/purchase-commitment.mjs";

const USDC = 10_000_000n;
const MERCHANT = "GCQ4WP3EC5KDXNWZRRBXV4PYBR6TPOSMLRIREZXWFTYTKKSCQCESAW6Q";
const ASSET = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const policy = {
  token: ASSET,
  perTxCap: 5n * USDC,
  dailyCap: 10n * USDC,
  spentToday: 2n * USDC,
  remainingToday: 8n * USDC,
  balance: 8n * USDC,
  paused: false,
  merchantAllowed: true,
  merchantCap: 5n * USDC,
  merchantSpentToday: 2n * USDC,
};
const commitment = premiumSignalCommitment({
  merchant: MERCHANT, asset: ASSET,
  amountBoundStroops: String(1n * USDC), expiryLedger: 7_274_441,
  origin: "http://localhost:4030", path: "/api/premium-signal",
});
const mandate = {
  mandateId: "f194628df3c449befa910e5e93b556f64f0b1af725b12280ff8b4cd964e7be2b",
  merchant: MERCHANT,
  purposeHashHex: computePurchaseCommitment(commitment),
  maxAmount: 4n * USDC, spent: 0n,
  expiryLedger: 7_274_441, revoked: false, latestLedger: 6_300_000,
};
const req = (amountStroops, extra = {}) => ({
  amountStroops, payTo: MERCHANT, asset: ASSET, network: "stellar:testnet",
  mandate, commitment, payerBalance: 10n * USDC, ...extra,
});

test("small mandate-bound payment to allowlisted merchant is allowed", () => {
  assert.equal(evaluatePolicy(policy, req(100_000n)).allowed, true);
});

test("over per-tx cap is blocked", () => {
  const r = evaluatePolicy(policy, req(6n * USDC));
  assert.equal(r.allowed, false);
  assert.match(r.reasons.join(), /per-tx cap/);
});

test("non-allowlisted merchant / paused / wrong asset or network blocked", () => {
  assert.match(evaluatePolicy({ ...policy, merchantAllowed: false }, req(100_000n)).reasons.join(), /allowlist/);
  assert.equal(evaluatePolicy({ ...policy, paused: true }, req(100_000n)).allowed, false);
  assert.equal(evaluatePolicy(policy, req(100_000n, { asset: "CXXX" })).allowed, false);
  assert.equal(evaluatePolicy(policy, req(100_000n, { network: "stellar:pubnet" })).allowed, false);
});

test("no mandate or no commitment -> blocked (mandate-bound only)", () => {
  assert.match(evaluatePolicy(policy, req(100_000n, { mandate: null })).reasons.join(), /no buyer mandate/);
  assert.match(evaluatePolicy(policy, req(100_000n, { commitment: null })).reasons.join(), /no purchase commitment/);
});

test("tampered SKU/endpoint commitment does not match mandate", () => {
  const tampered = { ...commitment, sku: "premium-market-signal-pro", path: "/api/premium-plus" };
  const r = evaluatePolicy(policy, req(100_000n, { commitment: tampered }));
  assert.equal(r.allowed, false);
  assert.match(r.reasons.join(), /does not match mandate/);
});

test("amount above committed bound / mandate budget / revoked / expired blocked", () => {
  assert.match(evaluatePolicy(policy, req(2n * USDC)).reasons.join(), /committed bound/);
  const nearMax = { ...mandate, spent: 39n * USDC / 10n };
  assert.match(evaluatePolicy(policy, req(2_000_000n, { mandate: nearMax })).reasons.join(), /mandate budget/);
  assert.match(evaluatePolicy(policy, req(100_000n, { mandate: { ...mandate, revoked: true } })).reasons.join(), /revoked/);
  assert.match(evaluatePolicy(policy, req(100_000n, { mandate: { ...mandate, latestLedger: 7_274_441 } })).reasons.join(), /expired/);
});

test("payer wallet balance is checked, not vault balance", () => {
  const r = evaluatePolicy(policy, req(100_000n, { payerBalance: 50_000n }));
  assert.equal(r.allowed, false);
  assert.match(r.reasons.join(), /payer wallet balance/);
  assert.equal(evaluatePolicy({ ...policy, balance: 0n }, req(100_000n)).allowed, true);
});

test("daily accounting is multi-merchant; sub-cap is per-merchant", () => {
  const r = evaluatePolicy(policy, req(200_000n, {
    approvedTodayTotal: 79_900_000n, approvedTodayMerchant: 0n,
  }));
  assert.equal(r.allowed, false);
  assert.match(r.reasons.join(), /daily cap/);
  const r2 = evaluatePolicy(policy, req(200_000n, {
    approvedTodayTotal: 29_900_000n, approvedTodayMerchant: 29_900_000n,
  }));
  assert.equal(r2.allowed, false);
  assert.match(r2.reasons.join(), /sub-cap/);
});

test("audit accounting: reservations count, releases subtract, confirm not double", () => {
  const today = new Date().toISOString();
  const events = [
    { at: today, decision: "reserved", reservationId: "a", amountStroops: "1000000", payTo: MERCHANT },
    { at: today, decision: "confirmed", reservationId: "a" },
    { at: today, decision: "reserved", reservationId: "b", amountStroops: "2000000", payTo: "GOTHER" },
    { at: today, decision: "reserved", reservationId: "c", amountStroops: "4000000", payTo: MERCHANT },
    { at: today, decision: "released", reservationId: "c" },
    { at: today, decision: "blocked", amountStroops: "9000000", payTo: MERCHANT },
    { at: "2020-01-01T00:00:00Z", decision: "allowed", amountStroops: "5000000", payTo: MERCHANT },
  ];
  const sums = approvedTodayFromEvents(events, MERCHANT);
  assert.equal(sums.total, 3_000_000n);
  assert.equal(sums.merchant, 1_000_000n);
});

test("corrupt audit log fails closed", () => {
  assert.throws(() => parseAudit('{"ok":1}\nnot-json\n'), /corrupt.*fail closed/);
  const dir = mkdtempSync(join(tmpdir(), "apg-audit-"));
  const path = join(dir, "policy-audit.jsonl");
  writeFileSync(path, '{"at":"x","decision":"allowed"}\n{broken\n');
  assert.throws(() => approvedTodayFromAudit(MERCHANT, new Date(), path), /fail closed/);
});

// --- reservation recovery: expiry, reconciliation, lockfile ---

function auditFixture(lines) {
  const dir = mkdtempSync(join(tmpdir(), "apg-recovery-"));
  const path = join(dir, "policy-audit.jsonl");
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return path;
}

test("expired unconfirmed reservation stops counting; confirmed still counts", () => {
  const now = new Date();
  const past = new Date(now.getTime() - 60_000).toISOString();
  const future = new Date(now.getTime() + 60_000).toISOString();
  const events = [
    { at: now.toISOString(), decision: "reserved", reservationId: "dead", amountStroops: "4000000", payTo: MERCHANT, expiresAt: past },
    { at: now.toISOString(), decision: "reserved", reservationId: "live", amountStroops: "1000000", payTo: MERCHANT, expiresAt: future },
    { at: now.toISOString(), decision: "reserved", reservationId: "settled-late", amountStroops: "2000000", payTo: MERCHANT, expiresAt: past },
    { at: now.toISOString(), decision: "confirmed", reservationId: "settled-late" },
  ];
  const sums = approvedTodayFromEvents(events, MERCHANT, now);
  assert.equal(sums.total, 3_000_000n); // live 1 + settled-late 2, dead 4 excluded
});

test("startup reconciliation releases expired reservations once (restart)", () => {
  const now = new Date();
  const past = new Date(now.getTime() - 60_000).toISOString();
  const future = new Date(now.getTime() + 60_000).toISOString();
  const path = auditFixture([
    { at: now.toISOString(), decision: "reserved", reservationId: "dead", amountStroops: "4000000", payTo: MERCHANT, expiresAt: past },
    { at: now.toISOString(), decision: "reserved", reservationId: "live", amountStroops: "1000000", payTo: MERCHANT, expiresAt: future },
    { at: now.toISOString(), decision: "reserved", reservationId: "done", amountStroops: "2000000", payTo: MERCHANT, expiresAt: past },
    { at: now.toISOString(), decision: "confirmed", reservationId: "done" },
  ]);
  // Simulated restart: fresh reconcile over the on-disk audit log.
  assert.deepEqual(reconcileReservations(path, now), ["dead"]);
  assert.deepEqual(reconcileReservations(path, now), []); // idempotent
  const sums = approvedTodayFromAudit(MERCHANT, now, path);
  assert.equal(sums.total, 3_000_000n); // live 1 + done 2
  assert.match(
    // recovery is explicit in the audit trail
    JSON.stringify(parseAudit(readFileSync(path, "utf8"))),
    /reservation-expired-reconciled/,
  );
});


test("lockfile: second process blocked, stale lock stolen, release frees", async () => {
  const path = auditFixture([]);
  const release = await acquireAuditLock(path, { timeoutMs: 100 });
  await assert.rejects(
    acquireAuditLock(path, { timeoutMs: 120, pollMs: 10 }),
    /held by another process; refusing to gate/,
  );
  release();
  const release2 = await acquireAuditLock(path, { timeoutMs: 100 });
  release2();
  assert.equal(existsSync(`${path}.lock`), false);
  // Stale lock from a dead process is taken over.
  writeFileSync(`${path}.lock`, JSON.stringify({ pid: 999999 }) + "\n");
  const old = new Date(Date.now() - 10 * 60_000);
  utimesSync(`${path}.lock`, old, old);
  const release3 = await acquireAuditLock(path, { timeoutMs: 100, staleMs: 60_000 });
  release3();
  assert.equal(existsSync(`${path}.lock`), false);
});

test("a commitment for another network is blocked even when its hash matches the mandate", () => {
  const other = { ...commitment, network: "stellar:pubnet" };
  const r = evaluatePolicy(policy, req(100_000n, {
    commitment: other, mandate: { ...mandate, purposeHashHex: computePurchaseCommitment(other) },
  }));
  assert.match(r.reasons.join(), /commitment network/);
});
