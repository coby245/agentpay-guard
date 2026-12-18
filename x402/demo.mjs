// One-command demo:
//  1. Over-cap merchant ($6 > vault per-tx cap 5 USDC): policy gate refuses
//     to sign — no payment payload, no transaction.
//  2. Normal merchant ($0.01): gate approves against on-chain vault policy,
//     agent pays real USDC via x402, merchant returns the signal.
//  3. Replay of the exact same payment header is rejected by the facilitator.
import { createMerchantApp, ROUTE_PATH } from "./merchant.mjs";
import { fileURLToPath } from "node:url";
import { payOnce, payOnceFromVault } from "./agent.mjs";
import { PolicyBlockedError } from "./policy-gate.mjs";

async function withMerchant(opts, fn) {
  // Use the origin registered in the shipped buyer commitment.
  const server = createMerchantApp(opts).listen(4030, "127.0.0.1");
  await new Promise((resolve, reject) => server.once("listening", resolve).once("error", reject));
  try {
    return await fn("http://localhost:4030");
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

async function runLegacyDemo() {
  let blocked = false;
  await withMerchant({ price: "$6.00" }, async (base) => {
    console.log(`[1] over-cap merchant $6.00 at ${base}${ROUTE_PATH}`);
    try {
      await payOnce(base);
      console.log("    UNEXPECTED: payment was not blocked");
    } catch (e) {
      if (e instanceof PolicyBlockedError) {
        blocked = true;
        console.log(`    policy gate BLOCKED before signing: ${e.reasons.join("; ")}`);
        console.log("    no payment payload created, no transaction submitted");
      } else throw e;
    }
  });

  const r = await withMerchant({}, async (base) => {
    console.log(`\n[2] normal merchant $0.01 at ${base}${ROUTE_PATH}`);
    const res = await payOnce(base);
    console.log(`    unpaid request -> HTTP ${res.unpaidStatus} (402 expected)`);
    console.log(
      `    policy gate allowed: vault ${res.policy.contractId} per-tx cap ${res.policy.perTxCap} stroops, remaining today ${res.policy.remainingToday}`,
    );
    console.log(`    paid request   -> HTTP ${res.status}`);
    console.log(`    body: ${res.body}`);
    console.log(`    settlement: ${JSON.stringify(res.settle)}`);
    if (res.settle?.transaction) {
      console.log(`    explorer: https://stellar.expert/explorer/testnet/tx/${res.settle.transaction}`);
    }
    const replay = await fetch(new URL(ROUTE_PATH, base), { headers: res.headers });
    console.log(`\n[3] replay same payment header -> HTTP ${replay.status} (402/rejection expected)`);
    console.log(`    body: ${(await replay.text()).slice(0, 400)}`);
    return { ...res, replayStatus: replay.status };
  });

  const ok = blocked && r.unpaidStatus === 402 && r.status === 200 && r.replayStatus !== 200;
  console.log(`\nRESULT: ${ok ? "PASS" : "FAIL"}`);
  if (!ok) process.exitCode = 1;
}

// The merchant must already quote the amount and destination of the registered invoice.
export function runVaultDemo(options) {
  return payOnceFromVault(options);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "--vault") {
    const url = process.argv[3] || process.env.X402_VAULT_PAYMENT_URL;
    if (!url || !process.env.X402_MAX_AMOUNT_ATOMIC) {
      throw new Error("Set a payment URL and X402_MAX_AMOUNT_ATOMIC for --vault");
    }
    const result = await runVaultDemo({
      url,
      vaultContractId: process.env.X402_VAULT_CONTRACT_ID,
      agentSecret: process.env.AGENT_SECRET,
      invoiceId: process.env.X402_INVOICE_ID,
      rpcUrl: process.env.STELLAR_RPC_URL,
      maxAmountAtomic: process.env.X402_MAX_AMOUNT_ATOMIC,
    });
    // The payment header contains replayable authorization material.
    console.log(JSON.stringify({
      payer: result.payer,
      unpaidStatus: result.unpaidStatus,
      status: result.status,
      settle: result.settle,
    }, null, 2));
    if (result.status !== 200 || result.settle?.success !== true) process.exitCode = 1;
  } else {
    await runLegacyDemo();
  }
}
