// One-command demo: boots the x402 merchant, runs a happy-path USDC payment,
// then replays the exact same payment header to prove the facilitator rejects reuse.
import { createMerchantApp, ROUTE_PATH } from "./merchant.mjs";
import { payOnce } from "./agent.mjs";

const server = createMerchantApp().listen(0);
await new Promise((r) => server.once("listening", r));
const base = `http://localhost:${server.address().port}`;
console.log(`merchant up at ${base}${ROUTE_PATH}`);

try {
  const r = await payOnce(base);
  console.log(`\n[1] unpaid request  -> HTTP ${r.unpaidStatus} (402 expected)`);
  console.log(`[2] paid request    -> HTTP ${r.status}`);
  console.log(`    body: ${r.body}`);
  console.log(`    settlement: ${JSON.stringify(r.settle)}`);
  const txHash = r.settle?.transaction;
  if (txHash) console.log(`    explorer: https://stellar.expert/explorer/testnet/tx/${txHash}`);

  // Replay: same signed payment header again — auth entry already consumed on-chain.
  const replay = await fetch(new URL(ROUTE_PATH, base), { headers: r.headers });
  const replayBody = await replay.text();
  console.log(`\n[3] replay same payment header -> HTTP ${replay.status} (402/rejection expected)`);
  console.log(`    body: ${replayBody.slice(0, 400)}`);

  const ok = r.unpaidStatus === 402 && r.status === 200 && replay.status !== 200;
  console.log(`\nRESULT: ${ok ? "PASS" : "FAIL"}`);
  if (!ok) process.exitCode = 1;
} finally {
  server.close();
}
