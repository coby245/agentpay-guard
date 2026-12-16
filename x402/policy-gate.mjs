// Policy gate: before the agent signs any x402 payment, read the AgentPay
// Guard USDC vault policy ON-CHAIN (Soroban RPC simulation, no signing) and
// refuse to sign if the payment would break it.
//
// Honest architecture note: x402 "exact" on Stellar settles a SEP-41
// transfer(from,to,amount) authorised by the payer account. The vault is a
// contract without a custom-account __check_auth, so it cannot be the
// payer in the standard scheme/facilitator flow. This gate therefore
// enforces the vault's policy at signing time in the agent client; the
// settlement itself pays from the agent wallet and does NOT decrement the
// vault's on-chain spent_today. To keep the daily/sub-cap accounting
// honest, the gate adds today's already-approved x402 payments (from the
// local audit log) on top of the vault's on-chain spent_today.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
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

/** Sum of today's (UTC) gate-approved x402 payments to a merchant, stroops. */
export function approvedTodayFromAudit(merchant, now = new Date()) {
  if (!existsSync(AUDIT_PATH)) return 0n;
  const day = now.toISOString().slice(0, 10);
  let sum = 0n;
  for (const line of readFileSync(AUDIT_PATH, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e.decision === "allowed" && e.payTo === merchant && e.at?.startsWith(day)) {
        sum += BigInt(e.amountStroops);
      }
    } catch { /* skip corrupt audit line */ }
  }
  return sum;
}

/**
 * Pure policy evaluation. amountStroops: BigInt. Returns
 * { allowed, reasons[] } — every violated rule is listed.
 */
export function evaluatePolicy(policy, { amountStroops, payTo, asset, network, approvedToday = 0n }) {
  const reasons = [];
  if (network !== "stellar:testnet") reasons.push(`network ${network} is not stellar:testnet`);
  if (asset !== policy.token) reasons.push(`asset ${asset} is not the vault token ${policy.token}`);
  if (policy.paused) reasons.push("vault is paused");
  if (!policy.merchantAllowed) reasons.push(`merchant ${payTo} is not on the vault allowlist`);
  if (amountStroops <= 0n) reasons.push("amount must be positive");
  if (amountStroops > policy.perTxCap) {
    reasons.push(`amount ${amountStroops} exceeds per-tx cap ${policy.perTxCap}`);
  }
  const effectiveSpent = policy.spentToday + approvedToday;
  if (effectiveSpent + amountStroops > policy.dailyCap) {
    reasons.push(
      `daily cap exceeded: spent ${effectiveSpent} (vault ${policy.spentToday} + x402 today ${approvedToday}) + ${amountStroops} > ${policy.dailyCap}`,
    );
  }
  if (policy.merchantCap > 0n) {
    const merchantEffective = policy.merchantSpentToday + approvedToday;
    if (merchantEffective + amountStroops > policy.merchantCap) {
      reasons.push(
        `merchant sub-cap exceeded: spent ${merchantEffective} + ${amountStroops} > ${policy.merchantCap}`,
      );
    }
  }
  if (amountStroops > policy.balance) {
    reasons.push(`amount ${amountStroops} exceeds vault balance ${policy.balance}`);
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

/**
 * Gate one x402 payment requirement against the on-chain vault policy.
 * Appends an audit record either way; throws PolicyBlockedError if denied
 * (caller must not sign). Returns the policy snapshot when allowed.
 */
export async function gatePayment({ sourcePub, amountStroops, payTo, asset, network }) {
  const policy = await readVaultPolicy(sourcePub, payTo);
  const approvedToday = approvedTodayFromAudit(payTo);
  const { allowed, reasons } = evaluatePolicy(policy, {
    amountStroops: BigInt(amountStroops),
    payTo,
    asset,
    network,
    approvedToday,
  });
  appendFileSync(
    AUDIT_PATH,
    JSON.stringify({
      at: new Date().toISOString(),
      decision: allowed ? "allowed" : "blocked",
      amountStroops: String(amountStroops),
      payTo,
      asset,
      network,
      vault: VAULT_CONTRACT_ID,
      reasons,
    }) + "\n",
  );
  if (!allowed) throw new PolicyBlockedError(reasons);
  return policy;
}
