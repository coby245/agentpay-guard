# AgentPay Guard v6.1 | Submission draft

**Same merchant. Same price. Wrong invoice hash. Blocked.**

An agent with a spending cap can still buy the wrong product at the approved
price. AgentPay Guard lets a buyer authorize a specific purchase on Stellar.
The buyer's mandate commits to the request, including its canonical URL query
and SKU. The invoice-only Soroban vault compares the invoice's commitment hash
with the mandate's stored hash during `register_invoice`. A changed query or
SKU produces a different commitment when the client hashes the actual request. The contract sees the hash, not the HTTP request. [Commitment specification](purchase-commitment.md), [vault source](../contracts/allowance-guard/src/lib.rs).

## Try the comparison

In the v6.1 checkout with Node.js 20+ and internet access, run `npm run live`
from the repo root. Open the [local verifier](http://127.0.0.1:4021/) and
click **Run comparison**. For the CLI, run `npm ci` and then `npm run compare`
from the repo root. Both routes use unsigned Stellar testnet RPC simulations.

The [recorded comparison](evidence-v61.json) simulated `register_invoice` three times against the
same mandate and merchant, with the same 1.5 XLM amount, nonce, and invoice
expiry (6276348). All three responses reported ledger 6276148.

| Purchase descriptor | Commitment hash prefix | Reported ledger | Simulation verdict |
| --- | --- | ---: | --- |
| Approved purchase | `ce7da7c588f9` | 6276148 | `ACCEPT` |
| Only URL query changed | `47b26d1a369a` | 6276148 | `MandateMismatch (#16)` |
| Only SKU changed | `6e6eea1dc1b7` | 6276148 | `MandateMismatch (#16)` |

Here `ACCEPT` means the simulated invoice registration succeeded. The
comparison signed and submitted zero transactions and moved zero funds.
Fresh runs depend on RPC availability and testnet fixture state. Report the
ledger returned for each case and treat missing contract verdicts as
inconclusive.

## Separate on-chain payment evidence

- A recorded v2 judge run registered a mandate, registered its invoice, and
  paid **1.5 XLM on Stellar testnet** in an actual vault transaction.
  [Payment transaction](https://stellar.expert/explorer/testnet/tx/79f0a8ef62e948e999d03d930181983060f5127bb938df60dd21f26a7df05e21), [recorded public evidence](evidence-v61.json).
- The separate x402 Exact flow settled **0.01 Circle testnet USDC** from the
  agent's payer account through Coinbase's testnet facilitator. Its client
  checks vault policy before signing. A host that bypasses the client can
  still spend from that payer account. [Settlement transaction](https://stellar.expert/explorer/testnet/tx/74a76c3b853253d9fabcb048afaaae596828daf7b5ab01f656cd803045e51683), [x402 scope](../x402/README.md#evidence-2026-12-16-stellar-testnet).

This is an unaudited testnet prototype. The commitment binds the approved
purchase descriptor. Delivery still depends on the merchant. The v6.1
comparison is available from the checkout, and hosted availability is
unverified. The external developer pilot has no participant results yet.
[Developer pilot](pilot.md).
