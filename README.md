# AgentPay Guard — intent-bound spending allowance for AI agents

**Problem:** an AI agent that can pay needs a budget it cannot break — hand it
an unlimited wallet and one buggy loop or prompt injection can drain it.

![AgentPay Guard dashboard](docs/assets/dashboard.png)

**▶ Live contract verifier (reads the real testnet vault in your browser):**
https://coby245.github.io/agentpay-guard/live/
**▶ Demo video:** 92s screen-recorded dashboard run (agent task + injection
containment) — linked from the DoraHacks submission; script in
[`docs/demo-script-v2.md`](docs/demo-script-v2.md).

**Verify it yourself in 1 minute — 3 proof links (Stellar testnet):**

1. Contract v3: [`CAW4O222…OCXBH`](https://stellar.expert/explorer/testnet/contract/CAW4O222CUZUNNJNDYOMVD5E5QFUVDGSQIQEBPE4AE4PFPC53X2OCXBH)
2. Agent pays a merchant-registered, intent-bound invoice (1.5 XLM):
   [`be8b7749…ab86`](https://stellar.expert/explorer/testnet/tx/be8b77493c9465fa871dce6d6017df145908d3bb3d59c19f897ba4a20725ab86)
   — replaying it is rejected on-chain (`InvoiceAlreadyUsed`), paying a
   tampered amount is rejected (`InvoiceMismatch`).
3. Same vault logic denominated in **Circle testnet USDC**, agent spend 2 USDC:
   [`6acc7e40…c735`](https://stellar.expert/explorer/testnet/tx/6acc7e40ebcc50a87ffefd5dd555aa0fd8070a6562d578a0179c4cfdb8c2c735)

**Run it (one command):**

```bash
npm install && npm start   # dashboard at http://127.0.0.1:4020
```

Built for **Stellar Hacks: Full Orbit** (Dec 2026). Testnet only — no real funds.

## What it is

AgentPay Guard gives an agent an **allowance, not a wallet**, enforced by a
Soroban vault contract plus a human-in-the-loop policy layer:

- **Intent-bound invoices (v3, the differentiator)** — the merchant registers
  an invoice on-chain (`register_invoice`: merchant + amount + purpose hash +
  expiry ledger + nonce, merchant-authorized). The agent can only pay exactly
  that intent, exactly once (`spend_invoice`): wrong merchant or amount →
  `InvoiceMismatch`, expired → `InvoiceExpired`, replay → `InvoiceAlreadyUsed`,
  all rejected by the contract itself. A compromised or injected agent cannot
  redirect a payment or inflate it — it can only pay invoices the merchant
  actually issued, inside the caps below.
- **Layered caps** — per-transaction cap (10 XLM), daily cap (25 XLM, UTC day),
  merchant allowlist, and per-merchant daily sub-caps (5 XLM/day) inside the
  global caps. Owner can pause, change limits, rotate/revoke the agent and
  withdraw at any time. Owner/agent/token/caps are set in the contract
  **constructor**, so there is no uninitialized window to front-run.
- **Agent loop with decision trace** — natural-language task ("Buy the premium
  XLM market signal, budget max 3 XLM") → 402-style quote → budget decision →
  merchant registers the invoice on-chain → agent pays the exact invoice →
  merchant verifies on Horizon → data released. Planner is rule-based offline
  by default, LLM-pluggable via env (`LLM_API_KEY`/`LLM_API_URL`); the
  dashboard shows which planner is active, and the pay/reject decision is
  always deterministic — an LLM cannot widen the budget.
- **Injection containment demo** — poisoned merchant data fools the agent into
  attempting a 50 XLM payment to a stranger; the contract rejects it
  (`MerchantNotAllowed`). To be precise: this does not "prevent prompt
  injection" — it **limits the financial damage of a compromised or injected
  agent** to the allowance envelope, and intent-bound invoices shrink that
  envelope to merchant-issued intents only.
- **Token-generic vault, proven twice** — XLM vault, Circle testnet USDC vault
  (same wasm), plus an earlier self-issued APGUSD vault. Any SEP-41 token works.
- **Live contract verifier** — `live/` reads the vault directly from Soroban
  RPC in the browser and simulates spends against live state. It is a
  verifier, not a hosted spending demo: no server, no keys, nothing signed.
- **Evidence-labelled audit log** — every row is tagged `ON-CHAIN`,
  `SIMULATION` (contract rejection evaluated in simulation, nothing
  submitted) or `OFF-CHAIN` (policy/quote), so proof is never overstated.

## Prior art — and what is actually different here

Spending limits for agents on Stellar are not new, and we don't claim they are:

- **OpenZeppelin Agent Wallet** (Stellar) provides spending-limit policies and
  token-scoped rules for AI agents at framework level.
- **SpendGuard** (Stellar Hacks, Apr 2026) built Soroban agent payments with
  daily/per-transaction caps, merchant whitelist, pause, USDC and x402.

AgentPay Guard deliberately extends that base in three ways:

1. **Intent-bound invoices** — caps limit *how much*; our invoices also bind
   *what for*: a payment must match a merchant-issued on-chain intent
   (merchant, amount, purpose hash, expiry, nonce) and can be used once.
   Neither prior-art system binds spend authorization to a single-use invoice.
2. **Per-merchant sub-caps** nested inside global caps, enforced on-chain.
3. **Containment demonstrated, not asserted** — the injection scenario, tamper
   attempt and replay attempt all run against the live contract with real
   error codes and tx hashes (above), plus a judge-verifiable live page.

## Judging criteria mapping

- **Working product (30)** — clone, `npm install && npm start`, dashboard runs
  the full loop on Stellar testnet: agent task → 402-style quote → merchant
  registers intent-bound invoice on-chain → agent pays exact invoice from the
  Soroban vault → merchant verifies on Horizon → data released. Live contract
  verifier: https://coby245.github.io/agentpay-guard/live/ — contract IDs and
  tx hashes under "Live testnet evidence" below.
- **Innovation (25)** — not another agent wallet: spend authorization is bound
  to a single-use, merchant-issued on-chain invoice (intent-bound spend),
  layered inside per-transaction, daily and per-merchant sub-caps, demonstrated
  against tamper, replay and prompt-injection attempts the contract rejects.
- **Market fit (25)** — anyone deploying agents that buy API calls, data or
  compute needs a kill-switch budget the owner controls while the agent
  transacts autonomously inside it; merchants get single-use, amount-exact
  payment intents instead of trusting agent-chosen amounts. The vault is
  token-generic (any SEP-41), proven with Circle testnet USDC, so the same
  guard works for USDC in production.
- **Code quality (20)** — 16 Soroban contract unit tests + 43 JS unit tests (incl. security-audit regression tests),
  small single-responsibility modules, one JS dependency, secrets only in
  gitignored `.env`, constructor-initialized contract (no front-run window),
  localhost-only token-guarded write API, honest limitations below.

## Live testnet evidence

| Item | Value |
|---|---|
| **Soroban contract v3 (XLM, intent-bound invoices)** | [`CAW4O222CUZUNNJNDYOMVD5E5QFUVDGSQIQEBPE4AE4PFPC53X2OCXBH`](https://stellar.expert/explorer/testnet/contract/CAW4O222CUZUNNJNDYOMVD5E5QFUVDGSQIQEBPE4AE4PFPC53X2OCXBH) |
| **Circle USDC vault (same wasm)** | [`CBMFHLY36JQEIVH7GDWMIYBAZP2I5PYJIWMQBFMYPLU6TOXQPF6EKPYC`](https://stellar.expert/explorer/testnet/contract/CBMFHLY36JQEIVH7GDWMIYBAZP2I5PYJIWMQBFMYPLU6TOXQPF6EKPYC) |
| Wasm hash (v3) | `8152b5e43a529858bd4d18d7a95d85ea8b84861bb6ab84df4e74658fdcd800b6` |
| Contract v2 (sub-caps, superseded) | `CCGON6IVZNSNJOZXM23LH4LIJP5YWMLKA5W47ZD4CKZJVGOHUHE46D2V` |
| Contract v1 (superseded) | `CAJ4TNUWEYGVUOUNWJBNES4TIYGFD27NDXA5W4LOMHY6DOQVBT6LVF6H` |
| APGUSD token vault (self-issued demo stablecoin) | `CC6VDIA6Z4JJXESEYPMCIRU4BBTRMEBNNBTGGBXYY4L3P6TQ4PL7BJ6B` |
| Owner / agent / merchant wallets | `GCZ7NHW6…6RT` / `GADTBPEM…XUQ` / `GCQ4WP3E…6Q` (full in `deployment.json`) |
| Invoice registered on-chain | [`bbd47750…7104c`](https://stellar.expert/explorer/testnet/tx/bbd47750785ea11af9fd022d9e1f4c62a9f0387db0183f6f390d74183547104c) |
| Invoice-bound spend 1.5 XLM | [`be8b7749…ab86`](https://stellar.expert/explorer/testnet/tx/be8b77493c9465fa871dce6d6017df145908d3bb3d59c19f897ba4a20725ab86) |
| Agent task: buy data via registered invoice | [`ab3ce856…1dd`](https://stellar.expert/explorer/testnet/tx/ab3ce8563ba321643f6b8313ada6a9bc306d7193ce61b21b3b908ffd90c671dd) |
| USDC vault deposit 10 USDC / agent spend 2 USDC | [`06208ddf…11f`](https://stellar.expert/explorer/testnet/tx/06208ddf9b774d82c252499b0a155fe1108c26969d807ce5450d2d717957811f) / [`6acc7e40…c735`](https://stellar.expert/explorer/testnet/tx/6acc7e40ebcc50a87ffefd5dd555aa0fd8070a6562d578a0179c4cfdb8c2c735) |

Rejected-at-simulation evidence (nothing signed/submitted, by design):
tampered invoice amount → `InvoiceMismatch`; invoice replay →
`InvoiceAlreadyUsed`; `spend(50 XLM)` → `PerTxCapExceeded`; stranger →
`MerchantNotAllowed`; over sub-cap → `MerchantCapExceeded`. Full records:
[`deployment.json`](deployment.json), [`deployment-usdc.json`](deployment-usdc.json).

## How to run

Requirements: Node.js ≥ 20.

```bash
npm install
npm start          # dashboard at http://127.0.0.1:4020
```

On first start the app creates Stellar **testnet** wallets (owner/agent/
merchant), funds them via Friendbot, and stores secrets in `.env` (gitignored,
mode 600). The dashboard connects to the deployed testnet contract in
`deployment.json` for live reads; spend demos sign with *your* agent wallet,
so redeploy your own vault (below) to run the write scenarios end-to-end.
Scenarios, in order:

1. **Run agent task** — task → quote → invoice registered on-chain → exact
   invoice paid → data released, with decision trace
2. **Prompt-injection demo** — poisoned data fools the agent; the contract
   rejects the 50 XLM stranger payment
3. **Intent-bound invoice flow** — register → tamper ✗ → pay ✓ → replay ✗
4. **Try 50 XLM / stranger** — contract rejections; **try 8 XLM** — human approval

### Build & deploy your own vault (testnet)

Requirements: Rust + `wasm32v1-none` target + Stellar CLI ≥ 23.

```bash
rustup target add wasm32v1-none
stellar contract build --manifest-path contracts/Cargo.toml
npm run deploy:contract    # XLM vault: upload + create (constructor) + allowlist + deposit
npm run deploy:usdc-vault  # Circle testnet USDC vault (needs faucet USDC: faucet.circle.com)
npm start
```

Other commands:

```bash
npm test               # 43 JS unit tests (policy, merchant, agent loop, injection, audit fixes)
npm run test:contract  # 16 Soroban contract unit tests (cargo test)
npm run demo           # scripted end-to-end demo with real testnet transactions
npm run live           # serve the live contract verifier locally
npm run extend-ttl     # extend vault state TTL (~30 days; permissionless rent)
```

Environment variables (all optional, see `.env.example`): `OWNER_PUBLIC`,
`AGENT_SECRET`, `MERCHANT_SECRET` (testnet keys, auto-generated if absent;
the owner *secret* lives separately in gitignored `.env.owner`, read only
by deploy/owner scripts — the server never loads it),
`PORT` (4020), `HOST` (default `127.0.0.1`), `APG_API_TOKEN` (write-API token;
random per process if unset), `CONTRACT_ID`, `LLM_API_KEY` + `LLM_API_URL` +
`LLM_MODEL` (optional LLM planner).

> Demos spend from daily caps (25 XLM on-chain, merchant sub-cap 5 XLM/day).
> Allowances reset at UTC midnight; delete `data/` to reset the off-chain log.

## Architecture

```
┌─────────────┐  402-style quote    ┌──────────────┐  register_invoice   ┌──────────────────┐
│  AI agent   │ ──────────────────▶ │   Merchant   │ ──────────────────▶ │ Soroban vault    │
│  (planner)  │  spend_invoice(id)  │  pay-per-call│                     │ caps · allowlist │
│             │ ────────────────────────────────────────────────────────▶ │ sub-caps ·       │
└─────────────┘                     │  verify tx   │                     │ intent-bound     │
       ▲                            │  on Horizon  │                     │ invoices · pause │
┌──────┴──────┐  approve / block    └──────────────┘                     └──────────────────┘
│ Policy      │  (off-chain UX layer, audit log with provenance labels)
│ engine      │
└─────────────┘
```

- `contracts/allowance-guard/src/lib.rs` — Soroban contract (Rust, soroban-sdk 30):
  constructor init, `deposit`, `spend`, `register_invoice`, `spend_invoice`,
  `get_invoice`, owner controls, views; 16 unit tests
- `src/contract.mjs` — Soroban RPC: state reads, `spend`, invoice register/pay, error mapping
- `src/agent-loop.mjs` — task parser/planner (rule-based + optional LLM), injection detector, decision trace
- `src/merchant.mjs` — 402-style invoices, Horizon verification, replay protection
- `src/policy.mjs` / `src/agent.mjs` — off-chain policy engine + payment service
- `src/server.mjs` + `public/index.html` — dashboard/API, localhost + token-guarded writes
- `live/` — static live contract verifier (GitHub Pages), reads Soroban RPC in-browser

Only JS dependency: `@stellar/stellar-sdk`.

### API (write endpoints need the dashboard token)

| Endpoint | Description |
|---|---|
| `GET /` | Dashboard (injects the local API token) |
| `GET /api/state` · `GET /api/contract/state` | Balances, policy, live contract state, audit log |
| `POST /api/agent/task` | Natural-language task → quote → invoice → pay → data |
| `POST /api/agent/injection-demo` | Poisoned data; contract blocks the stranger payment |
| `POST /api/demo/invoice-flow` | Register → tamper ✗ → pay ✓ → replay ✗ |
| `POST /api/demo/contract-oversized` · `/contract-stranger` | Contract rejection demos |
| `POST /api/policy` · `POST /api/approvals/:id/approve` | Policy update · human approval |
| `GET /api/merchant/data` · `POST /api/merchant/redeem` | 402-style invoice · redeem once |

## Security notes

An independent security audit (2026-12-16) reviewed this codebase; the
findings were fixed and regression-tested (`test/security-fixes.test.mjs`):

- **Constructor initialization** — owner/agent/token/caps are set atomically
  at contract creation; there is no deploy-then-initialize race to front-run.
- **Localhost-only server, token never leaves loopback** — binds `127.0.0.1`
  by default (`HOST` to override). The dashboard page embeds the write-API
  token, so `GET /` and the read APIs are served only to requests that
  actually arrived over loopback (socket address checked, not just
  forgeable Host/Origin headers). Every `POST /api/*` additionally requires
  the per-process `x-apg-token`, JSON content-type, and a localhost
  Host/Origin (CSRF guard). Request bodies are capped at 64 KB; invoice
  creation is rate-limited and expired invoices are pruned.
- **Redeem is fully bound** — the merchant releases data only for a
  transaction that provably is an allowance-guard `spend`/`spend_invoice`
  call on the expected contract, paying at least the invoice price to this
  merchant (decoded invocation parameters *and* asset balance changes),
  from the agent wallet, after the invoice was created. Old transactions,
  dust invocations and other contracts are rejected; each invoice and each
  tx hash redeems exactly once (atomic claim, no double-redeem race).
- **Owner/agent key separation** — the server holds only the agent secret
  plus the owner's public address; the owner secret lives in gitignored
  `.env.owner`, read only by deploy/owner scripts. Env files are written
  preserving unknown keys and forced to mode 600.
- **Race-safe caps, fail-closed store** — daily-cap spend is reserved
  synchronously before signing (no check-then-spend race), pending
  approvals are claimed atomically, the JSON store writes via tmp+rename,
  and a corrupt store file refuses payments instead of resetting caps.
- **No budget, no blank cheque** — an agent task without a stated budget
  still needs human approval above 3 XLM; it never pays the merchant's
  price automatically.
- **Pinned live-page SDK** — `live/stellar-sdk.min.js` is a verbatim copy
  of the `@stellar/stellar-sdk` 14.6.1 dist bundle (sha256
  `e229641d…b74b`, license alongside), not a CDN fetch.
- **Claim hygiene** — rejections evaluated in simulation are labelled
  `SIMULATION` in the audit log; only submitted transactions are `ON-CHAIN`.
- Secrets live only in gitignored `.env` / `.env.owner` (mode 600);
  testnet keys only, the code refuses mainnet.

## Limitations (honest WIP)

- The off-chain policy layer (approval threshold) runs in the agent's signing
  service; hard caps/allowlist/invoice binding are chain-enforced, but a
  compromised host could still spend *within* the on-chain envelope on
  merchant-issued invoices.
- The 402 flow is a **402-style** pay-per-call demo, not yet x402-protocol
  interoperable; the invoice binding is our own on-chain primitive.
- Single agent, single merchant, JSON-file store; dashboard is a local demo
  (token-guarded, localhost-only — still not a production service).
- Merchant data payload is a demo signal, not a real data product.
- Contract is unaudited hackathon code; instance storage only — Soroban
  state TTL must be extended periodically or an idle vault archives
  (`npm run extend-ttl` extends instance + wasm entries ~30 days,
  permissionlessly, no redeploy). Testnet use only.

## Roadmap

1. x402-protocol-compatible responses on top of intent-bound invoices
2. Multi-agent budgets, spend analytics from contract events
3. Session keys / smart-account integration with scoped, expiring agent keys
4. Approval via mobile push / Telegram; anomaly alerts on blocked attempts
5. Mainnet launch with audited contracts

## Docs

- [`BUILD_LOG.md`](BUILD_LOG.md) — what was built during the hackathon, with txs
- [`docs/rules-check.md`](docs/rules-check.md) — official rules verification
- [`docs/demo-script-v2.md`](docs/demo-script-v2.md) — demo video script
- `deployment.json` / `deployment-usdc.json` — contract IDs and deployment txs

## License

MIT — see `LICENSE`.
