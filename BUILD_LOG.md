# AgentPay Guard v6.6 build log · Stellar Hacks: Full Orbit

All work below was done during the hackathon window (submissions opened
14 Dec 2026; this project started 16 Dec 2026). No pre-existing codebase:
the first prototype, contract, dashboard and videos were all created on
16 Dec 2026. Only public libraries were reused (`@stellar/stellar-sdk`,
`soroban-sdk`).

## 16 Dec 2026 — v1: allowance vault

- Initial client-side policy engine feasibility payment on testnet (classic
  XLM transfer approved by off-chain caps + allowlist prior to v1 contract
  deploy): tx `5d93c8adfdc39043f5e467047c25e8c9b5e2405fc74f1e5ab8099a304223f75a`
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
- README rewritten to the official rubric (30/26/26/20 — historical draft typo; official 100-point rubric is 30/25/25/20 per `docs/rules-check.md`) with prior-art section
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
  [`.github/workflows/ci.yml`](.github/workflows/ci.yml); separate
  [`.github/workflows/judge-e2e.yml`](.github/workflows/judge-e2e.yml)
  workflow (manual + push to main) runs `npm run judge` on testnet, summarizes
  contract/txs/elapsed and uploads generated `judge-evidence.json` (gitignored).
  README badges.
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

## 2026-12-16 · v6.2 automatic refunds, receipt recovery & 9-agent adversarial hardening

- Soroban contract extended with merchant-authorized `refund_invoice` and
  `is_refunded` (`InvoiceUnpaid #22`, `InvoiceAlreadyRefunded #23`), returning
  the full invoice amount to the vault while keeping the invoice `used` and
  gross spending limits consumed. Mandates, invoices and refund markers are
  stored in individual `persistent` ledger entries (preventing `ContractInstance`
  entry bloat) with `checked_add` overflow guards. Compiled wasm sha256:
  `e33db018a88f6ff014687e907dfb7d0da7b152ce9bf3f312499cc26687e6b3b7`
  (`stellar-cli` 30.1.0, `soroban-sdk` 30.0.0).
- Isolated Stellar testnet refund proof ([`docs/evidence-refund-testnet.json`](docs/evidence-refund-testnet.json)):
  fresh vault `CB4SWFMPOBSQWLJ63FQYVRWDJA2W76MBOW6ENJRFYNEV5ANS7FK5N4YT`,
  `spend_invoice` 1.5 XLM tx `6cef14a0a7dbf78e18965e1ee1b6c742ed71a864bc3ebd4a4c7e5a703854d959`
  (`50.0 → 48.5 XLM`, agent fee `65,268` stroops), automatic `refund_invoice`
  1.5 XLM tx `ea09d7cf890d2079f0a447af01f0c03249355a73bd64fed2d0c60111b6137443`
  (`48.5 → 50.0 XLM`, merchant fee `66,156` stroops), plus negative checks for
  unpaid invoice (`#22`, simulation), missing merchant auth (failed on-chain tx
  `4b3602c961956ae48430bd167836c945ca0e9f2e971f8347e38387736765c3fd`),
  duplicate refund (`#23`, simulation), post-refund replay (`#10`, simulation),
  and legacy v4 vault detection (`UNSUPPORTED_VAULT_VERSION`, simulation).
- Local checkout, SDK & MCP hardening (verified across 9 independent QA/critique
  sessions): pre-submit `bindPayment` crash protection, per-buyer in-flight
  checkout guard, repeated socket-drop recovery without double payment,
  settled-hash exclusivity retained across 24h invoice pruning, net-transfer
  verification on multi-op manual refund evidence (`POST /api/merchant/refunds/resolve`),
  SAC `#10` balance-error classification, stream-cancelling body deadlines,
  truncated-JSON delivery rejection, payment-webhook deadlines, and responsive
  320px/390px dashboard layout.
- Added GitHub Pages deployment workflow ([`.github/workflows/pages.yml`](.github/workflows/pages.yml))
  and offline WASM SHA-256 verification in CI. Suite totals on Windows (Node
  24.19.0): 98 JS discovered (97 pass, 1 POSIX skip) + 13/13 x402 + 24/24 Rust
  contract tests (135 discovered, 134 passing, 0 failing). External human
  developer pilot still has zero participant results; remote CI badges and
  hosted Pages reflect the remote branch until pushed.

## 2026-12-16 · v6.3 Flagship Vault and integration

- The coordinator built and deployed [Flagship Vault `CDZFQ3FCNBJL3U2IVRMF3RGL34DWQ5AONH7NQL3527SNJQ4L22L3HO6A`](https://stellar.expert/explorer/testnet/contract/CDZFQ3FCNBJL3U2IVRMF3RGL34DWQ5AONH7NQL3527SNJQ4L22L3HO6A). Its 26,814-byte WASM has SHA-256 `606dc7d965d04d107312b8e1c569d1aa6ea431c9f01c4e6477c5eccc5f415689`. The contract combines persistent `Mandate`, `Invoice` and `Refunded` entries, checked spending arithmetic, `refund_invoice` and `CustomAccountInterface::__check_auth`. The public Testnet capture recorded 26/26 checks passing. [Flagship evidence](docs/evidence-v63-flagship.json)
- At ledger **6280906**, three unsigned `register_invoice` simulations held the merchant, mandate, expiry, nonce and **1.5 XLM** price fixed. The approved commitment returned `ACCEPT`. Changing only the canonical query or only the SKU returned `MandateMismatch (#16)` in each case. Clients hash the actual request using the canonical v2 descriptor. The vault compares the supplied hash against the buyer mandate, and fulfillment remains the merchant's responsibility.
- The paid merchant authorized `refund_invoice`, returning **1.5 XLM** to the same vault. The invoice stayed used and the refund restored no gross spending capacity. A separate unauthorized attempt failed on-chain, and a duplicate refund simulation returned `InvoiceAlreadyRefunded (#23)`. After two invoice spends, one refund and one Smart Account transfer, the recorded vault balance was **47 XLM** and mandate gross spending was **4.5 / 20 XLM**. [Merchant refund](https://stellar.expert/explorer/testnet/tx/d65c5c10a984988a1be02e7c95f355574280f5352c101b24e00a0e006fd342b0)
- The registered agent authorized a **1.5 XLM** SEP-41/x402 Exact Smart Account transfer with an Ed25519 `X402AuthProof`. The vault paid and a dedicated Testnet account sponsored the transaction. The signed simulation recorded exactly one contract event, the SAC `transfer`, and a `minResourceFee` of **20,409 stroops** (about 20,400), under half of the **50,000-stroop** default facilitator fee ceiling in `@x402/stellar`. The measurement is the simulation's resource fee for this run. [Stellar Exact fee ceiling](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_stellar.md#safety-ceiling-maxtransactionfeestroops) [Flagship transfer](https://stellar.expert/explorer/testnet/tx/975b214a3f036cf0295b70e7aa0433424d91594008f917582d11af9f42bc3651)
- The earlier Coinbase-facilitated Circle Testnet USDC demo pays from the agent wallet after a client-side policy check against `CAF7RTAR…`. [Payment modes](x402/README.md)
- Wave 1 includes the live verifier, CLI and WASM pin updates, the MCP catalog and checkout adapter (`src/catalog.mjs` and `mcp/`), the pilot CLI (`npm run pilot:session`), the ledger evidence verifier and an English demo. Wave 2 covers cross-review, ledger verification and independent internal scoring. [Team workflow](docs/team-workflow.md) · [MCP guide](mcp/README.md) · [Catalog source](src/catalog.mjs) · [Video guide](docs/demo-v6.md)
- The external pilot has **0 external human developers and 0 external pilot results**. The ten AI agents perform internal development and QA. [Pilot protocol](docs/pilot.md)

## 2026-12-16 · v6.4 Flagship Vault and hosted HTTP x402

- The XLM and Circle Testnet USDC vaults share the pinned 28,638-byte WASM `11843f097042ea78de56fba3d76a2b0386a3bdf4687e67fa37636184c0712aba`. The coordinator recorded 38/38 Testnet checks. A read-only documentation check confirmed both executable hashes and matched the on-chain WASM to the local bytes at ledger 6282141. [v6.4 evidence](docs/evidence-v64-flagship.json)
- At ledger 6282076, three unsigned 1.5 XLM invoice registrations returned ACCEPT for the approved purchase and `MandateMismatch (#16)` for each query and SKU change. The [merchant refund](https://stellar.expert/explorer/testnet/tx/49581c63b68438cf5638d52535cd6c3727274016a224411ae7aa0dd821233140) returned 1.5 XLM without restoring gross spend. The [owner cancellation](https://stellar.expert/explorer/testnet/tx/7dd272e6255272cee3f3ef159a53e62211e07384843b013a1b7dc2c1bcd2b9cf) blocked a subsequent invoice spend and a previously valid x402 proof with `#26` in simulation.
- The signed XLM simulation measured **20,489 stroops** and one SAC transfer event. The [XLM settlement](https://stellar.expert/explorer/testnet/tx/99b153e7fed7df5deea945f98ecef37e0d74162a51c4873f0692ca8c09790f86) paid 1.5 XLM from the vault under facilitator fee sponsorship. The separate [HTTP USDC settlement](https://stellar.expert/explorer/testnet/tx/569cbcc13b9fd14bd6cbfac8a5e636895c0ccd481b2be317e9f592ed5ad86d0c) paid 0.01 USDC from the USDC vault through hosted x402.org. The signing key held 0 XLM and 0 USDC before and after payment in the capture.
- The contract adds single-invoice cancellation, TTL refresh, a nonnegative `remaining_today`, and invoice-bound x402 signing. The security audit distinguishes contract tests and Testnet evidence from application regressions that require integrated review. [Security audit](docs/SECURITY.md) · [Wave 2 review](docs/team-workflow.md)
- The external pilot has **0 external human developers and 0 external pilot results**. The ten AI agents develop and verify the project internally. [Pilot protocol](docs/pilot.md)

## 2026-12-16 · v6.5 Deep Core & Chaos Simulation

- This wave extends the product layer. Both Testnet vaults use the same 28,638-byte WASM at SHA-256 `11843f097042ea78de56fba3d76a2b0386a3bdf4687e67fa37636184c0712aba`. The frozen v6.4 capture retains its 38/38 recorded checks. The v6.5 documentation check matched both executable hashes and the downloaded code bytes at ledger **6282919**. [v6.4 evidence](docs/evidence-v64-flagship.json) · [Read-only verifier](scripts/verify-onchain-evidence.mjs)
- Wave 1 covers quote binding before signing, end-to-end receipt preservation, pre-submit refund hash persistence, single-operation redemption, exact atomic accounting, and UTC-day reservation handling. The MCP lifecycle adds read-only `check_purchase` and `verify_receipt` alongside `guarded_fetch`, `mandate_status`, and `catalog_list`. [Security audit](docs/SECURITY.md#v65-deep-core--chaos-hardening) · [MCP guide](mcp/README.md)
- Run `npm run simulate:chaos` to exercise the 12 scenarios and the Node integration checks. The browser lab pairs the 12 local models with 10 Testnet drills. The v6.5 walkthrough uses `AgentPay-Guard-v6.5.html` and the 80-second `AgentPay-Guard-v6.5.mp4`. [Scenario matrix](docs/SECURITY.md#chaos--fault-simulation-matrix) · [Video guide](docs/demo-v6.md)
- Codex 9's Wave 1 run passed 12/12 model scenarios and 11/11 local Node integration checks. The model reported 0 unrecovered stroops, 0 lost receipts and 0 cap overruns. A separate unsigned Testnet comparison returned `ACCEPT`, `#16`, `#16` on ledger **6283006**. [Node runner](scripts/simulate-chaos.mjs) · [Comparison CLI](scripts/compare.mjs)
- Antigravity and nine Codex agents work through v6.2 refunds and recovery, v6.3 Flagship integration, v6.4 hosted x402 and cancellation, and v6.5 application hardening. Wave 2 reruns the integrated checks and reviews each handoff. The external pilot has **0 external human developers and 0 external pilot results**. [Team workflow](docs/team-workflow.md) · [Pilot protocol](docs/pilot.md)

## 2026-12-17 · v6.6 Wave 1 Judge Cockpit

- The judge surface brings five groups into a single 31-check scorecard with one click. The standalone page supports local hash verification and 12 offline Chaos checks. The other 19 rely on Stellar Testnet RPC. Tamper Playground distinguishes pre-sign decisions from observed Soroban simulations. Chaos Tripwire exposes intentional invariant failures, and the wallet Auto-Pilot runs a fresh Testnet sandbox. [60-second judge path](README.md#judge-quick-start-60-seconds--zero-wallet-extension-required) · [Verification boundaries](docs/SECURITY.md#v66-judge-cockpit-verification-boundaries)
- Release versions are root `6.6.0`, MCP `6.6.0`, x402 `0.5.0` and Stellar SDK `^17.5.0` in both dependency manifests. Browser E2E uses Playwright when available and the native Node WebSocket CDP driver for installed Chrome or Edge on a clean setup. The release verification commands are `npm run setup:all`, `npm audit --omit=dev` in both packages, and `APG_REQUIRE_BROWSER=1 node scripts/e2e-browser.mjs`. The Wave 1 documentation check ran both production dependency audits and each reported **0 vulnerabilities**. [Browser runner](scripts/e2e-browser.mjs) · [x402 guide](x402/README.md)
- The Codex 9 read-only documentation check matched both Testnet vault executables and the downloaded 28,638-byte WASM against the pinned local bytes at ledger **6287047**. The verifier passed all 17 recorded-evidence checks. The v6.4 capture retains its own 38/38 snapshot. [Evidence verifier](scripts/verify-onchain-evidence.mjs) · [Frozen Testnet capture](docs/evidence-v64-flagship.json)
- Antigravity and nine Codex agents developed and reviewed v6.2 → v6.3 → v6.4 → v6.5 → v6.6 internally. **0 external human developers** have participated and there are **0 external pilot results**. [Team workflow](docs/team-workflow.md) · [Pilot protocol](docs/pilot.md)

## 2026-12-17 · v6.6 Wave 2 & Wave 3 Dual-Protocol MPP, Varial v7.0, RFC 9457 & 9-Agent Hardening

- **Dual-Protocol HTTP 402 (`x402 v2` + Stellar `MPP` `draft-stellar-charge-00`):** Added zero-dependency MPP wire codec ([`sdk/mpp-wire.mjs`](sdk/mpp-wire.mjs)), Dual-Protocol `guardedFetch` support ([`sdk/guarded-fetch.mjs`](sdk/guarded-fetch.mjs)), and Protocol 30 Smart-Account MPP client & sponsored charge server ([`x402/vault-mpp.mjs`](x402/vault-mpp.mjs)) authorizing `did:pkh:stellar:testnet:C...` SEP-41 transfers with a `0 XLM` AI agent key. Recorded live Stellar Testnet proof in [`docs/evidence-v66-mpp.json`](docs/evidence-v66-mpp.json): [MPP Vault `CCXAMQLQ…TPO6`](https://stellar.expert/explorer/testnet/contract/CCXAMQLQKVX3GF4EPEENTDGU47BLP5EZ4YN3K5W7GG3Q27GBTSPHTPO6), [mandate registration](https://stellar.expert/explorer/testnet/tx/4b66012f45d516f1585fa60bc12614ad29751a352125af7fe7d8b8c5b7c328a3) (`expiryLedger: 7,297,499`), and [sponsored 1.50 XLM MPP settlement](https://stellar.expert/explorer/testnet/tx/4cc8037d2f6b24053c0d9d87673756cf846591b9b5b4f6a8475ea832e570d703) while zero-balance agent `GAI2BFLFDYT2O3KRD3DLEHGTL43N2V7WSQYADOUIPA5IW4TLLSAZM23O` remained `404` on Horizon before and after.
- **Soroban Persistent State TTL Extended Past February 2027:** Upgraded [`scripts/extend-ttl.mjs`](scripts/extend-ttl.mjs) for `@stellar/stellar-sdk@17.5.0` and extended `ContractInstance`, `ContractCode`, `Mandate`, `Invoice`, and `Refunded` entries by `+1,250,000` ledgers (`liveUntilLedgerSeq ≥ 7,547,507`) across Flagship XLM Vault (`tx 4675dca021569567ee2d2043e3a56d4e02c218e16bc9bc85c1c540661f17c5bb`), Circle USDC Vault (`tx 5bcff0a20133cf715e54554b4a20c7f7b884415c97764dfccbbe5447443b28e4`), and MPP Vault (`tx 376bff0614a41ec0120cac9a6a02e977c5898c8355b44e6d3007e6bbc5173f04`).
- **RFC 9457 Problem Details, Varial v7.0 Buyer Owner Mode & Developer Tooling:** Added [`sdk/problem-details.mjs`](sdk/problem-details.mjs) (preserving `paymentUncertain: true` / HTTP `504` `PaymentOutcomeUncertain` on ambiguous timeouts and generating static RFC 9457 type reference pages via [`scripts/build-problem-docs.mjs`](scripts/build-problem-docs.mjs)), Varial v7.0 (`@stellar/varial-sdk@7.0.0`) 5-step resumable Buyer Owner setup in [`live/judge-cockpit.mjs`](live/judge-cockpit.mjs) and [`live/index.html`](live/index.html), the 60-Second Guided Browser Pilot + closed-schema mechanical verifier ([`scripts/verify-pilot-reports.mjs`](scripts/verify-pilot-reports.mjs)), Stellar Agent Skill ([`skills/agentpay-guard/SKILL.md`](skills/agentpay-guard/SKILL.md)), Unified CLI ([`bin/agentpay-guard.mjs`](bin/agentpay-guard.mjs)), and read-only Stellar Public Mainnet Protocol 30 & SAC footprint probe ([`scripts/verify-mainnet-readiness.mjs`](scripts/verify-mainnet-readiness.mjs), `npm run mainnet:check`).
- **Wave 3 Independent 9-Agent Audit & Disclosure:** Antigravity and 9 independent Codex accounts audited protocol conformance, wallet timeouts, first-time dev onboarding, WCAG 2.2 AA contrast, pilot privacy/consent revocation, Mainnet safety gates, and Soroban TTLs. **0 external human developers** have participated in the pilot and there are **0 external pilot results** (`mainnetDeploymentStatus: "awaiting_burner_funding"` until a real Mainnet run is executed).
