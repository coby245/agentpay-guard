# AgentPay Guard — on-chain purchase mandate for AI agents

[![CI](https://github.com/coby245/agentpay-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/coby245/agentpay-guard/actions/workflows/ci.yml)
[![Judge E2E (Stellar testnet)](https://github.com/coby245/agentpay-guard/actions/workflows/judge-e2e.yml/badge.svg)](https://github.com/coby245/agentpay-guard/actions/workflows/judge-e2e.yml)

## Same merchant. Same price. Wrong invoice hash. Blocked.

AgentPay Guard lets developers authorize an AI agent to buy a specific API product on Stellar.
The buyer registers a purchase hash before the merchant invoices the agent.
The Soroban vault checks that hash at invoice registration and again at payment.

### Try the v6.1 comparison

From this checkout with Node.js 20+ run `npm run live` and open
[127.0.0.1:4021](http://127.0.0.1:4021/). Click **Run comparison**.
No install, wallet or signature is needed for the browser demo. It needs network access to Stellar testnet.
The [hosted verifier](https://coby245.github.io/agentpay-guard/live/) may still show the earlier version.

To make a portable HTML copy with the SDK embedded, run
`node scripts/standalone.mjs` once from the repository root. Open the generated
`AgentPay-Guard-v6.1.html` in Chrome. Internet access is still required for RPC.

![Three unsigned invoice registration simulations on Stellar testnet](docs/assets/comparison-v61.png)

All three simulations use the same merchant, mandate, expiry and price (1.5 XLM).
The contract accepts the original hash. Changing only the query to `tier=pro`
or only the SKU to `premium-market-signal-pro` produces a different hash.
Each changed invoice returns `MandateMismatch` (#16). No payment is sent.
See [what other spending controls check](docs/competition.md).

The browser uses three fixed hashes. To compute them independently from the original
purchase descriptor and repeat the unsigned testnet simulations, run

```sh
npm ci
npm run compare
```

Exit 0 requires all expected verdicts from one ledger. Exit 2 indicates expected
verdicts across different ledgers. Rerun to compare a single snapshot.
Exit 1 indicates a failed or inconclusive check. See [the recorded comparison](docs/evidence-v61.json).
The 3 XLM bound in this descriptor is checked by the application. The vault
enforces the 20 XLM cumulative mandate and its own spending caps.
The vault compares hashes supplied by callers. It cannot verify the service delivered.
A testnet reset or expired mandate can make the comparison inconclusive.
The next command sequence creates a fresh deployment and submits testnet transactions.

### Reproduce the v6 proof on Stellar testnet

With Node.js 20+ and network access, run these commands in a fresh clone.

```sh
npm ci
npm run judge
```

This creates disposable testnet wallets and a separate invoice-only vault
using the bundled v4 contract. Friendbot and RPC availability affect run time.
No Rust, existing wallet or dashboard setup is required.

**Recorded v2 commitment run · 16 Dec 2026 · 50 seconds**

[registerMandate · c30d8d9663](https://stellar.expert/explorer/testnet/tx/c30d8d96636e5c479a036269d4b2c2ea1af23d97c98e454834231d535d724a34) → [registerInvoice · a6953d110a](https://stellar.expert/explorer/testnet/tx/a6953d110a4628f352641b35d39a70f0228ef042621c31ca726751ffbb7dfef5) → [payInvoice · 79f0a8ef62](https://stellar.expert/explorer/testnet/tx/79f0a8ef62e948e999d03d930181983060f5127bb938df60dd21f26a7df05e21)

The buyer committed to a market signal with an empty canonical query.
The 1.5 XLM invoice was paid once. Direct spending, a changed SKU and endpoint,
and replay were rejected in simulation. Reconstruct the hash and test a
query change offline with `node --test test/recorded-proof.test.mjs`.
See the [video guide](docs/demo-v6.md) and [developer pilot](docs/pilot.md).

### Earlier reference deployments

These XLM and USDC examples use **v1** purchase descriptors. Canonical query
binding was added in v2. The expandable **More tests** section uses this older reference vault.
Each fresh judge run creates a separate deployment.

1. Contract v4 (invoice-only): [`CDMV3TQY…LCZHDQ`](https://stellar.expert/explorer/testnet/contract/CDMV3TQYO26VHUI4SVUQDGHTVFM7GK2QNK2ME5L5HTQOXJDRO5LCZHDQ)
   — owner registered a **buyer mandate** over a canonical purchase
   commitment (network+asset+merchant+method+origin+path+SKU+amount
   bound+expiry, max 20 XLM):
   [`4794708d…9c2`](https://stellar.expert/explorer/testnet/tx/4794708d8e16967b6c7c234a6ec40d5a7f95514652b444fe869da3993a1399c2)
2. Agent pays a mandate-bound invoice (0.5 XLM, v1):
   [`dfcc6644…ff2`](https://stellar.expert/explorer/testnet/tx/dfcc664458b044aded3f197cb34a95b5552b2c761954c8b29b9639dde54cdff2)
   — **Simulation results:** direct `spend()` is rejected (`InvoiceOnlyMode`), an invoice for a
   tampered SKU/endpoint is rejected (`MandateMismatch`), replay is
   rejected (`InvoiceAlreadyUsed`), tampered amount is rejected
   (`InvoiceMismatch`).
3. Separate vault denominated in **Circle testnet USDC** (commitment mandate
   [`c6c27363…434`](https://stellar.expert/explorer/testnet/tx/c6c27363da0c291f7778ac3f77f34d85e7344d5f6eccfc79211f2a0dbbced434)),
   plus a real **x402** pay-per-call flow with a client-side policy check before the payer account signs
   (settlement [`74a76c3b…683`](https://stellar.expert/explorer/testnet/tx/74a76c3b853253d9fabcb048afaaae596828daf7b5ab01f656cd803045e51683);
   see [`x402/`](x402/README.md)).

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
  (`InvoiceOnlyMode`)** — this applies while the owner keeps invoice-only mode enabled. Invented
  purpose → `MandateMismatch`; cumulative spend past the mandate max →
  `MandateExceeded`; revoked/expired mandate → `MandateRevoked` /
  `MandateExpired`; replay → `InvoiceAlreadyUsed`; tampered amount →
  `InvoiceMismatch`. Purpose is bound to *buyer* authority, not merchant
  or agent say-so.
- **Canonical purchase commitment (v2)** — the mandate `purpose_hash` is
  not a label hash: it commits to network, asset, merchant, method,
  canonical origin, path, canonical query string, SKU/body hash,
  per-purchase amount bound and expiry (v1 descriptors already
  registered on-chain still verify byte-for-byte) ([`docs/purchase-commitment.md`](docs/purchase-commitment.md),
  [`sdk/purchase-commitment.mjs`](sdk/purchase-commitment.mjs)). Same
  label, different endpoint/SKU/asset → different hash → invoice cannot
  register (`MandateMismatch`).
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
  (same wasm), plus an earlier self-issued APGUSD vault. Other SEP-41 tokens require integration testing.
- **x402 pay-per-call, policy-gated** — [`x402/`](x402/README.md) runs the real
  `@x402/stellar` exact scheme in Circle testnet USDC through Coinbase's
  facilitator; before signing, the client reads the vault policy on-chain
  and refuses payments that break it. Honest scope: the gate enforces policy
  at signing time in the client — the vault is the policy source, not the
  x402 settlement payer (see x402 README limitations).
- **guardedFetch SDK + MCP server** — [`sdk/guarded-fetch.mjs`](sdk/guarded-fetch.mjs):
  one function, `guardedFetch(url, { maxAmount, purpose, commitment, pay })`,
  returns allow/reject + receipt; over-budget 402 quotes are rejected
  before any payment is attempted. [`mcp/server.mjs`](mcp/README.md)
  exposes `guarded_fetch` + `mandate_status` to Claude/Cursor-style hosts;
  `guarded_fetch` requires `mandateId` + commitment and verifies them
  against the on-chain mandate before any payment webhook is called.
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
- **Stellar-Policy-Pay** (adjacent, pre-dates this hackathon window) explores
  Stellar payment APIs with policy review workflows.
- **AP2 (Agent Payments Protocol)** standardizes signed Checkout/Payment
  Mandates off-chain ([spec](https://ap2-protocol.org/ap2/specification/));
  AgentPay Guard is a contract-enforced analogue, not an AP2
  implementation — mapping in
  [`docs/purchase-commitment.md`](docs/purchase-commitment.md#mapping-to-ap2-agent-payments-protocol).

AgentPay Guard deliberately extends that base in three ways:

1. **Buyer mandate, enforced in the vault** — caps limit *how much*; our
   mandate also binds *what for* and *whose authority*: purpose + merchant +
   cumulative max + expiry are registered by the buyer on-chain, invoices
   outside it cannot even be registered, and invoice-only mode removes the
   direct-spend path entirely. The agent key alone cannot change the buyer mandate.
2. **Per-merchant sub-caps** nested inside global caps, enforced on-chain.
3. **Containment demonstrated, not asserted** — direct-spend, outside-mandate,
   tamper, replay and injection attempts all run against the live contract
   with simulation codes for rejects and transaction hashes for payments, plus a
   judge-verifiable live page.

## Market evidence — developer demand remains unvalidated

The *problem* (agents need buyer-set spend authority, not unlimited
credentials) is being built into production payment products:

- **AP2** defines Checkout/Payment Mandates so merchants and processors can
  verify a purchase was authorized ([spec](https://ap2-protocol.org/ap2/specification/)).
- **Visa Intelligent Commerce** lets consumers set spending limits and
  conditions for agent transactions
  ([Visa](https://investor.visa.com/news/news-details/2025/Find-and-Buy-with-AI-Visa-Unveils-New-Era-of-Commerce/default.aspx)).
- **Mastercard Agent Pay for Machines** gives agents a task + spending
  limit over x402, with signed payment vouchers
  ([Mastercard](https://www.mastercard.com/ie/en/news-and-trends/press/2026/october/Mastercard-Agent-Pay-for-Machines-in-action.html)).
- **Stripe Treasury for agents** reports 24,000+ businesses giving agents
  financial-data access, with limits and human approval for money movement
  ([Stripe](https://stripe.com/blog/give-your-agents-controlled-access-to-analyze-your-data-and-move-funds)).

That is evidence the control layer is a real product requirement. It is
**not** evidence anyone will pay for this specific Stellar vault: we have
no customers, no pricing test and no willingness-to-pay data, and we do
not claim any. The credible wedge is narrow: an open-source, on-chain
purchase-mandate vault + SDK/MCP surface for teams letting agents spend
USDC on Stellar without unrestricted wallet authority.

## Judging criteria mapping

- **Working product (30)** — compare three invoice registrations with `npm run live`, or reproduce the testnet payment with `npm run judge`.
  The local dashboard has its own wallets and requires its own deployment for writes.
- **Innovation (25)** — buyer-authorized purchase hashes and cumulative budgets
  are enforced on invoices in the vault. The contract compares hashes.
  Clients construct the descriptor and the merchant delivers the service.
- **Market fit (25)** — our initial users would be developers of agents buying
  paid API calls. The [pilot](docs/pilot.md) tests this hypothesis.
  x402 checks policy on the client before signing. Production readiness and
  willingness to pay remain unproven.
- **Code quality (20)** — JS, x402 and Soroban tests plus a separate
  [testnet workflow](.github/workflows/judge-e2e.yml).
  Linux CI checks POSIX file permissions. Windows skips that subtest only.

## Live testnet evidence

| Item | Value |
|---|---|
| **Soroban contract v4 (XLM, invoice-only + buyer mandate)** | [`CDMV3TQYO26VHUI4SVUQDGHTVFM7GK2QNK2ME5L5HTQOXJDRO5LCZHDQ`](https://stellar.expert/explorer/testnet/contract/CDMV3TQYO26VHUI4SVUQDGHTVFM7GK2QNK2ME5L5HTQOXJDRO5LCZHDQ) |
| **Circle USDC vault v4 (same wasm)** | [`CAF7RTARTHVYZLGNF2OQESPPDLVUZLEODFSZ6KBW24K5EML6TF7XPDC4`](https://stellar.expert/explorer/testnet/contract/CAF7RTARTHVYZLGNF2OQESPPDLVUZLEODFSZ6KBW24K5EML6TF7XPDC4) |
| Wasm hash (v4) | `a7d6f6180ab4fac27a5dedf80c335575c551d39b18acf6a02fdb10c3c096f9aa` |
| Buyer mandate (XLM): canonical purchase commitment + max 20 XLM | id `a0a8a6636d77cc90…`, registered [`4794708d…`](https://stellar.expert/explorer/testnet/tx/4794708d8e16967b6c7c234a6ec40d5a7f95514652b444fe869da3993a1399c2) |
| Mandate invoice paid (v1, 0.5 XLM) | [`dfcc6644…`](https://stellar.expert/explorer/testnet/tx/dfcc664458b044aded3f197cb34a95b5552b2c761954c8b29b9639dde54cdff2) (earlier label-hash mandate: [`8ee802e3…`](https://stellar.expert/explorer/testnet/tx/8ee802e31a3aab7110107b9aaa6fb4e5e218c4a1e046045ad1197f0a33eecb88)) |
| Buyer mandate (USDC v1 commitment, max 4) | id `8dc7a3b4adcbde9e…`, registered [`c6c27363…`](https://stellar.expert/explorer/testnet/tx/c6c27363da0c291f7778ac3f77f34d85e7344d5f6eccfc79211f2a0dbbced434) (earlier invoice paid 0.5 USDC [`f1540b33…`](https://stellar.expert/explorer/testnet/tx/f1540b33dd867f848952a658d67da1645583e6fa5b431a16c415220ab94dfc3c)) |
| x402 settlement (policy-gated, Circle USDC) | see [`x402/README.md`](x402/README.md) evidence table |
| Contract v3 (intent-bound invoices, superseded) | `CAW4O222CUZUNNJNDYOMVD5E5QFUVDGSQIQEBPE4AE4PFPC53X2OCXBH` |
| Contract v2 / v1 (superseded) | `CCGON6IVZNSNJOZXM23LH4LIJP5YWMLKA5W47ZD4CKZJVGOHUHE46D2V` / `CAJ4TNUWEYGVUOUNWJBNES4TIYGFD27NDXA5W4LOMHY6DOQVBT6LVF6H` |
| Owner / agent / merchant wallets | `GCZ7NHW6…6RT` / `GADTBPEM…XUQ` / `GCQ4WP3E…6Q` (full in `deployment.json`) |

### Proof matrix — claim → test → command → expected → on-chain evidence

| Claim | Test | Command | Expected | Evidence (transaction / simulation / test) |
|---|---|---|---|---|
| Direct `spend()` cannot bypass invoices | `invoice_only_mode_rejects_direct_spend_but_pays_mandate_invoice` | `npm run judge` step 1 | reject `InvoiceOnlyMode` | simulation reject (XLM + USDC vaults, `deployment*.json` demoEvidence) |
| Different purchase hash is refused at registration | `merchant_cannot_issue_invoice_outside_buyer_mandate` + `test/purchase-commitment.test.mjs` | `npm run judge` step 2 (tampered SKU/endpoint) | reject `MandateMismatch` | simulation reject (both vaults) |
| Mandate budget is cumulative across invoices | `mandate_budget_is_cumulative_across_invoices` | `node scripts/demo-mandate.mjs` | `spent` increases, never exceeds max | mandate `spent` on live page / `deployment.json` |
| Revoked/expired mandate blocks payment | `revoked_or_expired_mandate_blocks_registration_and_payment` | `npm run test:contract` | reject `MandateRevoked`/`MandateExpired` | — (test only; demo mandate left live) |
| Invoice pays exactly once; tamper/replay rejected | `invoice_bound_spend_pays_exactly_once`, `invoice_amount_or_merchant_tampering_is_rejected` | `npm run judge` steps 3–5 | pay tx, then reject `InvoiceAlreadyUsed` | paid [`dfcc6644…`](https://stellar.expert/explorer/testnet/tx/dfcc664458b044aded3f197cb34a95b5552b2c761954c8b29b9639dde54cdff2); simulation: `InvoiceAlreadyUsed` in judge, `InvoiceMismatch` in the separate demo-mandate run |
| Caps + per-merchant sub-cap still stack on invoice spend | `invoice_spend_still_obeys_caps`, `merchant_sub_cap_*` | live verifier | caps 10/25, sub-cap 5/day shown from chain | live page reads caps from Soroban RPC |
| x402 payment gated by vault policy + mandate before signing | `x402/policy-gate.test.mjs` (13 tests) | `cd x402 && npm run demo` | over-cap/mandate mismatch blocked pre-signing; $0.01 settles; replay 402 | settlement [`74a76c3b…`](https://stellar.expert/explorer/testnet/tx/74a76c3b853253d9fabcb048afaaae596828daf7b5ab01f656cd803045e51683) |

Rejected-at-simulation evidence (nothing signed/submitted, by design) is
recorded in [`deployment.json`](deployment.json) /
[`deployment-usdc.json`](deployment-usdc.json) `demoEvidence`, and reproducible
with a locally deployed vault and matching wallets using `node scripts/demo-mandate.mjs`.

## How to run

For the unsigned CLI or browser comparison see [Try v6.1](#try-the-v61-comparison). The following commands use testnet wallets.

Requirements: Node.js ≥ 20.

```bash
npm install
npm run judge      # fresh-clone proof: wallets -> deploy -> mandate -> pay/rejects (tx hashes printed)
npm start          # separate dashboard at http://127.0.0.1:4020
```

On first start the app creates Stellar **testnet** wallets (owner/agent/
merchant), funds them via Friendbot, and stores secrets in `.env` (gitignored,
POSIX mode 600). The dashboard connects to the deployed testnet contract in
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
npm test               # JS tests (policy, merchant, agent loop, injection, audit fixes, guardedFetch, commitment, MCP)
npm run test:contract  # 20 Soroban contract unit tests (cargo test)
(cd x402 && npm ci && npm test)    # 13 x402 policy-gate unit tests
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
- `sdk/purchase-commitment.mjs` — canonical purchase commitment (purpose_hash)
- `sdk/guarded-fetch.mjs` — one-function agent SDK surface (allow/reject/receipt)
- `mcp/server.mjs` — stdio MCP tools `guarded_fetch` + `mandate_status`
- `scripts/judge.mjs` — one-command fresh-clone bootstrap + proof
- `contracts/allowance-guard.wasm` — committed wasm (sha256 pinned in judge script) so judges need no Rust
- `x402/` — real `@x402/stellar` pay-per-call, checked against USDC vault policy by the client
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

The internal review on 2026-12-16 led to regression tests (`test/security-fixes.test.mjs`):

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
  preserving unknown keys and set to POSIX mode 600 where supported.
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
- Secrets live only in gitignored `.env` / `.env.owner` (POSIX mode 600);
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
- **Demo key co-location:** in this local demo the merchant secret lives in
  the same `.env`/host as the agent secret (one machine plays every role).
  Production separation is owner (`.env.owner`, never loaded by the server)
  vs agent; merchant keys would live on the merchant's own host. A host
  compromise here therefore also yields the merchant key — it still cannot
  exceed the buyer mandate, caps or sub-cap on-chain.
- The x402 gate is **advisory/client-side**: it refuses to sign outside
  policy+mandate, but a host bypassing the client can spend the agent
  wallet's own small USDC balance (see `x402/README.md`).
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
- [`docs/purchase-commitment.md`](docs/purchase-commitment.md) — commitment spec + AP2 mapping
- [`mcp/README.md`](mcp/README.md) — MCP server connection
- `deployment.json` / `deployment-usdc.json` — contract IDs and deployment txs

## License

MIT — see `LICENSE`.
