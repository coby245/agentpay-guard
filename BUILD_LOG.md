# Build log — built during Stellar Hacks: Full Orbit

All work below was done during the hackathon window (submissions opened
14 Dec 2026; this project started 16 Dec 2026). No pre-existing codebase:
the first prototype, contract, dashboard and videos were all created on
16 Dec 2026. Only public libraries were reused (`@stellar/stellar-sdk`,
`soroban-sdk`).

## 16 Dec 2026 — v1: allowance vault

- Feasibility proof on testnet (caps + allowlist enforced before signing):
  tx `5d93c8adfdc39043f5e467047c25e8c9b5e2405fc74f1e5ab8099a304223f75a`
- Soroban `allowance-guard` v1 deployed:
  `CAJ4TNUWEYGVUOUNWJBNES4TIYGFD27NDXA5W4LOMHY6DOQVBT6LVF6H`
  (per-tx/daily caps, allowlist, pause/revoke, audit events)
- Dashboard + policy engine + 402-style merchant; demo video v1 (113s)

## 16 Dec 2026 — v2: agent loop, sub-caps, live verifier

- Contract v2 with per-merchant daily sub-caps deployed:
  `CCGON6IVZNSNJOZXM23LH4LIJP5YWMLKA5W47ZD4CKZJVGOHUHE46D2V`
- Agent loop (natural-language task → quote → decide → vault pay → data),
  prompt-injection containment demo, decision trace
- Token-generic proof: self-issued APGUSD vault
  `CC6VDIA6Z4JJXESEYPMCIRU4BBTRMEBNNBTGGBXYY4L3P6TQ4PL7BJ6B`,
  spend tx `c85e0d5c294e5adb4ada3e63e5ee9ccca820b1a40925ebe770bfccc27698533f`
- Live contract verifier on GitHub Pages; demo video v2 (92s)

## 16 Dec 2026 — v3: intent-bound invoices + Circle USDC + hardening

- Contract v3: merchant-registered **intent-bound invoices**
  (`register_invoice` / `spend_invoice`, single-use, expiry, tamper/replay
  rejected on-chain), constructor initialization (no front-run window).
  Deployed: `CAW4O222CUZUNNJNDYOMVD5E5QFUVDGSQIQEBPE4AE4PFPC53X2OCXBH`
  - invoice registered: `bbd47750785ea11af9fd022d9e1f4c62a9f0387db0183f6f390d74183547104c`
  - invoice-bound spend 1.5 XLM: `be8b77493c9465fa871dce6d6017df145908d3bb3d59c19f897ba4a20725ab86`
  - tamper attempt → `InvoiceMismatch`; replay → `InvoiceAlreadyUsed`
    (both rejected in simulation, nothing submitted)
  - agent task end-to-end via registered invoice:
    `ab3ce8563ba321643f6b8313ada6a9bc306d7193ce61b21b3b908ffd90c671dd`
- **Circle testnet USDC vault** (same v3 wasm, 20 USDC from Circle faucet,
  10 deposited): `CBMFHLY36JQEIVH7GDWMIYBAZP2I5PYJIWMQBFMYPLU6TOXQPF6EKPYC`,
  agent spend 2 USDC tx `6acc7e40ebcc50a87ffefd5dd555aa0fd8070a6562d578a0179c4cfdb8c2c735`
- Server hardening: binds `127.0.0.1`, token-guarded write API + CSRF checks
- README rewritten to the official rubric (30/25/25/20) with prior-art section
- Tests: 16 contract + 28 JS, all passing

## 16 Dec 2026 — security audit fixes (v3.0.1)

- Independent security audit (15 findings) reviewed against the v3 tree;
  constructor front-run and unauthenticated LAN API were already fixed in
  v3. Remaining findings fixed same day: dashboard token served only over
  true loopback (socket check), demo binds 127.0.0.1, merchant redeem fully
  bound to contract/method/merchant/amount/time with atomic claim
  (no double-redeem), owner secret separated into `.env.owner` (server
  holds only agent secret + owner public), env writes preserve unknown
  keys + mode 600, daily-cap reserve-before-sign race fix, fail-closed
  atomic JSON store, no-budget agent tasks need human approval above
  3 XLM, 64 KB body cap + invoice rate-limit/prune, live-page SDK replaced
  with pinned @stellar/stellar-sdk 14.6.1 bundle (sha256 e229641d…b74b).
- Vault state TTL extended ~30 days (permissionless, no redeploy):
  XLM vault tx `672257753711c040893d673b797cc986558cd371886c38bbc1049717d6e1522f`,
  USDC vault tx `a0ba4608ef145b7a7a4de10c63b6bbc473ebcc27a274c49c5572f2001f694797`
  (`npm run extend-ttl`).
- Tests: 16 contract + 43 JS, all passing.

## 16 Dec 2026 — v4: buyer mandate + invoice-only + x402 gate + SDK

- External re-review (GPT, 71/100) found the two real holes in v3: direct
  `spend()` bypassed invoices, and `purpose_hash` was merchant-asserted,
  not bound to buyer authority. Both closed in v4:
  - **Invoice-only mode** (constructor flag, ON in both v4 deployments):
    direct `spend()` → `InvoiceOnlyMode`.
  - **Buyer mandate** (`register_mandate`/`revoke_mandate`, owner-authorized):
    merchant + purpose hash + cumulative max + expiry on-chain;
    `register_invoice` must reference a live mandate and match it;
    `spend_invoice` debits cumulative mandate spend.
  - XLM vault v4: `CDMV3TQYO26VHUI4SVUQDGHTVFM7GK2QNK2ME5L5HTQOXJDRO5LCZHDQ` (deposit 50 XLM, mandate max 20 XLM
    tx `b9add54b5a72af4176011e463f3854887a795adcd9dac5cf69eb01fe6366a946`, mandate invoice paid 1.5 XLM tx
    `8ee802e31a3aab7110107b9aaa6fb4e5e218c4a1e046045ad1197f0a33eecb88`; direct-spend /
    outside-mandate / tamper / replay rejected in simulation).
  - Circle USDC vault v4: `CAF7RTARTHVYZLGNF2OQESPPDLVUZLEODFSZ6KBW24K5EML6TF7XPDC4` (deposit 3 USDC, mandate
    max 4 USDC, invoice paid 0.5 USDC tx
    `f1540b33dd867f848952a658d67da1645583e6fa5b431a16c415220ab94dfc3c`, same rejects).
  - Proof run scripted: `node scripts/demo-mandate.mjs`.
  - TTL extended ~30 days on both v4 vaults (`npm run extend-ttl`):
    tx `2ee12831d829efbf0aa21cf0d98ab39b0f068e04d2c0c86794fa543e2c770e06`,
    `b4e5086d362a15a555ff5e10c02abae157c9bc5d36197ba9e514956fb2eadac8`.
- **x402 policy gate**: real `@x402/stellar` exact-scheme USDC pay-per-call
  via Coinbase facilitator, gated by vault policy read on-chain before
  signing (over-cap blocked pre-signing; settlement tx in x402/README.md).
  Honest scope: gate at signing time, vault is policy source not payer.
- **guardedFetch SDK** (`sdk/guarded-fetch.mjs`): one-function
  allow/reject/receipt surface with budget+purpose declared up front.
- Live verifier + dashboard updated to v4 (mandate spent/max read live,
  direct-spend + replay simulation buttons).
- Tests: 20 contract + 48 JS + 6 x402, all passing.

## v5 — 2026-12-16 (post adversarial re-review)

- Canonical purchase commitment (`sdk/purchase-commitment.mjs`,
  `docs/purchase-commitment.md`): mandate purpose_hash now commits to
  network+asset+merchant+method+origin+path+SKU+amount bound+expiry.
  New commitment mandates registered on existing v4 vaults (no redeploy):
  XLM mandate `a0a8a663…` tx `4794708d…`, USDC mandate `8dc7a3b4…`
  tx `c6c27363…`; proof run pay tx `dfcc6644…`, tampered-SKU invoice
  rejected `MandateMismatch`.
- Judge bootstrap: `npm run judge` fresh-clone (committed wasm, sha256
  pinned) + GitHub Actions CI (root + x402 tests).
- x402 gate hardened: mandate+commitment binding, multi-merchant daily
  accounting, reservation mutex, corrupt-audit fail-closed, payer-balance
  check; demo settlement tx `74a76c3b…`.
- MCP server (`mcp/server.mjs`): `guarded_fetch` + `mandate_status`.
- Tests: 55 JS + 10 x402 + 20 contract.

## v6 — 2026-12-16 (P0 hardening, no new features)

- CI proof: `contract-tests` job (Rust + `cargo test`) in
  `.github/workflows/ci.yml`; separate `judge-e2e.yml` workflow (manual +
  push to main) runs `npm run judge` on testnet, summarizes
  contract/txs/elapsed and uploads `judge-evidence.json`. README badges.
- Purchase commitment v2: canonical query string bound into
  `purpose_hash` (stable key sort, duplicate order preserved,
  percent-encoding normalized, empty = ''); v1 descriptors already
  registered on-chain still hash/verify byte-for-byte. New mandates
  (demo descriptor, judge bootstrap) issue at v2.
- MCP `guarded_fetch` enforcement: `mandateId` + commitment required,
  mandate read on-chain and binding (purpose_hash/merchant/expiry +
  URL origin/path/query) verified before any fetch/webhook; mismatch
  rejects without calling the payment webhook.
- x402 reservation recovery: 10-minute reservation expiry, startup
  reconciliation releasing expired unconfirmed reservations, audit
  lockfile against a second process.
- Tests: 61 JS + 13 x402 + 20 contract.

## 2026-12-16 · v6.1 comparison

- Browser and CLI simulate three invoice registrations with one approved
  purchase, one query change and one SKU change. All three use 1.5 XLM.
  The browser supplies fixed hashes. The CLI recomputes them with the SDK.
- [Public evidence](docs/evidence-v61.json) contains unsigned results from
  ledger 6276148 plus earlier successful testnet transactions. Only the
  historical invoice payment moved 1.5 XLM. A separate x402 payer transferred
  0.01 testnet USDC. No contract changes or new x402 settlement in this update.
- [Pilot protocol](docs/pilot.md) awaits external participants. Local QA used
  automated browser tests. The published CI badges describe the remote branch.
