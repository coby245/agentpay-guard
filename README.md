# AgentPay Guard — an on-chain allowance for AI agents

AI agents can reason, browse and write code — but the moment an agent needs to
**pay** for an API call, data or compute, owners face a bad choice: hand it an
unlimited wallet (one buggy loop or prompt injection can drain it) or keep it
unable to transact at all.

**AgentPay Guard** gives an agent an allowance enforced **on-chain by a Soroban
smart contract**, plus a human-in-the-loop policy layer on top:

- **Soroban allowance vault** — the owner funds the contract and sets hard
  limits: **per-transaction cap**, **daily cap** (UTC day window) and a
  **merchant allowlist**. The agent can only move money by calling `spend()`;
  the chain itself rejects anything outside the allowance — even if the
  agent's host is compromised. Owner can **pause**, change limits,
  **rotate/revoke the agent**, and withdraw at any time. Every spend emits an
  audit event.
- **Policy engine (off-chain UX layer)** — human approval threshold for larger
  payments, destination allowlist, and an audit log of every attempt
  (approved, blocked, pending) with its reason and tx hash.
- **Pay-per-call merchant API** — the merchant answers `402 Payment Required`
  with an invoice; the agent pays in XLM on Stellar testnet with a unique memo
  nonce; the merchant verifies the transaction on Horizon (destination, amount,
  memo, source wallet) before releasing the data. Replaying a tx hash is rejected.

Built for **Stellar Hacks: Full Orbit** (Dec 2026): frontend dashboard +
Soroban contract + demo video. Testnet only — no real funds.

## Live testnet evidence

| Item | Value |
|---|---|
| **Soroban contract (allowance-guard)** | [`CAJ4TNUWEYGVUOUNWJBNES4TIYGFD27NDXA5W4LOMHY6DOQVBT6LVF6H`](https://stellar.expert/explorer/testnet/contract/CAJ4TNUWEYGVUOUNWJBNES4TIYGFD27NDXA5W4LOMHY6DOQVBT6LVF6H) |
| Wasm hash | `e5e6a752d4a68b106f30b07a4312a128f32432f8c30dc076690e91606540b7e8` |
| Token | Native XLM SAC `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| Owner wallet | `GCZ7NHW6SOEI3QKUWGB72IIMUOPRT7535OALMABD6PEOMMT2QEI2T6RT` |
| Agent wallet | `GADTBPEMB7QF5VGTMFLLS46RSIDTIA3ROKMBXOLV2ZUAQULZBZHVQXUQ` |
| Merchant wallet (allowlisted) | `GCQ4WP3EC5KDXNWZRRBXV4PYBR6TPOSMLRIREZXWFTYTKKSCQCESAW6Q` |
| Upload wasm | [`37ecb07c…757d`](https://stellar.expert/explorer/testnet/tx/37ecb07ca7274cd5d90ea8217b793d63f5ec5fdcc139af64672f526d57ee757d) |
| Create contract | [`9a070dfc…a283`](https://stellar.expert/explorer/testnet/tx/9a070dfc5fa3c7f2d434c4b6f8da61db6e879f7af0d7b4ce526e3a2168cba283) |
| Initialize (10 XLM/tx · 25 XLM/day) | [`8ff5c470…2c3`](https://stellar.expert/explorer/testnet/tx/8ff5c470847277e7cc81841c95a0e9de60fa0c9741b3c90002f4e48ecad1c2c3) |
| Allowlist merchant | [`eac59083…6e53f`](https://stellar.expert/explorer/testnet/tx/eac59083feadf2d31b839b94eed88d16ade8a80547f71b61b8772fa65046e53f) |
| Deposit 100 XLM into vault | [`1eb9b001…7393e`](https://stellar.expert/explorer/testnet/tx/1eb9b0011b18f8b20fe1604f4cfe884132d4db3d5b81c779e95d2ca22287393e) |
| Agent `spend()` 2 XLM via contract | [`ffbe00f1…50fb`](https://stellar.expert/explorer/testnet/tx/ffbe00f192fd3ac32ef9dadf205aa340acd96058d3a799e81703a262cf8550fb) |
| Pay-per-call payment (1.5 XLM, memo nonce, data released) | [`f8505e01…aeee`](https://stellar.expert/explorer/testnet/tx/f8505e01a1a3ff9cc4f81270e09d0c37d41a802ca584610b179164d37b35aeee) |
| Human-approved large payment (8 XLM) | [`b770ed14…8547`](https://stellar.expert/explorer/testnet/tx/b770ed14c8a8cda06f43d84a568321cc707e008ae8d96a16213a4fd9d8248547) |

Contract rejections are verified live from the dashboard: `spend(50 XLM)` →
`PerTxCapExceeded`, `spend(stranger)` → `MerchantNotAllowed` (rejected by the
contract during simulation, so no transaction is signed or submitted — by
design). Full deployment record: [`deployment.json`](deployment.json).

## How to run

Requirements: Node.js ≥ 20. The deployed testnet contract above is used by
default (from `deployment.json`), so judges can run the frontend immediately:

```bash
npm install
npm start          # dashboard at http://localhost:4020
```

On first start the app creates Stellar **testnet** wallets (owner/agent/
merchant), funds them via Friendbot, and stores secrets in `.env` (gitignored,
mode 600). Note: a fresh clone gets fresh wallets, so contract `spend()` demos
need the contract's agent to be *your* agent — redeploy your own contract
(below) or just read the live state of ours. Click through the scenarios:

1. **Agent spends 2 XLM via contract** — on-chain `spend()`, allowance drops
2. **Try 50 XLM / try stranger** — the Soroban contract rejects both
3. **Buy data for 1.5 XLM** — full 402 → pay → verify → data flow
4. **Try paying 8 XLM** — queued for human approval, then paid on approval

### Build & deploy your own contract (testnet)

Requirements: Rust + `wasm32v1-none` target + Stellar CLI ≥ 23
(https://developers.stellar.org/docs/tools/cli).

```bash
rustup target add wasm32v1-none
stellar contract build --manifest-path contracts/Cargo.toml
npm run deploy:contract   # upload + create + initialize + allowlist + deposit 100 XLM
npm start                 # dashboard now uses your contract (deployment.json)
```

`deploy:contract` is pure JS (`@stellar/stellar-sdk` + Soroban RPC) — no CLI
needed for the deploy itself, only to build the wasm.

Other commands:

```bash
npm test               # 13 JS unit tests (policy engine + merchant verification)
npm run test:contract  # 6 Soroban contract unit tests (cargo test)
npm run demo           # end-to-end scripted demo with real testnet transactions
npm run setup          # create/fund wallets and print public addresses + policy
```

Environment variables (all optional, see `.env.example`): `OWNER_SECRET`,
`AGENT_SECRET`, `MERCHANT_SECRET` (testnet keys, auto-generated if absent),
`PORT` (default 4020), `CONTRACT_ID` (override `deployment.json`).

> Note: demos spend from daily caps (25 XLM on-chain, 25 XLM off-chain).
> Allowances reset at UTC midnight; delete `data/` to reset the off-chain log.

## Architecture

```
┌─────────────┐   402 invoice (price, destination, memo nonce)   ┌──────────────┐
│  AI agent   │ ───────────────────────────────────────────────▶ │   Merchant   │
│             │   redeem {invoiceId, txHash}                     │  pay-per-call│
└──────┬──────┘ ───────────────────────────────────────────────▶ │     API      │
       │ spend(merchant, amount)                                  └──────┬───────┘
       ▼                                                                 │ verify on
┌──────────────────────────────┐   rejects over-cap /              Horizon
│ Soroban allowance-guard      │   non-allowlisted / paused               │
│ vault · per-tx cap · daily   │ ────────────────────────▶  data released once,
│ cap · allowlist · pause/     │                            replay rejected
│ revoke · audit events        │
└──────────────────────────────┘
       ▲ owner: deposit · set limits · allowlist · pause · withdraw
┌──────┴──────┐   approve / block / needs-approval (UX layer)
│ Policy      │   approval threshold · audit log · dashboard
│ engine      │
└─────────────┘
```

- `contracts/allowance-guard/src/lib.rs` — Soroban contract (Rust, soroban-sdk 30):
  `initialize`, `deposit`, `spend`, `set_allowance`, `set_agent`,
  `add/remove_merchant`, `set_paused`, `withdraw`, `get_state`, `is_allowed`;
  6 unit tests incl. cap/allowlist/pause/daily-reset enforcement
- `src/contract.mjs` — Soroban RPC integration: read state by simulation,
  submit agent `spend()` calls, map contract errors
- `scripts/deploy-contract.mjs` — one-command testnet deployment
- `src/policy.mjs` — pure, synchronous policy engine (unit-tested, no network)
- `src/agent.mjs` — payment service: policy check → audit → sign → submit
- `src/merchant.mjs` — invoices, Horizon verification, replay protection
- `src/stellar.mjs` — testnet wallet bootstrap, Friendbot, payments (mainnet refused by design)
- `src/server.mjs` + `public/index.html` — dashboard and JSON API (no framework)
- `src/store.mjs` — JSON-file store for audit log, spend, approvals, invoices

Only JS dependency: `@stellar/stellar-sdk`.

### API

| Endpoint | Description |
|---|---|
| `GET /` | Dashboard (frontend) |
| `GET /api/state` | Balances, policy, contract state (read from chain), audit log |
| `GET /api/contract/state` | Soroban `get_state()` — caps, spent/remaining today, vault balance |
| `POST /api/demo/contract-spend` | Agent `spend()` 2 XLM via contract |
| `POST /api/demo/contract-oversized` · `/contract-stranger` | Contract rejection demos |
| `POST /api/policy` | Update off-chain caps/threshold |
| `POST /api/demo/buy-data` | Agent buys data via the 402 flow |
| `POST /api/demo/oversized` · `/stranger` · `/large` | Off-chain guardrail scenarios |
| `POST /api/approvals/:id/approve` | Human approves a queued payment |
| `GET /api/merchant/data` | Returns `402` + invoice |
| `POST /api/merchant/redeem` | `{invoiceId, txHash}` → data, once only |

## Why Stellar

Agent micropayments need fast finality, tiny fees and programmable memos for
invoice binding — Stellar gives all three, Soroban makes the allowance itself
programmable and chain-enforced, and Horizon makes merchant-side verification
a single API call. The same flow maps directly to x402-style agent payments
and to USDC on Stellar for production use (the contract already takes any
SEP-41 token address).

## Judging criteria mapping (5 × 20%)

- **Real-world utility** — anyone deploying agents that buy API calls, data or
  compute needs exactly this control layer: a kill-switch budget the owner
  controls while the agent transacts autonomously within it.
- **Implementation quality** — real Soroban contract deployed on testnet with
  explorer-verifiable txs; 6 contract unit tests + 13 JS unit tests; small
  single-responsibility modules; one JS dependency; secrets only in gitignored
  `.env`; honest limitations below.
- **Creativity** — the twist is not another agent wallet, but *guardrails as
  the product*: an on-chain allowance vault + human-in-the-loop approvals +
  a merchant that verifies payment on-chain before releasing data.
- **Presentation / demo** — one-command dashboard; every scenario executes
  real testnet transactions (or real contract rejections) with hashes shown;
  ≤3-minute demo video script in `docs/demo-script-stellar.md`.
- **UI/UX** — single-screen dashboard: vault balance and remaining allowance
  read live from chain, one-click scenarios, color-coded audit log with
  explorer links, no wallet extension or signup needed to evaluate.

## Limitations (honest WIP)

- The off-chain policy layer (approval threshold) runs in the agent's signing
  service; the hard caps/allowlist are chain-enforced by the contract, but a
  compromised host could still spend *within* the on-chain allowance.
- Native XLM in the demo deployment; the contract accepts any SEP-41 token
  (USDC-ready) but no trustline UX yet.
- Single agent, single merchant, JSON-file store; no multi-tenancy or auth on
  the dashboard (local demo only — do not expose to the internet).
- Merchant data payload is a demo signal, not a real data product.
- Contract is unaudited hackathon code; instance storage only (no TTL
  extension strategy yet) — testnet use only.

## Roadmap

1. USDC vault + x402-compatible `402` responses for existing agent tooling
2. Multi-agent budgets, per-merchant sub-limits, spend analytics from events
3. Session keys / smart-account integration so the agent signs with a
   scoped, expiring key
4. Approval via mobile push / Telegram; anomaly alerts on blocked attempts
5. Mainnet launch with audited contracts

## Docs

- `docs/rules-check.md` — official hackathon rules verification and sources
- `docs/demo-script-stellar.md` — ≤3-minute demo video script (required item)
- `docs/race-updates-1.md` — build-journey video script (Superteam Vietnam)
- `deployment.json` — testnet contract ID, wasm hash and deployment txs

## License

MIT — see `LICENSE`.
