# AgentPay Guard v6.6 | Submission draft

AgentPay Guard lets developers authorize agents to buy a specific metered API product on Stellar. The buyer approves a canonical purchase commitment covering the SKU and URL query. A Soroban vault enforces the merchant, invoice and cumulative budget, holds the asset, and authorizes sponsored x402 transfers. [Commitment specification](purchase-commitment.md)

## Judge Quick-Start (60 Seconds · Zero Wallet Extension Required)

1. **Fastest · Judge Cockpit (~60s).** Open the [Live Judge Cockpit (GitHub Pages)](https://coby245.github.io/agentpay-guard/) or open `AgentPay-Guard-v6.6.html` directly from disk ([download 1-file HTML](https://coby245.github.io/agentpay-guard/AgentPay-Guard-v6.6.html)); from a source checkout, run `npm run live` and open `http://127.0.0.1:4021/`. Click **Run Full 31-Check Judge Verification**. In **Tamper Playground**, keep **1.5 XLM** and switch to `?tier=pro` to inspect the changed commitment and click **Simulate Order on Stellar Testnet** to check for `MandateMismatch (#16)`. Switch XLM to USDC to see the pre-sign rejection. [Live Judge Cockpit](https://coby245.github.io/agentpay-guard/) · [Local Web App](http://127.0.0.1:4021/) · [Standalone instructions](../README.md#try-v66)
2. **CLI · One command.** After `npm run setup:all` on Node.js 22.12 or newer, run `npm run judge` from the repository root. Use `npm run --silent judge -- --json` for the scorecard or `npm run --silent judge -- --offline --json` for local checks with recorded evidence. [Judge CLI](../scripts/judge.mjs)
3. **Go deeper · Wallet (~80–95s live Testnet) or MCP (instant).** Choose **Run Full Live Sandbox Automatically (Steps 1→4)** in the **Browser Test Wallet** to run a live 14-transaction Testnet purchase, cancellation and refund (~80–95s). Or choose **Inspect 5-Tool Agent Flow** to follow catalog discovery, mandate inspection, purchase eligibility, guarded checkout and receipt verification immediately. [MCP guide](../mcp/README.md) · [Video guide](demo-v6.md)

The Cockpit checks one live vault, three same-price orders, five lifecycle proofs, ten Soroban drills and twelve modeled Chaos faults. The offline file can verify hashes and run the **12 local Chaos checks**. The other **19 checks require Testnet RPC**. Copy the scorecard to preserve the observed result. [Evidence boundaries](SECURITY.md#v66-judge-cockpit-verification-boundaries)

## Recorded proof on Stellar Testnet

v6.6 uses the same 28,638-byte WASM already deployed on the XLM and Circle Testnet USDC vaults, SHA-256 `11843f097042ea78de56fba3d76a2b0386a3bdf4687e67fa37636184c0712aba`. The frozen v6.4 capture records **38/38** checks. [XLM vault](https://stellar.expert/explorer/testnet/contract/CAFAXY4KCV6KXLEMDQ2B7AY62SY4ZGW7ANBHS3NA42HFDYUXL4RI5ZC4) · [Circle USDC vault](https://stellar.expert/explorer/testnet/contract/CA7BE5CFSKLIS72TSY4QMGOZCU275Z64BQSERZGJVOY2WQDK722GKZJ5) · [Evidence JSON](evidence-v64-flagship.json)

| What to verify | Recorded outcome |
| --- | --- |
| Three orders, same price | At ledger **6282076**, unsigned simulations accepted the original **1.5 XLM** invoice and blocked each same-price query and SKU substitution with `MandateMismatch (#16)`. |
| Buyer mandate and invoice spend | A **20 XLM** cumulative mandate authorized the purchase. The vault paid **1.5 XLM** on a registered invoice. [Mandate](https://stellar.expert/explorer/testnet/tx/af755292729f52dff359b045ac92e5b9452b3b78b71e8c2b9547af6435144f80) · [Paid invoice](https://stellar.expert/explorer/testnet/tx/af80c61bb80e0ee51b3e8019f8f182cc13c98c7e54e565b963f62f16878ca272) |
| Merchant refund and single-invoice cancellation | The refund returned **1.5 XLM** while gross caps stayed consumed. Duplicate refund simulation returned `#23`. Cancelling a separate unpaid invoice invalidated a signed x402 proof in simulation with `#26`. [Refund](https://stellar.expert/explorer/testnet/tx/49581c63b68438cf5638d52535cd6c3727274016a224411ae7aa0dd821233140) · [Cancellation](https://stellar.expert/explorer/testnet/tx/7dd272e6255272cee3f3ef159a53e62211e07384843b013a1b7dc2c1bcd2b9cf) |
| Sponsored XLM and HTTP USDC payments | The XLM simulation measured **20,489 stroops** and one SAC transfer event. Hosted x402.org sponsored a separate **0.01 USDC** vault payment with HTTP **402 → 200**, replay **402**, and an Ed25519 signing key holding **0 XLM / 0 USDC**. [XLM transfer](https://stellar.expert/explorer/testnet/tx/99b153e7fed7df5deea945f98ecef37e0d74162a51c4873f0692ca8c09790f86) · [HTTP settlement](https://stellar.expert/explorer/testnet/tx/569cbcc13b9fd14bd6cbfac8a5e636895c0ccd481b2be317e9f592ed5ad86d0c) |

The contract compares the hash supplied by the invoice to the buyer's mandate. The merchant remains responsible for delivery. The prototype is Testnet-only and has yet to undergo an independent paid audit. [Security and resource audit](SECURITY.md)

## Developer audience and pilot

The target market is developers integrating paid API access into agent workflows. **0 external human developers** have participated and there are **0 external pilot results**. Antigravity and nine Codex agents conducted internal development and QA across v6.2 → v6.3 → v6.4 → v6.5 → v6.6. [Pilot protocol](pilot.md) · [Team workflow](team-workflow.md) · [Competition comparison](competition.md)
