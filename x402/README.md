# AgentPay Guard v6.6 and x402 Exact on Stellar Testnet

The x402 package is version `0.5.0` and uses `@stellar/stellar-sdk` `^17.5.0`, aligned with the repository root. In the v6.6 Judge Cockpit, select **HTTP 503 Drop · Receipt Recovery** under **Ledger Explorer & MCP RPC** and click **Inspect 5-Tool Agent Flow**, or select **USDC Bait** in the Tamper Ticket to inspect pre-sign rejection. [Judge Cockpit](../README.md#judge-quick-start-60-seconds--zero-wallet-extension-required)

| Payment path | Asset payer and fee sponsor | Evidence |
| --- | --- | --- |
| Recorded v6.4 HTTP x402 Exact | The Circle Testnet USDC vault pays **0.01 USDC**. Hosted x402.org sponsors the envelope. The Ed25519 agent signing key holds **0 XLM / 0 USDC**. | [HTTP settlement](https://stellar.expert/explorer/testnet/tx/569cbcc13b9fd14bd6cbfac8a5e636895c0ccd481b2be317e9f592ed5ad86d0c) · [v6.4 JSON](../docs/evidence-v64-flagship.json) |
| Recorded v6.6 Stellar MPP Charge (`draft-stellar-charge-00`) | The MPP Smart-Account Vault (`CCXAMQLQ…TPO6`) pays **1.50 XLM** over `WWW-Authenticate: Payment` → `Authorization: Payment` (`did:pkh:stellar:testnet:CCXA…TPO6`) → `Payment-Receipt`. Dedicated sponsor pays fees; agent key `GAI2BF…M23O` holds **0 XLM** (`Horizon 404`). | [MPP settlement](https://stellar.expert/explorer/testnet/tx/4cc8037d2f6b24053c0d9d87673756cf846591b9b5b4f6a8475ea832e570d703) · [MPP JSON](../docs/evidence-v66-mpp.json) · [`vault-mpp.mjs`](vault-mpp.mjs) |
| Recorded v6.4 direct SEP-41 | The flagship XLM vault pays **1.5 XLM**. A dedicated Testnet account sponsors the envelope. | [SAC transfer](https://stellar.expert/explorer/testnet/tx/99b153e7fed7df5deea945f98ecef37e0d74162a51c4873f0692ca8c09790f86) |
| Historical client-gated x402 | The agent wallet pays from its own USDC balance after a client-side policy check. | [Earlier HTTP settlement](https://stellar.expert/explorer/testnet/tx/74a76c3b853253d9fabcb048afaaae596828daf7b5ab01f656cd803045e51683) |

## Vault Smart Account payment

The flagship XLM and Circle Testnet USDC vaults use the same 28,638-byte WASM, SHA-256 `11843f097042ea78de56fba3d76a2b0386a3bdf4687e67fa37636184c0712aba`. The merchant registers a one-time invoice linked to a buyer mandate. The vault signer binds the invoice ID to the Soroban authorization payload using the `agentpay-x402-v1` domain. The vault validates the exact SAC transfer context and invoice, then the outer SEP-41 transfer moves the vault's funds. The sponsor can pay fees without receiving custody or discretionary spending authority. [Vault signer](vault-signer.mjs) · [Contract source](../contracts/allowance-guard/src/lib.rs) · [Security audit](../docs/SECURITY.md)

The recorded workflow starts with Circle Testnet USDC acquisition and setup of the [USDC vault](https://stellar.expert/explorer/testnet/contract/CA7BE5CFSKLIS72TSY4QMGOZCU275Z64BQSERZGJVOY2WQDK722GKZJ5). The unpaid request returned HTTP **402**. The client sent a vault-authorized payment through hosted x402.org. The paid request returned **200**, the same header replay returned **402**, and the vault balance moved from **1.00 → 0.99 USDC**. The signer `GCKARQ3KB6BJNG5CY5YNSXPWXRQHIVDSNBWHS4RAHBHTOCFYHYFBA4ZB` remained unfunded. [SDEX swap](https://stellar.expert/explorer/testnet/tx/382a5b1ce9d6d4eede5e5c6b5cdcbadc8f2e2b5d0b3b4ec8a0dc8c193dccec23) · [Vault deployment](https://stellar.expert/explorer/testnet/tx/8d3c965bc6b19d7cbfde67cd4768ee8d0ddd9e7f20afef2cf7791d1e84fa11f0) · [v6.4 evidence](../docs/evidence-v64-flagship.json)

The separate XLM simulation measured **20,489 stroops** (40.98% of the Stellar Exact **50,000-stroop** default ceiling) and a single SAC transfer event. It rejected amount mismatch (`#12`) and invoice replay (`#10`). Owner cancellation of another unpaid invoice invalidated its valid proof with `#26`. Soroban auth diagnostics can carry the inner rejection code under `Error(Auth, InvalidAction)`. [Cancellation](https://stellar.expert/explorer/testnet/tx/7dd272e6255272cee3f3ef159a53e62211e07384843b013a1b7dc2c1bcd2b9cf)

Use `npm run verify:evidence` from the root for read-only verification of the flagship ledger evidence. `npm run verify:mpp` creates a fresh MPP proof, submits Testnet transactions and overwrites `docs/evidence-v66-mpp.json`. For v6.6, register the vault signer and confirmed invoice in advance. The agent client exposes `payOnceFromVault`. At the low-level `payHttp402FromVault` boundary, pass `expectedPayTo` and `expectedAsset` from the buyer approval. `expectedNetwork` defaults to `stellar:testnet`. The client checks these expectations before creating the authorization payload. If paid delivery breaks or exceeds `maxBodyBytes` (1 MiB by default), use the attached `settle` / `receipt` to reconcile the payment. [Agent client](agent.mjs) · [Vault HTTP client](vault-x402.mjs)

From the repository root, `npm run simulate:chaos` runs 12 fault simulations and Node integration checks. The matrix covers quote substitution, post-settlement delivery loss and UTC-day rollover. [Scenario matrix](../docs/SECURITY.md#chaos--fault-simulation-matrix)

## Historical agent-wallet HTTP demo

A working [x402](https://www.x402.org/) flow using the official
[`@x402/stellar`](https://www.npmjs.com/package/@x402/stellar) packages
(`exact` scheme, x402 v2), settled in **real Circle testnet USDC** through
Coinbase's hosted testnet facilitator (`https://www.x402.org/facilitator`,
fees sponsored, no API key) — with every payment **gated by the AgentPay
Guard vault policy + buyer mandate read on-chain before the agent signs**.

x402 standardizes payment for an HTTP 402 invoice. In this demo the
client checks the vault's spending policy before signing. `agent.mjs` reads the USDC vault
(`CAF7RTARTHVYZLGNF2OQESPPDLVUZLEODFSZ6KBW24K5EML6TF7XPDC4`, see
`../deployment-usdc.json`) via Soroban RPC simulation — `get_state`,
`is_allowed`, `get_merchant_cap`, `get_merchant_spent_today`,
`get_mandate`, payer token `balance` — and refuses to sign if the payment
breaks the per-tx cap, daily cap (all merchants), per-merchant sub-cap,
allowlist, pause flag, asset/network, payer balance, or the buyer mandate
(merchant, canonical purchase commitment hash, cumulative budget, expiry,
per-purchase bound). Allowed payments take a reservation under a mutex
before signing (confirmed/released after settlement), so parallel
payments cannot race past a cap; a corrupt audit log fails closed.
Unsubmitted reservations expire after 10 minutes (`X402_RESERVATION_TTL_MS`),
and startup reconciliation releases them with an explicit audit event. Once a
payment header is sent, the reservation is marked `submitted` and holds its
capacity until the outcome is confirmed. If the response or settlement receipt
is lost, or the merchant rejects the payment, check the payment on-chain and
then call `confirmReservation` or `releaseReservation`. The request URL must
match the buyer commitment, and HTTP redirects are refused. A lockfile next to
the audit log serializes gate sections
across processes. Decisions are appended to `policy-audit.jsonl`
(gitignored).

### Run the agent-wallet demo

From the repository root, run `npm run setup:all` on Node.js 24.8.0 or newer.
The unit tests use no network. The demo submits Testnet transactions and requires
a funded Testnet agent with a USDC trustline and a matching buyer mandate.

```bash
cd x402
npm test
npm run demo
```

`demo.mjs` runs three proofs:

1. **Over-cap merchant ($6.00 > vault per-tx cap 5 USDC)** → policy gate
   blocks *before signing*: no payment payload, no transaction.
2. **Normal merchant ($0.01)** → unpaid request gets **HTTP 402**; gate
   approves against on-chain vault state; agent signs the Soroban auth
   entry, facilitator settles real USDC, merchant returns **HTTP 200**.
3. **Replay** of the exact same payment header → rejected
   (`invalid_exact_stellar_payload_simulation_failed`), auth entry already
   consumed on-chain.

Or run `npm run merchant` (port 4030, paid route `/api/premium-signal`) and
`npm run agent` in another terminal. The agent command submits a Testnet payment
when the gate approves it.

Payer is the **agent wallet** (`AGENT_SECRET` in `../.env`). The owner key
is never read by the x402 client and no longer lives in `../.env` at all —
it is only in `../.env.owner` (mode 600), used by owner/deploy scripts and
the one-time `fund-agent.mjs` setup (agent USDC trustline + 1 testnet USDC
from the owner wallet).

## Historical agent-wallet evidence (Stellar Testnet)

| Step | Result |
|---|---|
| Over-cap $6.00 request | **Blocked before signing** — `amount 60000000 exceeds per-tx cap 50000000; merchant sub-cap exceeded`, no tx |
| Unpaid $0.01 request | HTTP 402, `amount: "100000"` (0.01 USDC), asset `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` (Circle USDC SAC) |
| Policy gate | Allowed — vault per-tx cap 50,000,000 stroops, remaining today 80,000,000, merchant allowlisted |
| Paid request | HTTP 200, settlement `success: true`, payer = agent `GADTBPEMB7QF5VGTMFLLS46RSIDTIA3ROKMBXOLV2ZUAQULZBZHVQXUQ` |
| Settlement tx (v5 mandate gate) | [`74a76c3b853253d9fabcb048afaaae596828daf7b5ab01f656cd803045e51683`](https://stellar.expert/explorer/testnet/tx/74a76c3b853253d9fabcb048afaaae596828daf7b5ab01f656cd803045e51683) |
| Settlement tx (earlier gate) | [`acf0baa76172637a9d6ad58ce2369a5b6aa32a9cbc5b58d532196551f4f775ad`](https://stellar.expert/explorer/testnet/tx/acf0baa76172637a9d6ad58ce2369a5b6aa32a9cbc5b58d532196551f4f775ad) |
| Replay same header | HTTP 402 `invalid_exact_stellar_payload_simulation_failed` |
| Agent funding (one-time) | trustline [`fd8e3fc8…`](https://stellar.expert/explorer/testnet/tx/fd8e3fc8b89636f6c0a8c29a7a375aa29ce683e973a63c889e6094154b5b2bfd), owner→agent 1 USDC [`659d2c51…`](https://stellar.expert/explorer/testnet/tx/659d2c51c8bdc1b5cea91c34bda5df2853995f764901d5037ad8c33e55ad931e) |
| Earlier transport-only proof | owner-wallet payer, tx [`fa5566bb…`](https://stellar.expert/explorer/testnet/tx/fa5566bb72b6bc68670ae29ef8fe88880013eb0dcc66759eb4f579c1b1a85f93), ledger 6274262 |

PayTo: `GCQ4WP3EC5KDXNWZRRBXV4PYBR6TPOSMLRIREZXWFTYTKKSCQCESAW6Q`
(USDC trustline set, on the vault allowlist with a 5 USDC/day sub-cap).

## Legacy client and merchant files

- `policy-gate.mjs` — reads vault policy on-chain (simulation only),
  evaluates the payment requirement, audit-logs the decision, throws
  `PolicyBlockedError` instead of signing.
- `agent.mjs` — agent client; gates, then signs via `ExactStellarScheme`;
  fee cloned to 1 stroop per the Stellar x402 quickstart (facilitator
  rebuilds/sponsors settlement).
- `merchant.mjs` — Express merchant, `@x402/express` payment middleware +
  `ExactStellarScheme` server, Coinbase facilitator client.
- `demo.mjs` — over-cap block + happy path + replay rejection, one command.
- `policy-gate.test.mjs` — unit tests: policy evaluation, audit accounting, reservation expiry/reconciliation, lockfile.
- `fund-agent.mjs` — one-time owner setup (trustline + 1 USDC to agent).

Config via env: `X402_PAY_TO`, `X402_FACILITATOR_URL`, `X402_PORT`,
`X402_MERCHANT_URL`, `X402_VAULT_CONTRACT_ID`, `X402_RESERVATION_TTL_MS`,
`STELLAR_RPC_URL`.

## Scope and integration

- A host that bypasses the agent-wallet client can spend that wallet's USDC balance. The client-side audit log tracks these payments separately from the USDC vault's on-chain counters.
- The examples run on Testnet. The HTTP demo uses fixed prices and the Exact scheme. It uses the locked Stellar SDK 17.x dependency, facilitator HTTP requests have a 90-second default timeout, and its one-stroop fee clone is part of the sponsored payload construction.
- The MCP guide covers the sample catalog in `src/catalog.mjs`, separate merchant mandates and local checkout integration. The pilot CLI is `npm run pilot:session` from the repo root. **1 external developer** has self-reported a browser trial ([issue 1](https://github.com/coby245/agentpay-guard/issues/1)). It has not been independently verified. [MCP guide](../mcp/README.md) · [Catalog source](../src/catalog.mjs) · [Pilot protocol](../docs/pilot.md)
