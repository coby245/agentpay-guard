// x402 agent client: pays the merchant's 402 invoice in USDC (exact scheme,
// Stellar testnet) — but only after the AgentPay Guard vault policy gate
// approves the payment against on-chain state (see policy-gate.mjs).
//
// Payer is the AGENT wallet (AGENT_SECRET from ../.env). The owner key is
// NOT read here and no longer lives in ../.env at all (../.env.owner only).
// The secret is never printed.
import dotenv from "dotenv";
import { x402Client, x402HTTPClient } from "@x402/fetch";
import { createEd25519Signer, getNetworkPassphrase } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { fileURLToPath } from "node:url";
import { NETWORK, ROUTE_PATH } from "./merchant.mjs";
import {
  gatePayment, confirmReservation, markReservationSubmitted, PolicyBlockedError,
  releaseReservation,
} from "./policy-gate.mjs";
import { readFileSync } from "node:fs";
import { assertUrlAndCommitmentMatch, fittingOffers, normalizeSponsoredPayloadFee, payHttp402FromVault } from "./vault-x402.mjs";

export function payOnceFromVault(options) {
  return payHttp402FromVault(options);
}

// Buyer mandate + canonical purchase commitment the gate verifies against
// (registered on the USDC vault; see ../deployment-usdc.json).
function loadMandate() {
  try {
    const d = JSON.parse(readFileSync(new URL("../deployment-usdc.json", import.meta.url), "utf8"));
    return d.demoMandate || null;
  } catch { return null; }
}

function loadLegacyEnvironment() {
  dotenv.config({ path: fileURLToPath(new URL("../.env", import.meta.url)), quiet: true });
}

export function createAgentClient(secret) {
  if (secret === undefined) {
    loadLegacyEnvironment();
    secret = process.env.AGENT_SECRET;
  }
  const rpcUrl = process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org";
  if (!secret) throw new Error("AGENT_SECRET missing in ../.env");
  const signer = createEd25519Signer(secret, NETWORK);
  const client = new x402Client().register(
    NETWORK,
    new ExactStellarScheme(signer, { url: rpcUrl }),
  );
  return { signer, client, httpClient: new x402HTTPClient(client) };
}

// One full x402 round-trip, policy-gated before signing.
// Throws PolicyBlockedError (nothing signed, no tx) if the vault policy
// rejects the payment. Returns { payer, unpaidStatus, paymentRequired,
// policy, headers, status, body, settle }.
export async function payOnce(baseUrl) {
  const mandate = loadMandate();
  if (!mandate?.commitment) throw new PolicyBlockedError(["no buyer commitment supplied"]);
  const target = new URL(ROUTE_PATH, baseUrl);
  if (target.username || target.password) throw new TypeError("Expected a payment URL without embedded credentials");
  assertUrlAndCommitmentMatch(target, mandate.commitment);
  const url = target.href;
  const { signer, client, httpClient } = createAgentClient();

  const request = { method: "GET", redirect: "error" };
  const firstTry = await fetch(url, request);
  if (firstTry.status !== 402) throw new Error(`Expected HTTP 402, received HTTP ${firstTry.status}`);
  const paymentRequired = httpClient.getPaymentRequiredResponse((name) => firstTry.headers.get(name));
  const { merchant: payTo, asset, amountBoundStroops } = mandate.commitment;
  const exact = paymentRequired.accepts.filter((offer) => offer?.scheme === "exact" && offer.network === NETWORK);
  const req = client.selectPaymentRequirements(paymentRequired.x402Version, fittingOffers(
    exact.length ? exact : paymentRequired.accepts, { payTo, asset, maxAtomic: BigInt(amountBoundStroops) },
  ));

  // Policy gate: check the exact requirement against the on-chain vault
  // policy BEFORE creating/signing any payment payload.
  const policy = await gatePayment({
    sourcePub: signer.address,
    amountStroops: BigInt(req.amount ?? req.maxAmountRequired),
    payTo: req.payTo,
    asset: req.asset,
    network: req.network,
    mandateId: mandate?.mandateId,
    commitment: mandate?.commitment,
  });

  let headers;
  try {
    const paymentPayload = normalizeSponsoredPayloadFee(
      await client.createPaymentPayload({ ...paymentRequired, accepts: [req] }), getNetworkPassphrase(NETWORK),
    );
    headers = httpClient.encodePaymentSignatureHeader(paymentPayload);
  } catch (e) {
    releaseReservation(policy.reservationId);
    throw e;
  }
  markReservationSubmitted(policy.reservationId);
  // The signature leaves this process here, so any later failure needs reconciliation.
  const uncertain = (error, settle = null) => Object.assign(
    new Error(`Payment outcome uncertain: ${error?.message || error}`, { cause: error }),
    { paymentUncertain: true, reservationId: policy.reservationId, receipt: settle },
  );
  let response;
  try { response = await fetch(url, { ...request, headers }); }
  catch (error) { throw uncertain(error); }
  let settle = null;
  try {
    settle = httpClient.getPaymentSettleResponse((name) => response.headers.get(name));
  } catch { /* no settle header on rejection */ }
  if (settle?.success === true && settle.network === NETWORK && /^[0-9a-f]{64}$/i.test(settle.transaction)) {
    confirmReservation(policy.reservationId);
  }
  let body;
  try { body = await response.text(); }
  catch (error) { throw uncertain(error, settle); }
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
  loadLegacyEnvironment();
  const base = process.env.X402_MERCHANT_URL || "http://localhost:4030";
  const r = await payOnce(base);
  console.log(`payer ${r.payer} (agent wallet, policy-gated by vault ${r.policy.contractId})`);
  console.log(`unpaid request -> HTTP ${r.unpaidStatus}`);
  console.log(`paid request   -> HTTP ${r.status} ${r.body}`);
  console.log("settlement:", JSON.stringify(r.settle, null, 2));
  if (r.status !== 200) process.exit(1);
}
