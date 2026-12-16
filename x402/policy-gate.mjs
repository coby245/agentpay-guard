// Policy gate (ADVISORY, client-side): before the agent signs any x402
// payment, read the AgentPay Guard USDC vault policy + buyer mandate
// ON-CHAIN (Soroban RPC simulation, no signing) and refuse to sign if the
// payment would break it.
//
// Honest architecture note: x402 "exact" on Stellar settles a SEP-41
// transfer(from,to,amount) authorised by the payer account. The vault is a
// contract without a custom-account __check_auth, so it cannot be the
// payer in the standard scheme/facilitator flow. This gate therefore
// enforces the vault's policy at signing time in the agent client; a
// compromised host that bypasses this client can still spend the agent
// wallet's own small USDC balance. Settlement does NOT decrement the
// vault's on-chain spent_today or mandate spent, so the gate adds today's
// gate-approved/reserved x402 payments (local audit log) on top of the
// on-chain figures — daily total across ALL merchants, sub-cap per
// merchant. Reservations are taken under an in-process mutex before
// signing and confirmed/released by the caller after settlement, so
// parallel payments cannot race past a cap. A corrupt audit log fails
// closed (gate refuses) instead of silently resetting the accounting.
// Reservations expire (default 10 min): if the process dies between
// reserve and confirm/release, startup reconciliation releases the
// expired reservation so caps are not wedged forever, and an expired
// unconfirmed reservation no longer counts toward caps. A lockfile
// next to the audit log serializes gate sections across processes.
import {
  appendFileSync, existsSync, readFileSync, openSync, closeSync,
  writeSync, unlinkSync, statSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  Contract,
  Networks,
  TransactionBuilder,
  BASE_FEE,
  nativeToScVal,
  rpc,
  scValToNative,
} from "@stellar/stellar-sdk";
import { computePurchaseCommitment } from "../sdk/purchase-commitment.mjs";

export const VAULT_CONTRACT_ID =
  process.env.X402_VAULT_CONTRACT_ID ||
  "CAF7RTARTHVYZLGNF2OQESPPDLVUZLEODFSZ6KBW24K5EML6TF7XPDC4"; // USDC vault, see ../deployment-usdc.json
const RPC_URL = process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org";
const AUDIT_PATH = fileURLToPath(new URL("./policy-audit.jsonl", import.meta.url));

const server = new rpc.Server(RPC_URL);

async function simulateView(sourcePub, contractId, method, args = []) {
  const account = await server.getAccount(sourcePub);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`${method} simulation failed: ${sim.error}`);
  }
  return scValToNative(sim.result.retval);
}

/** Read the full vault policy state from chain. Simulation only. */
export async function readVaultPolicy(sourcePub, merchant) {
  const merchantArg = nativeToScVal(merchant, { type: "address" });
  const [state, allowed, merchantCap, merchantSpentToday] = await Promise.all([
    simulateView(sourcePub, VAULT_CONTRACT_ID, "get_state"),
    simulateView(sourcePub, VAULT_CONTRACT_ID, "is_allowed", [merchantArg]),
    simulateView(sourcePub, VAULT_CONTRACT_ID, "get_merchant_cap", [merchantArg]),
    simulateView(sourcePub, VAULT_CONTRACT_ID, "get_merchant_spent_today", [merchantArg]),
  ]);
  return {
    contractId: VAULT_CONTRACT_ID,
    owner: state.owner,
    agent: state.agent,
    token: state.token,
    perTxCap: BigInt(state.per_tx_cap),
    dailyCap: BigInt(state.daily_cap),
    spentToday: BigInt(state.spent_today),
    remainingToday: BigInt(state.remaining_today),
    balance: BigInt(state.balance),
    paused: Boolean(state.paused),
    merchantAllowed: Boolean(allowed),
    merchantCap: BigInt(merchantCap),
    merchantSpentToday: BigInt(merchantSpentToday),
  };
}

/** Read a buyer mandate from the vault. Simulation only; null if unknown. */
export async function readMandate(sourcePub, mandateIdHex) {
  const raw = await simulateView(sourcePub, VAULT_CONTRACT_ID, "get_mandate", [
    nativeToScVal(Buffer.from(mandateIdHex, "hex"), { type: "bytes" }),
  ]);
  if (!raw) return null;
  const latest = await server.getLatestLedger();
  return {
    mandateId: mandateIdHex,
    merchant: raw.merchant,
    purposeHashHex: Buffer.from(raw.purpose_hash).toString("hex"),
    maxAmount: BigInt(raw.max_amount),
    spent: BigInt(raw.spent),
    expiryLedger: raw.expiry_ledger,
    revoked: Boolean(raw.revoked),
    latestLedger: latest.sequence,
  };
}

/** Payer's own token balance (the wallet that actually settles x402). */
export async function readPayerBalance(sourcePub, assetContractId) {
  const bal = await simulateView(sourcePub, assetContractId, "balance", [
    nativeToScVal(sourcePub, { type: "address" }),
  ]);
  return BigInt(bal);
}

// --- audit log accounting (fail-closed) ---------------------------------
// Events: reserved -> confirmed | released; blocked (no reservation);
// legacy "allowed" counts as confirmed. A reservation counts toward caps
// from the moment it is taken, so concurrent payments see each other.

export function parseAudit(text) {
  const events = [];
  for (const [i, line] of text.split("\n").entries()) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      throw new Error(`policy audit log corrupt at line ${i + 1}; refusing to gate (fail closed)`);
    }
  }
  return events;
}

/**
 * Today's (UTC) gate-approved x402 totals from audit events:
 * { total, merchant } in stroops. Reserved-but-unreleased and confirmed
 * payments count; released reservations are subtracted back out.
 */
export const RESERVATION_TTL_MS = Number(process.env.X402_RESERVATION_TTL_MS || 10 * 60 * 1000);

function reservationExpiryMs(e) {
  if (e.expiresAt) return Date.parse(e.expiresAt);
  // Legacy reservations (pre-expiry) expire TTL after they were taken.
  return Date.parse(e.at) + RESERVATION_TTL_MS;
}

export function approvedTodayFromEvents(events, merchant, now = new Date()) {
  const day = now.toISOString().slice(0, 10);
  const released = new Set(
    events.filter((e) => e.decision === "released" && e.reservationId)
      .map((e) => e.reservationId),
  );
  const confirmed = new Set(
    events.filter((e) => e.decision === "confirmed" && e.reservationId)
      .map((e) => e.reservationId),
  );
  let total = 0n;
  let merchantTotal = 0n;
  for (const e of events) {
    if (!e.at?.startsWith(day)) continue;
    if (e.decision !== "allowed" && e.decision !== "reserved" && e.decision !== "confirmed") continue;
    if (e.decision === "confirmed") continue; // its reservation already counted
    if (e.reservationId && released.has(e.reservationId)) continue;
    // Expired + never confirmed = abandoned (process died mid-payment):
    // stop counting it. Confirmed settlements count even if the
    // confirmation landed after the reservation expiry.
    if (e.decision === "reserved" && e.reservationId
        && !confirmed.has(e.reservationId)
        && reservationExpiryMs(e) <= now.getTime()) continue;
    const amt = BigInt(e.amountStroops);
    total += amt;
    if (e.payTo === merchant) merchantTotal += amt;
  }
  return { total, merchant: merchantTotal };
}

export function approvedTodayFromAudit(merchant, now = new Date(), auditPath = AUDIT_PATH) {
  if (!existsSync(auditPath)) return { total: 0n, merchant: 0n };
  return approvedTodayFromEvents(parseAudit(readFileSync(auditPath, "utf8")), merchant, now);
}

/**
 * Pure policy evaluation. amountStroops: BigInt. Returns
 * { allowed, reasons[] } — every violated rule is listed.
 * mandate: readMandate() result or null; commitment: purchase descriptor
 * (its hash must equal the mandate purpose_hash); payerBalance: BigInt
 * balance of the settling wallet (not the vault).
 */
export function evaluatePolicy(policy, {
  amountStroops, payTo, asset, network,
  approvedTodayTotal = 0n, approvedTodayMerchant = 0n,
  mandate = null, commitment = null, payerBalance = null,
}) {
  const reasons = [];
  if (network !== "stellar:testnet") reasons.push(`network ${network} is not stellar:testnet`);
  if (asset !== policy.token) reasons.push(`asset ${asset} is not the vault token ${policy.token}`);
  if (policy.paused) reasons.push("vault is paused");
  if (!policy.merchantAllowed) reasons.push(`merchant ${payTo} is not on the vault allowlist`);
  if (amountStroops <= 0n) reasons.push("amount must be positive");
  if (amountStroops > policy.perTxCap) {
    reasons.push(`amount ${amountStroops} exceeds per-tx cap ${policy.perTxCap}`);
  }
  const effectiveSpent = policy.spentToday + approvedTodayTotal;
  if (effectiveSpent + amountStroops > policy.dailyCap) {
    reasons.push(
      `daily cap exceeded: spent ${effectiveSpent} (vault ${policy.spentToday} + x402 today all merchants ${approvedTodayTotal}) + ${amountStroops} > ${policy.dailyCap}`,
    );
  }
  if (policy.merchantCap > 0n) {
    const merchantEffective = policy.merchantSpentToday + approvedTodayMerchant;
    if (merchantEffective + amountStroops > policy.merchantCap) {
      reasons.push(
        `merchant sub-cap exceeded: spent ${merchantEffective} + ${amountStroops} > ${policy.merchantCap}`,
      );
    }
  }
  if (payerBalance != null && amountStroops > payerBalance) {
    reasons.push(`amount ${amountStroops} exceeds payer wallet balance ${payerBalance}`);
  }
  // Buyer-mandate binding: the payment must be the purchase the buyer
  // mandated — same merchant, same canonical commitment, within the
  // mandate's remaining budget and expiry.
  if (!mandate) {
    reasons.push("no buyer mandate supplied; gate requires a mandate-bound purchase");
  } else {
    if (mandate.merchant !== payTo) {
      reasons.push(`mandate merchant ${mandate.merchant} != payTo ${payTo}`);
    }
    if (mandate.revoked) reasons.push("mandate is revoked");
    if (mandate.latestLedger != null && mandate.latestLedger >= mandate.expiryLedger) {
      reasons.push(`mandate expired at ledger ${mandate.expiryLedger} (now ${mandate.latestLedger})`);
    }
    if (mandate.spent + approvedTodayMerchant + amountStroops > mandate.maxAmount) {
      reasons.push(
        `mandate budget exceeded: spent ${mandate.spent} + x402 today ${approvedTodayMerchant} + ${amountStroops} > max ${mandate.maxAmount}`,
      );
    }
    if (!commitment) {
      reasons.push("no purchase commitment supplied; cannot verify mandated purchase");
    } else {
      let hash = null;
      try { hash = computePurchaseCommitment(commitment); }
      catch (e) { reasons.push(`invalid purchase commitment: ${e.message}`); }
      if (hash && hash !== mandate.purposeHashHex) {
        reasons.push("purchase commitment does not match mandate purpose_hash (different endpoint/SKU/asset/bound)");
      }
      if (commitment.amountBoundStroops != null
          && amountStroops > BigInt(commitment.amountBoundStroops)) {
        reasons.push(`amount ${amountStroops} exceeds committed bound ${commitment.amountBoundStroops}`);
      }
      if (commitment.merchant && commitment.merchant !== payTo) {
        reasons.push(`commitment merchant ${commitment.merchant} != payTo ${payTo}`);
      }
      if (commitment.asset && commitment.asset !== asset) {
        reasons.push(`commitment asset ${commitment.asset} != payment asset ${asset}`);
      }
    }
  }
  return { allowed: reasons.length === 0, reasons };
}

export class PolicyBlockedError extends Error {
  constructor(reasons) {
    super(`policy gate refused to sign: ${reasons.join("; ")}`);
    this.name = "PolicyBlockedError";
    this.reasons = reasons;
  }
}

// In-process mutex: gate evaluation + reservation append are atomic with
// respect to other gatePayment calls in this process.
let gateChain = Promise.resolve();
function withGateLock(fn) {
  const run = gateChain.then(fn, fn);
  gateChain = run.then(() => {}, () => {});
  return run;
}

function appendAudit(record, auditPath = AUDIT_PATH) {
  appendFileSync(auditPath, JSON.stringify({ at: new Date().toISOString(), ...record }) + "\n");
}

/**
 * Cross-process lockfile next to the audit log: the gate's
 * read-accounting -> evaluate -> append-reservation section must be
 * atomic not only within this process (mutex above) but against a
 * second agent process sharing the same audit log. Basic O_EXCL
 * lockfile with stale stealing: a lock older than staleMs is assumed
 * abandoned by a dead process and taken over.
 */
export async function acquireAuditLock(auditPath = AUDIT_PATH, {
  timeoutMs = 30_000, staleMs = 120_000, pollMs = 25,
} = {}) {
  const lockPath = `${auditPath}.lock`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx");
      writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }) + "\n");
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try { closeSync(fd); } catch {}
        try { unlinkSync(lockPath); } catch {}
      };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > staleMs) {
          unlinkSync(lockPath);
          continue;
        }
      } catch { continue; } // lock vanished; retry immediately
      if (Date.now() >= deadline) {
        throw new Error(`policy audit lock ${lockPath} held by another process; refusing to gate (fail closed)`);
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }
}

/**
 * Startup reconciliation: release every reservation that expired
 * without a confirm/release (process died between reserve and settle),
 * appending an explicit "released" event per reservation so the audit
 * trail shows the recovery. Idempotent; returns released ids.
 * Call once at startup and at the start of every gate section.
 */
export function reconcileReservations(auditPath = AUDIT_PATH, now = new Date()) {
  if (!existsSync(auditPath)) return [];
  const events = parseAudit(readFileSync(auditPath, "utf8")); // corrupt -> throw, fail closed
  const settled = new Set(
    events.filter((e) => (e.decision === "confirmed" || e.decision === "released") && e.reservationId)
      .map((e) => e.reservationId),
  );
  const releasedIds = [];
  for (const e of events) {
    if (e.decision !== "reserved" || !e.reservationId || settled.has(e.reservationId)) continue;
    if (reservationExpiryMs(e) > now.getTime()) continue;
    appendAudit({
      decision: "released", reservationId: e.reservationId,
      reason: "reservation-expired-reconciled",
    }, auditPath);
    settled.add(e.reservationId);
    releasedIds.push(e.reservationId);
  }
  return releasedIds;
}

/** Confirm a reservation after successful settlement (accounting only). */
export function confirmReservation(reservationId, auditPath = AUDIT_PATH) {
  if (reservationId) appendAudit({ decision: "confirmed", reservationId }, auditPath);
}

/** Release a reservation after a failed/abandoned settlement. */
export function releaseReservation(reservationId, auditPath = AUDIT_PATH) {
  if (reservationId) appendAudit({ decision: "released", reservationId }, auditPath);
}

/**
 * Gate one x402 payment requirement against on-chain vault policy +
 * buyer mandate. On allow, takes a reservation (counts toward caps
 * immediately) and returns { ...policy, reservationId, mandate };
 * caller MUST confirmReservation after settlement or releaseReservation
 * on failure. Throws PolicyBlockedError if denied (nothing signed).
 */
export async function gatePayment({
  sourcePub, amountStroops, payTo, asset, network,
  mandateId, commitment, auditPath = AUDIT_PATH,
}) {
  return withGateLock(async () => {
   const releaseLock = await acquireAuditLock(auditPath);
   try {
    // Recover reservations abandoned by a crashed/restarted process
    // before accounting, so expired holds never wedge the caps.
    reconcileReservations(auditPath);
    const [policy, mandate, payerBalance] = await Promise.all([
      readVaultPolicy(sourcePub, payTo),
      mandateId ? readMandate(sourcePub, mandateId) : Promise.resolve(null),
      readPayerBalance(sourcePub, asset),
    ]);
    // Throws on corrupt audit -> fail closed, no signing.
    const approved = approvedTodayFromAudit(payTo, new Date(), auditPath);
    const { allowed, reasons } = evaluatePolicy(policy, {
      amountStroops: BigInt(amountStroops),
      payTo, asset, network,
      approvedTodayTotal: approved.total,
      approvedTodayMerchant: approved.merchant,
      mandate, commitment, payerBalance,
    });
    const reservationId = allowed ? randomUUID() : null;
    appendAudit({
      decision: allowed ? "reserved" : "blocked",
      reservationId,
      ...(allowed
        ? { expiresAt: new Date(Date.now() + RESERVATION_TTL_MS).toISOString() }
        : {}),
      amountStroops: String(amountStroops),
      payTo, asset, network,
      vault: VAULT_CONTRACT_ID,
      mandateId: mandateId || null,
      reasons,
    }, auditPath);
    if (!allowed) throw new PolicyBlockedError(reasons);
    return { ...policy, reservationId, mandate };
   } finally {
    releaseLock();
   }
  });
}
