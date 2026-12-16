// x402 agent client: pays the merchant's 402 invoice in USDC (exact scheme, Stellar testnet).
// Payer key is read from ../.env (OWNER_SECRET — testnet wallet holding Circle testnet USDC).
// The secret is never printed.
import dotenv from "dotenv";
import { Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { x402Client, x402HTTPClient } from "@x402/fetch";
import { createEd25519Signer, getNetworkPassphrase } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { fileURLToPath } from "node:url";
import { NETWORK, ROUTE_PATH } from "./merchant.mjs";

dotenv.config({ path: fileURLToPath(new URL("../.env", import.meta.url)), quiet: true });

const RPC_URL = process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org";

export function createAgentClient(secret = process.env.OWNER_SECRET) {
  if (!secret) throw new Error("OWNER_SECRET missing in ../.env");
  const signer = createEd25519Signer(secret, NETWORK);
  const client = new x402Client().register(
    "stellar:*",
    new ExactStellarScheme(signer, { url: RPC_URL }),
  );
  return { signer, client, httpClient: new x402HTTPClient(client) };
}

// One full x402 round-trip. Returns { unpaidStatus, paymentRequired, headers, response, settle }.
export async function payOnce(baseUrl) {
  const url = new URL(ROUTE_PATH, baseUrl).toString();
  const { signer, client, httpClient } = createAgentClient();

  const firstTry = await fetch(url);
  const paymentRequired = httpClient.getPaymentRequiredResponse((name) => firstTry.headers.get(name));

  let paymentPayload = await client.createPaymentPayload(paymentRequired);
  // Fee = 1 stroop: facilitator sponsors/rebuilds settlement; avoids testnet facilitator limit issue
  // (per Stellar x402 quickstart).
  const networkPassphrase = getNetworkPassphrase(NETWORK);
  const tx = new Transaction(paymentPayload.payload.transaction, networkPassphrase);
  // stellar-sdk >=16: envelope is a union object; v1() accessor may not exist.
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
  const response = await fetch(url, { method: "GET", headers });
  const body = await response.text();
  let settle = null;
  try {
    settle = httpClient.getPaymentSettleResponse((name) => response.headers.get(name));
  } catch { /* no settle header on rejection */ }
  return { payer: signer.address, unpaidStatus: firstTry.status, paymentRequired, headers, status: response.status, body, settle };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const base = process.env.X402_MERCHANT_URL || "http://localhost:4030";
  const r = await payOnce(base);
  console.log(`payer ${r.payer}`);
  console.log(`unpaid request -> HTTP ${r.unpaidStatus}`);
  console.log(`paid request   -> HTTP ${r.status} ${r.body}`);
  console.log("settlement:", JSON.stringify(r.settle, null, 2));
  if (r.status !== 200) process.exit(1);
}
