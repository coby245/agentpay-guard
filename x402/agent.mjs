// x402 agent client: pays the merchant's 402 invoice in USDC (exact scheme,
// Stellar testnet) — but only after the AgentPay Guard vault policy gate
// approves the payment against on-chain state (see policy-gate.mjs).
//
// Payer is the AGENT wallet (AGENT_SECRET from ../.env). The owner key is
// NOT read here and no longer lives in ../.env at all (../.env.owner only).
// The secret is never printed.
import dotenv from "dotenv";
import { Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { x402Client, x402HTTPClient } from "@x402/fetch";
import { createEd25519Signer, getNetworkPassphrase } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { fileURLToPath } from "node:url";
import { NETWORK, ROUTE_PATH } from "./merchant.mjs";
import { gatePayment, confirmReservation, releaseReservation, reconcileReservations } from "./policy-gate.mjs";
import { readFileSync } from "node:fs";

// Buyer mandate + canonical purchase commitment the gate verifies against
// (registered on the USDC vault; see ../deployment-usdc.json).
function loadMandate() {
  try {
    const d = JSON.parse(readFileSync(new URL("../deployment-usdc.json", import.meta.url), "utf8"));
    return d.demoMandate || null;
  } catch { return null; }
}

dotenv.config({ path: fileURLToPath(new URL("../.env", import.meta.url)), quiet: true });

const RPC_URL = process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org";

export function createAgentClient(secret = process.env.AGENT_SECRET) {
  if (!secret) throw new Error("AGENT_SECRET missing in ../.env");
  const signer = createEd25519Signer(secret, NETWORK);
  const client = new x402Client().register(
    "stellar:*",
    new ExactStellarScheme(signer, { url: RPC_URL }),
  );
  return { signer, client, httpClient: new x402HTTPClient(client) };
}

// One full x402 round-trip, policy-gated before signing.
// Throws PolicyBlockedError (nothing signed, no tx) if the vault policy
// rejects the payment. Returns { payer, unpaidStatus, paymentRequired,
// policy, headers, status, body, settle }.
export async function payOnce(baseUrl) {
  // Startup reconciliation: release reservations a previous (crashed)
  // process left expired-but-unsettled before accounting new payments.
  reconcileReservations();
  const url = new URL(ROUTE_PATH, baseUrl).toString();
  const { signer, client, httpClient } = createAgentClient();

  const firstTry = await fetch(url);
  const paymentRequired = httpClient.getPaymentRequiredResponse((name) => firstTry.headers.get(name));
  const req = paymentRequired.accepts?.[0];
  if (!req) throw new Error("402 response carried no payment requirements");

  // Policy gate: check the exact requirement against the on-chain vault
  // policy BEFORE creating/signing any payment payload.
  const mandate = loadMandate();
  const policy = await gatePayment({
    sourcePub: signer.address,
    amountStroops: BigInt(req.amount ?? req.maxAmountRequired),
    payTo: req.payTo,
    asset: req.asset,
    network: req.network,
    mandateId: mandate?.mandateId,
    commitment: mandate?.commitment,
  });

  let paymentPayload;
  try {
    paymentPayload = await client.createPaymentPayload(paymentRequired);
  } catch (e) {
    releaseReservation(policy.reservationId);
    throw e;
  }
  // Fee = 1 stroop: facilitator sponsors/rebuilds settlement; avoids testnet
  // facilitator limit issue (per Stellar x402 quickstart).
  const networkPassphrase = getNetworkPassphrase(NETWORK);
  const tx = new Transaction(paymentPayload.payload.transaction, networkPassphrase);
  let sorobanData;
  try {
    const env = tx.toEnvelope();
    const v1 = typeof env.v1 === "function" ? env.v1() : env.v1;
    sorobanData = v1?.tx?.()?.ext?.()?.sorobanData?.();
  } catch { sorobanData = undefined; }
  if (sorobanData) {
    paymentPayload = {
      ...paymentPayload,
      payload: {
        ...paymentPayload.payload,
        transaction: TransactionBuilder.cloneFrom(tx, { fee: "1", sorobanData, networkPassphrase })
          .build()
          .toXDR(),
      },
    };
  }
  const headers = httpClient.encodePaymentSignatureHeader(paymentPayload);
  let response;
  try {
    response = await fetch(url, { method: "GET", headers });
  } catch (e) {
    releaseReservation(policy.reservationId);
    throw e;
  }
  if (response.status === 200) confirmReservation(policy.reservationId);
  else releaseReservation(policy.reservationId);
  const body = await response.text();
  let settle = null;
  try {
    settle = httpClient.getPaymentSettleResponse((name) => response.headers.get(name));
  } catch { /* no settle header on rejection */ }
  return {
    payer: signer.address,
    unpaidStatus: firstTry.status,
    paymentRequired,
    policy,
    headers,
    status: response.status,
    body,
    settle,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const base = process.env.X402_MERCHANT_URL || "http://localhost:4030";
  const r = await payOnce(base);
  console.log(`payer ${r.payer} (agent wallet, policy-gated by vault ${r.policy.contractId})`);
  console.log(`unpaid request -> HTTP ${r.unpaidStatus}`);
  console.log(`paid request   -> HTTP ${r.status} ${r.body}`);
  console.log("settlement:", JSON.stringify(r.settle, null, 2));
  if (r.status !== 200) process.exit(1);
}
