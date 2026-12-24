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
// merchant. Reservations are taken under a cross-process lock before
// signing and confirmed/released by the caller after settlement, so
// parallel payments cannot race past a cap. A corrupt audit log fails
// closed (gate refuses) instead of silently resetting the accounting.
// Unsubmitted reservations expire (default 10 min). Once the payment
// is sent, its reservation holds capacity until the outcome is known.
// A lock directory next to the audit log serializes journal updates.
import fs from "node:fs";
import { join } from "node:path";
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
// Events: reserved -> submitted -> confirmed | released; blocked (no reservation);
// legacy "allowed" counts as confirmed. A reservation counts toward caps
// from the moment it is taken, so concurrent payments see each other.

export function parseAudit(text) {
  if (!text) return [];
  const lines = text.split("\n");
  const trailing = lines.pop();
  if (trailing !== "") {
    throw new Error(`policy audit log corrupt at line ${lines.length + 1}; refusing to gate (fail closed)`);
  }
  return lines.map((line, i) => {
    try {
      const event = JSON.parse(line);
      if (!event || !Number.isFinite(Date.parse(event.at))) throw new Error();
      switch (event.decision) {
        case "reserved":
        case "allowed": {
          const amount = event.amountStroops;
          if (!(typeof amount === "string" && /^\d+$/.test(amount) || Number.isSafeInteger(amount)) ||
              BigInt(amount) <= 0n || typeof event.payTo !== "string" || !event.payTo ||
              (event.decision === "reserved" && !validReservationId(event.reservationId)) ||
              (event.expiresAt != null && !Number.isFinite(Date.parse(event.expiresAt)))) {
            throw new Error();
          }
          break;
        }
        case "released":
        case "confirmed":
        case "submitted":
          if (!validReservationId(event.reservationId)) throw new Error();
          break;
        case "blocked":
          break;
        default:
          throw new Error();
      }
      return event;
    } catch {
      throw new Error(`policy audit log corrupt at line ${i + 1}; refusing to gate (fail closed)`);
    }
  });
}

function validReservationId(value) {
  return typeof value === "string" && value.length > 0;
}

function readAudit(auditPath) {
  try {
    return parseAudit(fs.readFileSync(auditPath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

/**
 * Today's (UTC) gate-approved x402 totals from audit events:
 * { total, merchant } in stroops. Active reservations hold capacity across
 * midnight, and only unsubmitted reservations can expire. Settled totals
 * belong to the UTC day of the first confirmation.
 */
export const RESERVATION_TTL_MS = Number(process.env.X402_RESERVATION_TTL_MS || 10 * 60 * 1000);

function reservationExpiryMs(e) {
  if (e.expiresAt) return Date.parse(e.expiresAt);
  // Legacy reservations (pre-expiry) expire TTL after they were taken.
  return Date.parse(e.at) + RESERVATION_TTL_MS;
}

export function approvedTodayFromEvents(events, merchant, now = new Date()) {
  const { total, merchant: merchantTotal } = approvedTotals(events, merchant, now);
  return { total, merchant: merchantTotal };
}

function approvedTotals(events, merchant, now, mandateId = null) {
  const startOfDay = Date.parse(now.toISOString().slice(0, 10));
  const nowMs = now.getTime();
  const released = new Set();
  const submitted = new Set();
  const confirmed = new Map();
  for (const event of events) {
    const at = Date.parse(event.at);
    if (at > nowMs || !event.reservationId) continue;
    if (event.decision === "released") released.add(event.reservationId);
    if (event.decision === "submitted") submitted.add(event.reservationId);
    if (event.decision === "confirmed" && !confirmed.has(event.reservationId)) {
      confirmed.set(event.reservationId, at);
    }
  }
  let total = 0n;
  let merchantTotal = 0n;
  let mandateTotal = 0n;
  for (const event of events) {
    const at = Date.parse(event.at);
    if (at > nowMs) continue;
    let countsToday;
    if (event.decision === "allowed") {
      if (released.has(event.reservationId)) continue;
      countsToday = at >= startOfDay;
    } else if (event.decision === "reserved") {
      const confirmedAt = confirmed.get(event.reservationId);
      if (confirmedAt !== undefined) {
        countsToday = confirmedAt >= startOfDay;
      } else if (released.has(event.reservationId) ||
                 (!submitted.has(event.reservationId) && reservationExpiryMs(event) <= nowMs)) {
        continue;
      } else {
        countsToday = true;
      }
    } else {
      continue;
    }
    const amt = BigInt(event.amountStroops);
    if (countsToday) {
      total += amt;
      if (event.payTo === merchant) merchantTotal += amt;
    }
    // Older audit records without a mandate identifier still debit the
    // corresponding merchant's budget conservatively.
    if (mandateId && event.payTo === merchant &&
        (event.vault == null || event.vault === VAULT_CONTRACT_ID) &&
        (event.mandateId == null || String(event.mandateId).toLowerCase() === mandateId)) {
      mandateTotal += amt;
    }
  }
  return { total, merchant: merchantTotal, mandate: mandateTotal };
}

export function approvedTodayFromAudit(merchant, now = new Date(), auditPath = AUDIT_PATH) {
  return approvedTodayFromEvents(readAudit(auditPath), merchant, now);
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
  approvedMandateTotal = approvedTodayMerchant,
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
    if (mandate.spent + approvedMandateTotal + amountStroops > mandate.maxAmount) {
      reasons.push(
        `mandate budget exceeded: spent ${mandate.spent} + x402 ${approvedMandateTotal} + ${amountStroops} > max ${mandate.maxAmount}`,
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
      if (commitment.network && commitment.network !== network) {
        reasons.push(`commitment network ${commitment.network} != payment network ${network}`);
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

function appendAudit(record, auditPath = AUDIT_PATH) {
  fs.appendFileSync(auditPath, JSON.stringify({ at: new Date().toISOString(), ...record }) + "\n");
}

const lockSleep = new Int32Array(new SharedArrayBuffer(4));
const lockFsBusy = ({ code }) => code === "EPERM" || code === "EACCES" || code === "EBUSY";
const pathChanged = ({ code }) => ["ENOENT", "ENOTDIR", "EISDIR"].includes(code);

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") return true;
    throw error;
  }
}

function removeLockOwner(directory, owner) {
  // The handle was closed before publication. Removing this owner's unique
  // marker and then only an empty directory cannot remove a successor's lock.
  for (let attempt = 0; ; attempt++) {
    try {
      try {
        if (owner) fs.unlinkSync(join(directory, owner));
      } catch (error) {
        if (!pathChanged(error)) throw error;
      }
      fs.rmdirSync(directory);
      return;
    } catch (error) {
      if (pathChanged(error) || error.code === "ENOTEMPTY" || error.code === "EEXIST") return;
      if (!lockFsBusy(error) || attempt === 9) throw error;
      Atomics.wait(lockSleep, 0, 0, 2 * (attempt + 1));
    }
  }
}

function clearLegacyLock(lockPath, staleMs) {
  const info = fs.statSync(lockPath);
  if (!info.isFile() || Date.now() - info.mtimeMs <= staleMs) return;
  let owner;
  try {
    owner = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const pid = owner?.pid;
  if (Number.isInteger(pid) && pid > 0 && pid <= 0x7fff_ffff && processIsAlive(pid)) return;
  fs.unlinkSync(lockPath);
}

function tryAuditLock(lockPath, staleMs) {
  try {
    let owners;
    try {
      owners = fs.readdirSync(lockPath);
    } catch (error) {
      if (error.code === "ENOTDIR") {
        clearLegacyLock(lockPath, staleMs);
        return null;
      }
      if (error.code !== "ENOENT") throw error;
    }
    if (owners) {
      const match = owners.length === 1 && /^owner-(\d+)-[\da-f-]{36}$/.exec(owners[0]);
      if (match && !processIsAlive(Number(match[1]))) removeLockOwner(lockPath, owners[0]);
      else if (owners.length === 0) removeLockOwner(lockPath);
      return null;
    }

    // Publish a populated directory atomically. An empty lock directory left
    // by a crash during removal can be reclaimed with rmdir.
    const owner = `owner-${process.pid}-${randomUUID()}`;
    const staging = fs.mkdtempSync(`${lockPath}.${owner}.`);
    try {
      fs.writeFileSync(join(staging, owner), "", { flag: "wx" });
      fs.renameSync(staging, lockPath);
    } catch (error) {
      removeLockOwner(staging, owner);
      throw error;
    }
    let released = false;
    return () => {
      if (released) return;
      removeLockOwner(lockPath, owner);
      released = true;
    };
  } catch (error) {
    if (lockFsBusy(error) || pathChanged(error) || error.code === "ENOTEMPTY" || error.code === "EEXIST") {
      return null;
    }
    throw error;
  }
}

function lockPollDelay(lockPath, deadline, pollMs) {
  const remaining = deadline - performance.now();
  if (remaining <= 0) {
    throw new Error(`policy audit lock ${lockPath} held by another process; refusing to gate (fail closed)`);
  }
  return Math.min(remaining, pollMs);
}

/** Acquire the cross-process audit lock and return its synchronous release function. */
export async function acquireAuditLock(auditPath = AUDIT_PATH, {
  timeoutMs = 30_000, staleMs = 120_000, pollMs = 25,
} = {}) {
  const lockPath = `${auditPath}.lock`;
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const release = tryAuditLock(lockPath, staleMs);
    if (release) return release;
    await new Promise((resolve) => setTimeout(resolve, lockPollDelay(lockPath, deadline, pollMs)));
  }
}

function withAuditLock(auditPath, action) {
  const lockPath = `${auditPath}.lock`;
  const deadline = performance.now() + 30_000;
  for (;;) {
    const release = tryAuditLock(lockPath, 120_000);
    if (release) {
      try {
        return action();
      } finally {
        release();
      }
    }
    Atomics.wait(lockSleep, 0, 0, lockPollDelay(lockPath, deadline, 10));
  }
}

/**
 * Startup reconciliation: release expired reservations with no recorded dispatch,
 * appending an explicit "released" event per reservation so the audit
 * trail shows the recovery. Idempotent; returns released ids.
 * Call once at startup and at the start of every gate section.
 */
export function reconcileReservations(auditPath = AUDIT_PATH, now = new Date()) {
  return withAuditLock(auditPath, () => reconcileAudit(readAudit(auditPath), auditPath, now));
}

function reconcileAudit(events, auditPath, now) {
  const protectedIds = new Set(
    events.filter((e) => ["submitted", "confirmed", "released"].includes(e.decision) && e.reservationId)
      .map((e) => e.reservationId),
  );
  const releasedIds = [];
  for (const e of events) {
    if (e.decision !== "reserved" || !e.reservationId || protectedIds.has(e.reservationId)) continue;
    if (reservationExpiryMs(e) > now.getTime()) continue;
    appendAudit({
      at: now.toISOString(),
      decision: "released", reservationId: e.reservationId,
      reason: "reservation-expired-reconciled",
    }, auditPath);
    protectedIds.add(e.reservationId);
    releasedIds.push(e.reservationId);
  }
  return releasedIds;
}

/** Persist the dispatch before allowing a payment header to leave the client. */
export function markReservationSubmitted(reservationId, auditPath = AUDIT_PATH) {
  withAuditLock(auditPath, () => {
    const now = new Date();
    const events = readAudit(auditPath).filter((e) => e.reservationId === reservationId);
    if (events.length !== 1 || events[0].decision !== "reserved" ||
        reservationExpiryMs(events[0]) <= now.getTime()) {
      throw new Error("x402 payment reservation is no longer available for dispatch");
    }
    appendAudit({ at: now.toISOString(), decision: "submitted", reservationId }, auditPath);
  });
}

/** Confirm a reservation after successful settlement (accounting only). */
export function confirmReservation(reservationId, auditPath = AUDIT_PATH) {
  recordReservationOutcome("confirmed", reservationId, auditPath);
}

/** Release a reservation after a failed/abandoned settlement. */
export function releaseReservation(reservationId, auditPath = AUDIT_PATH) {
  recordReservationOutcome("released", reservationId, auditPath);
}

function recordReservationOutcome(decision, reservationId, auditPath) {
  if (!validReservationId(reservationId)) return;
  const at = new Date().toISOString();
  withAuditLock(auditPath, () => {
    readAudit(auditPath);
    appendAudit({ at, decision, reservationId }, auditPath);
  });
}

/**
 * Gate one x402 payment requirement against on-chain vault policy +
 * buyer mandate. On allow, takes a reservation (counts toward caps
 * immediately) and returns { ...policy, reservationId, mandate };
 * caller records dispatch with markReservationSubmitted and records the
 * confirmed outcome with confirmReservation or releaseReservation.
 * Throws PolicyBlockedError if denied (nothing signed).
 */
export async function gatePayment({
  sourcePub, amountStroops, payTo, asset, network,
  mandateId, commitment, auditPath = AUDIT_PATH,
}) {
  mandateId = mandateId?.toLowerCase();
  reconcileReservations(auditPath);
  const [policy, mandate, payerBalance] = await Promise.all([
    readVaultPolicy(sourcePub, payTo),
    mandateId ? readMandate(sourcePub, mandateId) : Promise.resolve(null),
    readPayerBalance(sourcePub, asset),
  ]);
  return withAuditLock(auditPath, () => {
    const events = readAudit(auditPath);
    const now = new Date();
    // Expired unsubmitted entries stop counting immediately and reconciliation
    // records their release in the same critical section.
    reconcileAudit(events, auditPath, now);
    const approved = approvedTotals(events, payTo, now, mandateId);
    const { allowed, reasons } = evaluatePolicy(policy, {
      amountStroops: BigInt(amountStroops),
      payTo, asset, network,
      approvedTodayTotal: approved.total,
      approvedTodayMerchant: approved.merchant,
      approvedMandateTotal: approved.mandate,
      mandate, commitment, payerBalance,
    });
    const reservationId = allowed ? randomUUID() : null;
    appendAudit({
      at: now.toISOString(),
      decision: allowed ? "reserved" : "blocked",
      reservationId,
      ...(allowed
        ? { expiresAt: new Date(now.getTime() + RESERVATION_TTL_MS).toISOString() }
        : {}),
      amountStroops: String(amountStroops),
      payTo, asset, network,
      vault: VAULT_CONTRACT_ID,
      mandateId: mandateId || null,
      reasons,
    }, auditPath);
    if (!allowed) throw new PolicyBlockedError(reasons);
    return { ...policy, reservationId, mandate };
  });
}
