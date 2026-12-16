// One-time OWNER setup (testnet): give the agent wallet a USDC trustline
// and 1 testnet USDC so it can be the x402 payer. Reads OWNER_SECRET from
// ../.env.owner (owner-only file, never ../.env) and AGENT_SECRET from
// ../.env. Secrets are never printed. Not part of the demo path.
import dotenv from "dotenv";
import {
  Asset,
  Horizon,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { fileURLToPath } from "node:url";

dotenv.config({ path: fileURLToPath(new URL("../.env", import.meta.url)), quiet: true });
const ownerEnv = dotenv.config({
  path: fileURLToPath(new URL("../.env.owner", import.meta.url)),
  quiet: true,
}).parsed;
if (!process.env.AGENT_SECRET || !ownerEnv?.OWNER_SECRET) {
  throw new Error("need AGENT_SECRET in ../.env and OWNER_SECRET in ../.env.owner");
}
const agent = Keypair.fromSecret(process.env.AGENT_SECRET);
const owner = Keypair.fromSecret(ownerEnv.OWNER_SECRET);
const USDC = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");
const horizon = new Horizon.Server("https://horizon-testnet.stellar.org");

async function submit(keypair, op) {
  const account = await horizon.loadAccount(keypair.publicKey());
  const tx = new TransactionBuilder(account, {
    fee: "10000",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(op)
    .setTimeout(60)
    .build();
  tx.sign(keypair);
  return horizon.submitTransaction(tx);
}

const agentAccount = await horizon.loadAccount(agent.publicKey());
const hasTrustline = agentAccount.balances.some(
  (b) => b.asset_code === "USDC" && b.asset_issuer === USDC.issuer,
);
if (!hasTrustline) {
  const r = await submit(agent, Operation.changeTrust({ asset: USDC }));
  console.log(`agent USDC trustline set: ${r.hash}`);
} else console.log("agent USDC trustline already set");

const r = await submit(
  owner,
  Operation.payment({ destination: agent.publicKey(), asset: USDC, amount: "1" }),
);
console.log(`owner -> agent 1 USDC: ${r.hash}`);
