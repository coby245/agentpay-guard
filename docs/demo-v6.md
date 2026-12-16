# AgentPay Guard v6.1 demo

**80 seconds · English narration and captions · 16:9**

The exported video uses the following sequence. The recording plan below
is a longer alternative for a live walkthrough.

| Time | Evidence |
| --- | --- |
| 00–10 | Current verifier and approved market signal on testnet |
| 10–30 | Three unsigned v2 invoice registration simulations. Only the original matches. See [recorded evidence](evidence-v61.json) for a separate run. |
| 30–40 | Fresh judge command and testnet vault setup |
| 40–50 | Local v2 query comparison in `test/recorded-proof.test.mjs` |
| 50–65 | Mandate, invoice and payment on ledgers 6275846, 6275848 and 6275849. See [the three transactions](../README.md#reproduce-the-v6-proof-on-stellar-testnet). |
| 65–70 | Simulated mismatch on a changed SKU and endpoint |
| 70–80 | Original CI run IDs and commands to reproduce |

## Alternate v1 walkthrough (86 seconds)

Expand **More tests** before recording the earlier reference vault.

Use the updated checkout with Node.js 20+. The two archived CI runs below refer to the original commit 1242d51.

```sh
node --test test/purchase-commitment.test.mjs
npm run live
```

Open [the loopback verifier](http://127.0.0.1:4021/) with the static server running. [The hosted verifier](https://coby245.github.io/agentpay-guard/live/) is a fallback for local server issues. Both use the public Soroban testnet RPC. The checkout already contains the browser SDK, and the targeted test uses built-in Node modules.

Preload the historical transaction and both Actions summaries below. Keep the origin or page title and the evidence label readable. Narrate over the actions at normal speed and cut RPC wait time. Use only the verifier's read and simulation controls, the targeted local test, and the existing public evidence pages. The recorder needs zero wallets or keys. Leave GitHub workflow dispatch and transaction-producing repo commands untouched.

## Shot list

| Time | Screen and action | Evidence label | English narration |
| --- | --- | --- | --- |
| 00:00–00:12 | Start on the loaded verifier. Click **Refresh from chain** and hold on the vault balance, caps and **Invoice-only mode**. Keep the refreshed ledger visible if it appears. | **LIVE READ · STELLAR TESTNET** | “A spending cap limits how much an AI agent can pay. AgentPay Guard also limits what it can pay for. This verifier reads an existing Stellar testnet vault.” |
| 00:12–00:26 | Click **Simulate direct spend() → expect InvoiceOnlyMode**. Frame the output box after it returns `InvoiceOnlyMode` and shows that nothing was signed or submitted. | **SIMULATION · NO SUBMISSION** | “I try a direct spend. The vault returns Invoice Only Mode because agent payments must go through an invoice. This is a simulation against testnet state.” |
| 00:26–00:38 | Open the [historical payment](https://stellar.expert/explorer/testnet/tx/dfcc664458b044aded3f197cb34a95b5552b2c761954c8b29b9639dde54cdff2). If the explorer stalls, use the [Horizon transaction record](https://horizon-testnet.stellar.org/transactions/dfcc664458b044aded3f197cb34a95b5552b2c761954c8b29b9639dde54cdff2) and show `hash`, `successful: true` and `ledger`. | **RECORDED ON-CHAIN PAYMENT · TESTNET** | “Here is the earlier successful invoice payment linked in the repository. The transaction hash lets anyone look up that payment on Stellar testnet.” |
| 00:38–00:59 | Cut to [the commitment spec](purchase-commitment.md#serialization) and highlight `version=2` and `query`. Cut to the terminal and run `node --test test/purchase-commitment.test.mjs`. Hold on the passing **v2 test vector**, **v2 query canonicalization** and **v2 tampered query** rows. | **LOCAL TEST · COMMITMENT V2** | “Version two binds the canonical query string to the buyer’s purchase commitment. Reordering distinct query keys keeps the same hash. Changing the tier from basic to pro changes the hash and fails verification. This test runs locally from the clone.” |
| 00:59–01:12 | Open [CI run #9](https://github.com/coby245/agentpay-guard/actions/runs/49728437092). Hold on `1242d51`, **Success**, and the `test` and `contract-tests` jobs. | **GITHUB CI · 1242d51** | “For the original v6 commit, GitHub CI passed the JavaScript tests and the Soroban contract tests. The run summary shows both jobs.” |
| 01:12–01:26 | Open [Judge E2E run #1](https://github.com/coby245/agentpay-guard/actions/runs/49728437011). Hold on `1242d51` and **Success**, then scroll to the `judge-evidence` entry under **Artifacts**. | **RECORDED GITHUB E2E · TESTNET** | “A separate end-to-end run passed against Stellar testnet and produced a judge evidence artifact. The repository links the verifier, the commitment spec, and the workflow runs so you can check them yourself.” |

## Evidence checks before recording

- Use live values only when the verifier returns them. If RPC reads fail, show the actual error and use **VERIFIER · RPC UNAVAILABLE** with “The verifier is configured for an existing testnet vault. The RPC read is unavailable right now.” If the simulation fails to return `InvoiceOnlyMode`, show its actual output and use **SIMULATION · INCONCLUSIVE** with “This request did not produce a contract verdict I can show.” Hold the original time slots.
- The updated local verifier and the 0.5 XLM historical payment use the same v1 mandate. Hosted content may lag until publication. The historical payment shown at 00:26 belongs to the later v1 commitment mandate. The local test and Judge E2E cover commitment v2. Keep the corresponding evidence label visible through each cut. [Verifier source](../live/index.html), [deployment records](../deployment.json), [build log](../BUILD_LOG.md), [Judge workflow](../.github/workflows/judge-e2e.yml).
- The commitment verifies purchase request fields. Merchant data quality remains outside that check. For CI, use the public summaries and artifact listing. [Commitment spec](purchase-commitment.md#how-it-is-enforced), [CI workflow](../.github/workflows/ci.yml).
