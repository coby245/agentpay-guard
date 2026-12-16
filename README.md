# AgentPay Guard — on-chain purchase mandate for AI agents

**Problem:** an AI agent that can pay needs a budget it cannot break — and a
purpose it cannot invent. Hand it an unlimited wallet and one buggy loop or
prompt injection can drain it; hand it only caps and it can still spend the
whole allowance on the wrong thing.

![AgentPay Guard dashboard](docs/assets/dashboard.png)

**▶ Live contract verifier (reads the real testnet vault in your browser):**
https://coby245.github.io/agentpay-guard/live/
**▶ Demo video:** 92s screen-recorded dashboard run (agent task + injection
containment) — linked from the DoraHacks submission; script in
[`docs/demo-script-v2.md`](docs/demo-script-v2.md).

**Verify it yourself in 1 minute — 3 proof links (Stellar testnet):**

1. Contract v4 (invoice-only): [`CDMV3TQY…LCZHDQ`](https://stellar.expert/explorer/testnet/contract/CDMV3TQYO26VHUI4SVUQDGHTVFM7GK2QNK2ME5L5HTQOXJDRO5LCZHDQ)
   — owner registered a **buyer mandate** (merchant + purpose
   `premium-market-signal` + max 20 XLM + expiry):
   [`b9add54b…a946`](https://stellar.expert/explorer/testnet/tx/b9add54b5a72af4176011e463f3854887a795adcd9dac5cf69eb01fe6366a946)
2. Agent pays a mandate-bound invoice (1.5 XLM):
   [`8ee802e3…cb88`](https://stellar.expert/explorer/testnet/tx/8ee802e31a3aab7110107b9aaa6fb4e5e218c4a1e046045ad1197f0a33eecb88)
   — direct `spend()` is rejected (`InvoiceOnlyMode`), an invoice for an
   unmandated purpose is rejected (`MandateMismatch`), replay is rejected
   (`InvoiceAlreadyUsed`), tampered amount is rejected (`InvoiceMismatch`).
3. Same vault denominated in **Circle testnet USDC**: mandate invoice paid
   0.5 USDC [`f1540b33…dfc3c`](https://stellar.expert/explorer/testnet/tx/f1540b33dd867f848952a658d67da1645583e6fa5b431a16c415220ab94dfc3c),
   plus a real **x402** pay-per-call flow policy-gated by the vault
   (see [`x402/`](x402/README.md)).

**Run it (one command):**

```bash
npm install && npm start   # dashboard at http://127.0.0.1:4020
```

Built for **Stellar Hacks: Full Orbit** (Dec 2026). Testnet only — no real funds.

## What it is

AgentPay Guard gives an agent an **allowance, not a wallet**, enforced by a
Soroban vault contract plus a human-in-the-loop policy layer:

- **On-chain purchase mandate + invoice-only vault (v4, the differentiator)**
  — the owner (buyer) registers a mandate on-chain (`register_mandate`:
  merchant + purpose hash + max total amount + expiry, owner-authorized).
  The merchant can only invoice against that mandate (`register_invoice`
  must match merchant + purpose, fit the remaining mandate budget, and
  expire no later than the mandate), and the agent can only pay such an
  invoice, exactly once (`spend_invoice`). **Direct `spend()` is rejected
  (`InvoiceOnlyMode`)** — there is no path around the mandate. Invented
  purpose → `MandateMismatch`; cumulative spend past the mandate max →
  `MandateExceeded`; revoked/expired mandate → `MandateRevoked` /
  `MandateExpired`; replay → `InvoiceAlreadyUsed`; tampered amount →
  `InvoiceMismatch`. Purpose is bound to *buyer* authority, not merchant
  or agent say-so.
- **Layered caps** — per-transaction cap (10 XLM), daily cap (25 XLM, UTC day),
  merchant allowlist, and per-merchant daily sub-caps (5 XLM/day) inside the
  global caps. Owner can pause, change limits, rotate/revoke the agent and
  withdraw at any time. Owner/agent/token/caps are set in the contract
  **constructor**, so there is no uninitialized window to front-run.
- **Agent loop with decision trace** — natural-language task ("Buy the premium
  XLM market signal, budget max 3 XLM") → 402-style quote → budget decision →
  merchant invoices against the buyer mandate on-chain → agent pays the
  exact invoice → merchant verifies on Horizon → data released. Planner is rule-based offline
  by default, LLM-pluggable via env (`LLM_API_KEY`/`LLM_API_URL`); the
  dashboard shows which planner is active, and the pay/reject decision is
  always deterministic — an LLM cannot widen the budget.
- **Injection containment demo** — poisoned merchant data fools the agent into
  attempting a 50 XLM payment to a stranger; the contract rejects it
  (`InvoiceOnlyMode` — direct spend no longer exists as a path). To be
  precise: this does not "prevent prompt injection" — it **limits the
  financial damage of a compromised or injected agent** to what the buyer
  mandated: this merchant, this purpose, this total, before this expiry.
- **Token-generic vault, proven twice** — XLM vault, Circle testnet USDC vault
  (same wasm), plus an earlier self-issued APGUSD vault. Any SEP-41 token works.
- **x402 pay-per-call, policy-gated** — [`x402/`](x402/README.md) runs the real
  `@x402/stellar` exact scheme in Circle testnet USDC through Coinbase's
  facilitator; before signing, the client reads the vault policy on-chain
  and refuses payments that break it. Honest scope: the gate enforces policy
  at signing time in the client — the vault is the policy source, not the
  x402 settlement payer (see x402 README limitations).
- **guardedFetch SDK** — [`sdk/guarded-fetch.mjs`](sdk/guarded-fetch.mjs): one
  function, `guardedFetch(url, { maxAmount, purpose, pay })`, returns
  allow/reject + receipt; over-budget 402 quotes are rejected before any
  payment is attempted.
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
- **OrbitGuard-402** (this hackathon) does x402 signer-firewall policy with
  session keys — strong protocol fidelity, policy at signing time.

AgentPay Guard deliberately extends that base in three ways:

1. **Buyer mandate, enforced in the vault** — caps limit *how much*; our
   mandate also binds *what for* and *whose authority*: purpose + merchant +
   cumulative max + expiry are registered by the buyer on-chain, invoices
   outside it cannot even be registered, and invoice-only mode removes the
   direct-spend path entirely. Signer-firewall policy (OrbitGuard) can be
   bypassed by a compromised host holding the key; vault state cannot.
2. **Per-merchant sub-caps** nested inside global caps, enforced on-chain.
3. **Containment demonstrated, not asserted** — direct-spend, outside-mandate,
   tamper, replay and injection attempts all run against the live contract
   with real error codes and tx hashes (proof matrix below), plus a
   judge-verifiable live page.

## Judging criteria mapping

- **Working product (30)** — clone, `npm install && npm start`, dashboard runs
  the full loop on Stellar testnet: agent task → 402-style quote → merchant
  invoices against the buyer mandate → agent pays exact invoice from the
  invoice-only Soroban vault → merchant verifies on Horizon → data released.
  `node scripts/demo-mandate.mjs` replays the 6-step proof run. Live contract
  verifier: https://coby245.github.io/agentpay-guard/live/ — contract IDs and
  tx hashes under "Live testnet evidence" below.
- **Innovation (25)** — not another agent wallet: the buyer registers a
  purchase mandate on-chain (merchant + purpose + cumulative max + expiry),
  the vault is invoice-only so no direct-spend path exists, and every escape
  hatch (direct spend, invented purpose, tamper, replay, injection) is
  rejected by contract state, demonstrated live.
- **Market fit (25)** — anyone deploying agents that buy API calls, data or
  compute needs a kill-switch budget the owner controls while the agent
  transacts autonomously inside it; merchants get single-use, amount-exact
  payment intents instead of trusting agent-chosen amounts. The vault is
  token-generic (any SEP-41), proven with Circle testnet USDC, so the same
  guard works for USDC in production. The x402 flow in `x402/` shows the
  same policy gating real x402 settlement, and `guardedFetch` is the
  one-function surface agent developers actually call.
- **Code quality (20)** — 20 Soroban contract unit tests + 48 JS unit tests + 6 x402 policy-gate tests (incl. security-audit regression tests),
  small single-responsibility modules, one JS dependency, secrets only in
  gitignored `.env`, constructor-initialized contract (no front-run window),
  localhost-only token-guarded write API, honest limitations below.

## Live testnet evidence

| Item | Value |
|---|---|
| **Soroban contract v4 (XLM, invoice-only + buyer mandate)** | [`CDMV3TQYO26VHUI4SVUQDGHTVFM7GK2QNK2ME5L5HTQOXJDRO5LCZHDQ`](https://stellar.expert/explorer/testnet/contract/CDMV3TQYO26VHUI4SVUQDGHTVFM7GK2QNK2ME5L5HTQOXJDRO5LCZHDQ) |
| **Circle USDC vault v4 (same wasm)** | [`CAF7RTARTHVYZLGNF2OQESPPDLVUZLEODFSZ6KBW24K5EML6TF7XPDC4`](https://stellar.expert/explorer/testnet/contract/CAF7RTARTHVYZLGNF2OQESPPDLVUZLEODFSZ6KBW24K5EML6TF7XPDC4) |
| Wasm hash (v4) | `a7d6f6180ab4fac27a5dedf80c335575c551d39b18acf6a02fdb10c3c096f9aa` |
| Buyer mandate (XLM): merchant + `premium-market-signal` + max 20 XLM | id `05a64fb2baa7d0a8…`, registered [`b9add54b…`](https://stellar.expert/explorer/testnet/tx/b9add54b5a72af4176011e463f3854887a795adcd9dac5cf69eb01fe6366a946) |
| Mandate invoice paid 1.5 XLM | [`8ee802e3…`](https://stellar.expert/explorer/testnet/tx/8ee802e31a3aab7110107b9aaa6fb4e5e218c4a1e046045ad1197f0a33eecb88) |
| Buyer mandate (USDC, max 4) + invoice paid 0.5 USDC | [`c2c40f68…`](https://stellar.expert/explorer/testnet/tx/c2c40f6862277b958ad868a9a54008f1996648c81492f875386a7a1545a006b6) / [`f1540b33…`](https://stellar.expert/explorer/testnet/tx/f1540b33dd867f848952a658d67da1645583e6fa5b431a16c415220ab94dfc3c) |
| x402 settlement (policy-gated, Circle USDC) | see [`x402/README.md`](x402/README.md) evidence table |
| Contract v3 (intent-bound invoices, superseded) | `CAW4O222CUZUNNJNDYOMVD5E5QFUVDGSQIQEBPE4AE4PFPC53X2OCXBH` |
| Contract v2 / v1 (superseded) | `CCGON6IVZNSNJOZXM23LH4LIJP5YWMLKA5W47ZD4CKZJVGOHUHE46D2V` / `CAJ4TNUWEYGVUOUNWJBNES4TIYGFD27NDXA5W4LOMHY6DOQVBT6LVF6H` |
| Owner / agent / merchant wallets | `GCZ7NHW6…6RT` / `GADTBPEM…XUQ` / `GCQ4WP3E…6Q` (full in `deployment.json`) |

### Proof matrix — claim → test → on-chain evidence

| Claim | Contract test | Live evidence (testnet) |
|---|---|---|
| Direct `spend()` cannot bypass invoices | `invoice_only_mode_rejects_direct_spend_but_pays_mandate_invoice` | simulation reject `InvoiceOnlyMode` (XLM + USDC vaults, `deployment*.json` demoEvidence) |
| Merchant cannot invent purpose/amount outside buyer mandate | `merchant_cannot_issue_invoice_outside_buyer_mandate` | simulation reject `MandateMismatch` (both vaults) |
| Mandate budget is cumulative across invoices | `mandate_budget_is_cumulative_across_invoices` | mandate `spent` 1.5/20 XLM after paid invoice (live page reads it) |
| Revoked/expired mandate blocks payment | `revoked_or_expired_mandate_blocks_registration_and_payment` | — (test only; demo mandate left live) |
| Invoice pays exactly once; tamper/replay rejected | `invoice_bound_spend_pays_exactly_once`, `invoice_amount_or_merchant_tampering_is_rejected` | paid [`8ee802e3…`](https://stellar.expert/explorer/testnet/tx/8ee802e31a3aab7110107b9aaa6fb4e5e218c4a1e046045ad1197f0a33eecb88); rejects `InvoiceMismatch` / `InvoiceAlreadyUsed` |
| Caps + per-merchant sub-cap still stack on invoice spend | `invoice_spend_still_obeys_caps`, `merchant_sub_cap_*` | live page: caps 10/25, sub-cap 5/day |
| x402 payment gated by vault policy before signing | `x402/policy-gate.test.mjs` (6 tests) | settlement tx in [`x402/README.md`](x402/README.md); over-cap blocked pre-signing |

Rejected-at-simulation evidence (nothing signed/submitted, by design) is
recorded in [`deployment.json`](deployment.json) /
[`deployment-usdc.json`](deployment-usdc.json) `demoEvidence`, and re-runnable
any time with `node scripts/demo-mandate.mjs`.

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
3. **Buyer-mandate flow** — direct spend ✗ → outside-mandate invoice ✗ →
   register → tamper ✗ → pay ✓ → replay ✗
4. **Try 50 XLM / stranger** — contract rejections; **try 8 XLM** — human approval

### Build & deploy your own vault (testnet)

Requirements: Rust + `wasm32v1-none` target + Stellar CLI ≥ 23.

```bash
rustup target add wasm32v1-none
stellar contract build --manifest-path contracts/Cargo.toml
npm run deploy:contract    # XLM vault v4: invoice-only + allowlist + deposit + buyer mandate
npm run deploy:usdc-vault  # Circle USDC vault v4 + mandate + proof run (faucet: faucet.circle.com)
node scripts/demo-mandate.mjs  # 6-step mandate proof run against deployment.json
npm start
```

Other commands:

```bash
npm test               # 48 JS unit tests (policy, merchant, agent loop, injection, audit fixes, guardedFetch)
npm run test:contract  # 20 Soroban contract unit tests (cargo test)
cd x402 && npm test    # 6 x402 policy-gate unit tests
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
│  (planner)  │  spend_invoice(id)  │  pay-per-call│                     │ invoice-only ·   │
│             │ ────────────────────────────────────────────────────────▶ │ buyer mandate ·  │
└─────────────┘                     │  verify tx   │                     │ caps · sub-caps  │
       ▲                            │  on Horizon  │                     │ invoices · pause │
┌──────┴──────┐  approve / block    └──────────────┘                     └──────────────────┘
│ Policy      │  (off-chain UX layer, audit log with provenance labels)
│ engine      │
└─────────────┘
```

- `contracts/allowance-guard/src/lib.rs` — Soroban contract (Rust, soroban-sdk 30):
  constructor init (incl. `invoice_only`), `register_mandate`/`revoke_mandate`,
  `register_invoice`, `spend_invoice`, direct `spend` (rejected when
  invoice-only), owner controls, views; 20 unit tests
- `src/contract.mjs` — Soroban RPC: state/mandate reads, mandate + invoice register/pay, error mapping
- `sdk/guarded-fetch.mjs` — one-function agent SDK surface (allow/reject/receipt)
- `x402/` — real `@x402/stellar` pay-per-call, policy-gated by the USDC vault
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
| `POST /api/demo/invoice-flow` | Direct spend ✗ → outside-mandate ✗ → register → tamper ✗ → pay ✓ → replay ✗ |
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
  service; caps/allowlist/mandate/invoice binding are chain-enforced, but a
  compromised host could still pay mandate-conforming invoices up to the
  mandate max — that is exactly the authority the buyer granted, no more.
- The dashboard merchant flow is **402-style**; real x402 settlement lives in
  `x402/`, where the vault policy gates signing in the client but the vault
  is not the settlement payer (standard x402 exact settles from the payer
  account; see `x402/README.md`). Vault-funded, fully chain-enforced spends
  are the mandate-invoice path.
- Single agent, single merchant, JSON-file store; dashboard is a local demo
  (token-guarded, localhost-only — still not a production service).
- Merchant data payload is a demo signal, not a real data product.
- Contract is unaudited hackathon code; instance storage only — Soroban
  state TTL must be extended periodically or an idle vault archives
  (`npm run extend-ttl` extends instance + wasm entries ~30 days,
  permissionlessly, no redeploy). Testnet use only.

## Roadmap

1. Vault-as-payer x402 via Soroban custom account (`__check_auth`), so
   mandate enforcement and x402 settlement are the same transaction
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
