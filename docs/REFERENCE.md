# AgentPay Guard reference

The full reference for v6.6: every deployment, recorded transaction, command, API route and limit.
Start with the [README](../README.md). For a short check, use [JUDGE.md](../JUDGE.md).

## How the payment works

Give an AI agent permission to buy a specific API product while keeping payment funds in a Soroban Protocol 30 Smart-Account Vault. The buyer approves a SKU and canonical URL query within a budget. Across both **HTTP `x402 v2`** (`0.01 USDC`) and **Stellar `MPP`** (`WWW-Authenticate: Payment`, `1.50 XLM`), the recorded AI agent signing keys held **0 XLM and 0 USDC** (`Horizon 404` before and after) while the Vault paid on-chain.

- **▶ Watch the 1m46s demo video (1080p YouTube):** [https://youtu.be/qe7FnBokUsA](https://youtu.be/qe7FnBokUsA)

## Judge Quick-Start (60 Seconds · Zero Wallet Extension Required)

1. **Fastest · Judge Cockpit (~60s).** Open the [Live Judge Cockpit (GitHub Pages)](https://coby245.github.io/agentpay-guard/) or open `AgentPay-Guard-v6.6.html` directly from disk ([download 1-file HTML](https://coby245.github.io/agentpay-guard/AgentPay-Guard-v6.6.html)); from a source checkout, run `npm run live` and open `http://127.0.0.1:4021/`. Click **▶ Test the wrong order on Testnet** to see the vault refuse it, then **Run 31-Check Live Audit** (19 live Testnet RPC checks + 12 local Chaos models) once and use **Copy Scorecard** to save the result. Click **Edit an order yourself** to open the **HTTP 402 Quote & Mandate Tamper Ticket**, then select **Approved 1.5 XLM** and **Query ?tier=pro**: watch the SHA-256 commitment change, click **Simulate Order on Stellar Testnet** to observe `MandateMismatch (#16)`, and click **Copy RFC 9457 JSON** to inspect the machine-readable `application/problem+json` diagnostic (`signedStroops: "0"`). Try **USDC Bait** to see Layer 1 stop an asset swap before signing, or click **60s Browser Pilot** to run the consent-gated 3-step developer trial in-browser. [Live Judge Cockpit](https://coby245.github.io/agentpay-guard/) · [Local Web App](http://127.0.0.1:4021/) · [Build the standalone file](#try-v66)
2. **Unified CLI · One command.** After `npm run setup:all` on **Node.js 24.8.0 or newer** (OpenSSL 3.5+, required for native NIST FIPS 204 `ML-DSA-65` context domain separation), run `node ./bin/agentpay-guard.mjs judge` (or `npm run judge`) from the repository root. Use `node ./bin/agentpay-guard.mjs judge --json` for the full live scorecard (verifying 31 Cockpit checks, 17 v6.4 Testnet evidence checks, `CAP-0071-02` + `CAP-0087 ML-DSA-65` Post-Quantum Owner governance, AND **18 live Stellar Public Mainnet Protocol 30 checks**), `npm run verify:pq` (`node ./bin/agentpay-guard.mjs pq:verify`) for the standalone Post-Quantum Owner 14-transaction audit (re-simulates the five recorded drills while their envelopes are valid), `npm run mainnet:check -- --verify-only` for the standalone 18-check Stellar Public Mainnet verifier ([Mainnet Vault `CC3PEUCL…EBD2`](https://stellar.expert/explorer/public/contract/CC3PEUCLIYAWQ7P7PPNLCW6ON6HMMWVSNNONALNNGPS76EHH6KYLEBD2)), or `node ./bin/agentpay-guard.mjs problem prompt-injected-query` for RFC 9457 Problem Details. [Unified CLI](../bin/agentpay-guard.mjs) · [Judge CLI](../scripts/judge.mjs) · [Mainnet evidence](evidence-v66-mainnet.json) · [Stellar Agent Skill](../skills/agentpay-guard/SKILL.md)
3. **Go deeper · Varial v7.0 / Sandbox Wallet, Post-Quantum CAP-0087 Owner, or Dual-Protocol MCP.** Open **All developer tools** at the bottom of the page. In **Live Testnet Vault Deployer**, use **Connect Varial Wallet (Owner)** and then **Deploy Vault & Sign Mandate via Varial** to deploy and configure a Vault owned by your own Testnet `G...` address (5-step resumable owner setup with a `0 XLM` agent signer) or click **Run Full Live Sandbox Automatically (Steps 1→4)** without a wallet extension. Both deployer paths submit Testnet transactions. In **Ledger Explorer & MCP RPC**, choose **Stellar MPP Charge** or **x402 v2 Happy Path** and click **Inspect 5-Tool Agent Flow**, or click **Verify Post-Quantum Owner (CAP-87)** and **Verify Mainnet Vault & 14 Txs**. [MCP integration](../mcp/README.md) · [MPP evidence](evidence-v66-mpp.json) · [PQ Owner evidence](evidence-v66-pq.json)

The online Cockpit totals **31 checks** across Live Vault (1), same-price orders (3), refund, cancellation and x402 lifecycle proofs (5), Soroban drills (10) and modeled Chaos faults (12). Offline, the standalone page can recompute hashes and run the **12 local Chaos checks**. The remaining **19 checks require Testnet RPC**. Read the observed score and ledger in the scorecard. [Evidence boundaries](SECURITY.md#v66-judge-cockpit-verification-boundaries)

## For Judges: Where to Look

| Criterion | What to verify |
| --- | --- |
| **Working product (30)** | Compare three same-price orders, check cancellation and refund, run 12 application fault simulations, and follow the recorded HTTP 402 → 200 USDC settlement. [Local verifier instructions](#try-v66) · [v6.4 evidence](evidence-v64-flagship.json) |
| **Innovation (25)** | The merchant registers each invoice on-chain, and the contract compares its `purpose_hash` with the one the buyer approved ([`register_invoice`](../contracts/allowance-guard/src/lib.rs#L409), [comparison](../contracts/allowance-guard/src/lib.rs#L434)). Query and SKU substitutions at the original price fail. [How this differs from Orbit Allowance, OrbitToll, Beaver402, Mandate402 Vault and AP2](#prior-art). A domain-bound invoice proof authorizes the vault payment, and the buyer or merchant can cancel a single unpaid invoice. [Security and resource audit](SECURITY.md) · [Commitment specification](purchase-commitment.md) |
| **Market fit (25)** | The initial audience is developers integrating paid API calls into agent workflows. The MCP catalog and consent-based pilot give developers a way to evaluate integration. **1 external developer has self-reported a browser trial** ([issue 1](https://github.com/coby245/agentpay-guard/issues/1)), which we have not independently verified. [MCP integration](../mcp/README.md) · [Pilot protocol](pilot.md) |
| **Code quality (20)** | The workspace runs **47 Rust contract tests** (**39** on `AllowanceGuard` including a 180-step conservation invariant and 19-call privilege matrix, plus **8** on `PqOwnerAccount` including real non-mocked `Env::set_auths` CAP-0071-02 + CAP-0087 authorization and bidirectional `bind_vault` checks). The live verifiers check deployed code against the pinned 28,638-byte `AllowanceGuard` and 16,842-byte `PqOwnerAccount` WASM artifacts. [Security verification](SECURITY.md#invariant-fuzzing-privilege-matrix-and-deployed-bytecode) · [Vault source](../contracts/allowance-guard/src/lib.rs) · [PQ Owner source](../contracts/pq-owner-account/src/lib.rs) |

## Flagship Vault on Stellar Testnet

v6.6 uses the 28,638-byte WASM already deployed on the XLM Flagship Vault and Circle Testnet USDC Vault, with SHA-256 `11843f097042ea78de56fba3d76a2b0386a3bdf4687e67fa37636184c0712aba`. The frozen v6.4 capture records **38/38** checks. v6.6 brings the live checks and the 12 application fault models into one Judge Cockpit. [XLM Vault](https://stellar.expert/explorer/testnet/contract/CAFAXY4KCV6KXLEMDQ2B7AY62SY4ZGW7ANBHS3NA42HFDYUXL4RI5ZC4) · [USDC Vault](https://stellar.expert/explorer/testnet/contract/CA7BE5CFSKLIS72TSY4QMGOZCU275Z64BQSERZGJVOY2WQDK722GKZJ5) · [v6.4 evidence](evidence-v64-flagship.json) · [v6.5 security controls](SECURITY.md#v65-deep-core--chaos-hardening)

At ledger **6282076**, three unsigned `register_invoice` simulations held the mandate, merchant, expiry, nonce and **1.5 XLM** price fixed. The approved request returned `ACCEPT`. Changing only the canonical query or only the SKU returned `MandateMismatch (#16)`. The buyer and client construct the purchase hash, and the vault compares it at registration and settlement. The merchant supplies the product. [Commitment specification](purchase-commitment.md)

| Recorded event | Result |
| --- | --- |
| [XLM mandate](https://stellar.expert/explorer/testnet/tx/af755292729f52dff359b045ac92e5b9452b3b78b71e8c2b9547af6435144f80) and [paid invoice](https://stellar.expert/explorer/testnet/tx/af80c61bb80e0ee51b3e8019f8f182cc13c98c7e54e565b963f62f16878ca272) | A 20 XLM mandate approved the product, and the vault paid 1.5 XLM. |
| [Merchant refund](https://stellar.expert/explorer/testnet/tx/49581c63b68438cf5638d52535cd6c3727274016a224411ae7aa0dd821233140) | 1.5 XLM returned to the vault, gross caps stayed consumed, and a duplicate refund was rejected with `#23` in simulation. |
| [Owner invoice cancellation](https://stellar.expert/explorer/testnet/tx/7dd272e6255272cee3f3ef159a53e62211e07384843b013a1b7dc2c1bcd2b9cf) | Both `spend_invoice` and an x402 payment signed after cancellation failed with `#26` in simulation. A different merchant was denied with `#27`. |
| [Sponsored XLM transfer](https://stellar.expert/explorer/testnet/tx/99b153e7fed7df5deea945f98ecef37e0d74162a51c4873f0692ca8c09790f86) | The vault paid 1.5 XLM. The signed simulation measured **20,489 stroops** of minimum resource fee, **40.98%** of the 50,000-stroop Stellar Exact ceiling. |
| [Circle Testnet USDC settlement (`x402 v2`)](https://stellar.expert/explorer/testnet/tx/569cbcc13b9fd14bd6cbfac8a5e636895c0ccd481b2be317e9f592ed5ad86d0c) | The hosted x402.org facilitator sponsored payment of **0.01 USDC** from the vault. The HTTP capture shows **402 → 200**, replay **402**, vault balance **1.00 → 0.99 USDC**, and the agent key at **0 XLM / 0 USDC**. |
| [Stellar MPP Smart-Account settlement (`draft-stellar-charge-00`)](https://stellar.expert/explorer/testnet/tx/4cc8037d2f6b24053c0d9d87673756cf846591b9b5b4f6a8475ea832e570d703) | [MPP Vault `CCXAMQLQ…TPO6`](https://stellar.expert/explorer/testnet/contract/CCXAMQLQKVX3GF4EPEENTDGU47BLP5EZ4YN3K5W7GG3Q27GBTSPHTPO6) settled **1.50 XLM** over `WWW-Authenticate: Payment` → `Authorization: Payment` (`did:pkh:stellar:testnet:CCXA…TPO6`) → `HTTP 200` + `Payment-Receipt`, while zero-balance agent `GAI2BF…M23O` stayed `404` on Horizon before and after. [MPP evidence](evidence-v66-mpp.json) |
| [Post-Quantum Cold Owner Governance (`CAP-0071-02` + `CAP-0087 ML-DSA-65`)](https://stellar.expert/explorer/testnet/tx/c932f90b66532db1c227d2511503393fa5bb530c113dc7b4bb1ea37c54738fba) | [`PqOwnerAccount` `CCF3OY3B…CUNP`](https://stellar.expert/explorer/testnet/contract/CCF3OY3BU2HO6VTRMKUIK3JEBJWQKIRUM77HSVIPFRPKALVYI27ZCUNP) (`16,842`-byte WASM `09e668ab…e0ac53`, `0 XLM` balance) governs unmodified [`AllowanceGuard` Vault `CDKVJTJ6…3XJF`](https://stellar.expert/explorer/testnet/contract/CDKVJTJ6CZ7MQ7J2K3MBV7BMHBM4H56KUJSCGD5MDVK7ATRLE33N3XJF) (`28,638`-byte WASM) using NIST FIPS 204 `ML-DSA-65` (`1,952`B pubkey, `3,309`B signature): verified bidirectional ownership & `invoice_only=true` at `bind_vault`, registered a v2 mandate, settled **1.50 XLM** over `MPP` via a `0 XLM` Ed25519 agent ([`tx dcca7c77…`](https://stellar.expert/explorer/testnet/tx/dcca7c77e04b543bad37d6170dcb04dcbb9940c17a043ed57d22a7cc50d65c89)), rotated the PQ key (`key_epoch: 0 → 1`, [`tx 773bd8a5…`](https://stellar.expert/explorer/testnet/tx/773bd8a565d98537e30276cebdd0115479c298c13c6e06d87f8212291d5d47a3)), blocked 5 live RPC Red-Team attacks (`#6 StaleKeyEpoch`, `CAP-0087` retired-key trap, `#8 WithdrawRecipientMismatch`, `#9` `invoice_only` downgrade, `#5` direct SAC transfer — `npm run verify:pq` reports how many recorded envelopes it re-simulated live), rotated/froze the compromised agent, and withdrew **1.00 XLM** (`18,521` stroops charged; simulation estimated a `23,790`-stroop minimum resource fee, [`tx 36568f7b…`](https://stellar.expert/explorer/testnet/tx/36568f7b41a7931927a4bde102f1732461e78c2852bf4cd54e3543d47d1f934e)) to the immutable cold treasury. [PQ Owner evidence](evidence-v66-pq.json) |
| [**Stellar Public Mainnet Lifecycle (`Protocol 30`)**](https://stellar.expert/explorer/public/contract/CC3PEUCLIYAWQ7P7PPNLCW6ON6HMMWVSNNONALNNGPS76EHH6KYLEBD2) | Deployed unmodified `28,638`-byte WASM (`11843f09…712aba`, [`upload tx 9a957de5…`](https://stellar.expert/explorer/public/tx/9a957de5cc9165241e25956ad49d819f67c6c3003c49d09fe8bf77be3cc2fa7d)) to [**Mainnet Vault `CC3PEUCL…EBD2`**](https://stellar.expert/explorer/public/contract/CC3PEUCLIYAWQ7P7PPNLCW6ON6HMMWVSNNONALNNGPS76EHH6KYLEBD2) (`liveUntilLedgerSeq: 68,126,888–68,126,907` across instance, code, Mandate, Invoices & Refunded, ~mid-April 2027 at ~5s/ledger) across **14 live Mainnet transactions** at Ledgers `66,053,289–66,053,312`: deposited **0.5 XLM**, recorded same-price query & SKU `MandateMismatch (#16)` simulations at Mainnet Ledger `66,053,299`, settled **0.1 XLM** via CAP-71 Smart-Account `__check_auth` ([`tx 9b387488…`](https://stellar.expert/explorer/public/tx/9b3874887c106c512da5b66793bb42702edf4424d714e958c4942412c00a38fa)) using unfunded `0 XLM` agent `GD4FOSIW…E3LJ` (current `Horizon 404`), cancelled Invoice B ([`tx 28c66a85…`](https://stellar.expert/explorer/public/tx/28c66a858962cbccbb1c65f79c09bdb2dc1afaa67a0d8b260b9034f866895004), post-cancel spend simulation `#26`), refunded Invoice A ([`tx f19cb068…`](https://stellar.expert/explorer/public/tx/f19cb0687dadfc35cc44405f1ee530a0c5c8bbc71049df19ee018da1467596a0), duplicate refund simulation `#23`), recovered **100% of the 0.5000000 XLM Vault deposit (final Vault balance `0` stroops; historical 14-tx Mainnet network & WASM upload rent fees totaled `31.2501418 XLM`)** ([`tx 1b58b3c2…`](https://stellar.expert/explorer/public/tx/1b58b3c27c69c267e2a937178866acf8f2bd7bc2e4996f76e50e4aab1accee8b)), and merged the temporary merchant back ([`tx 095c4b96…`](https://stellar.expert/explorer/public/tx/095c4b96250a1b4bfca9317387a89b77b049fb790b83a76c358ae88016c11efa), absorbing an unsolicited `1,000`-stroop external dust spam tx `63d444b8…`). [Mainnet evidence](evidence-v66-mainnet.json) |

The XLM vault finished with **47 XLM** and **4.5 / 20 XLM** of gross mandate spending. Across the seven Testnet contracts tracked by `npm run extend-ttl`, instance, WASM code, and persistent Mandate/Invoice/Refunded entries have Soroban TTL extended to about **the end of February 2027** (`liveUntilLedgerSeq ≥ 7,556,096` observed at ledger `6,306,102` via `npm run extend-ttl`). The older v6.3 and v6.1 snapshots remain available for historical verification. [Historical v6.3](evidence-v63-flagship.json) · [Historical v6.1](evidence-v61.json)

### Try v6.6

Run `npm run setup:all` once to install the locked dependencies, then run `npm run live` and open the local Web App. Under **All developer tools**, **Soroban Drills & Chaos (22)** has 10 on-chain drills and an offline simulator for 12 fault scenarios. The comparison and on-chain drill simulations require Testnet RPC and run unsigned. The browser sandbox creates Testnet accounts and submits transactions. [Local verifier](http://127.0.0.1:4021/)

```sh
npm run setup:all
npm run live
```

Run these focused checks in a separate terminal.

```sh
npm run compare -- --capabilities
npm run verify:evidence
npm run simulate:chaos
```

Use `npm run verify:drills` for the on-chain drill runner. A matching comparison requires the expected three verdicts on one ledger. RPC outages, mandate expiry and Testnet resets can make a live run inconclusive. Use the recorded JSON for the historical verdict. The descriptor's 3 XLM quote bound is an SDK check. The contract enforces the mandate budget and its own caps. The local chaos command checks modeled faults and Node integrations. [Scenario matrix](SECURITY.md#chaos--fault-simulation-matrix)

Run `node scripts/standalone.mjs` to package `AgentPay-Guard-v6.6.html` with the browser SDK, comparison logic, Chaos simulator and Judge Cockpit embedded. Open the file directly in Chrome or Edge. Under **All developer tools**, in **Soroban Drills & Chaos (22)**, use **Inject Fault · Test Tripwire** on a scenario and **Restore Guard** to rerun it with the guard enabled. [Standalone packager](../scripts/standalone.mjs) · [Current video](https://youtu.be/qe7FnBokUsA)

To require a real headless browser during E2E, run the following after setup with Chrome or Edge installed. The CDP fallback uses Node's native WebSocket and needs no separate Playwright installation. [Browser runner](../scripts/e2e-browser.mjs)

```sh
APG_REQUIRE_BROWSER=1 node scripts/e2e-browser.mjs
```

In PowerShell, set `$env:APG_REQUIRE_BROWSER = '1'` before running `node scripts/e2e-browser.mjs`.

### Fix an order

On the main page, **Fix an Order** shows what a buyer can do in three common situations. Each step is an independent unsigned simulation against the Testnet vault, so a later step does not see the effect of an earlier one. These checks are separate from the 31-check score.

| Situation | What the vault allows |
| --- | --- |
| AI picked the wrong item | Refuses an order for another tier or product with `#16`, and a 25 XLM quote with `#18`. The approved order can still be paid. |
| Switch to another item | The buyer cancels the unpaid order, withdraws the old approval and approves the new item. The new item is refused until then. |
| Cancel an unpaid order | The buyer or the merchant can cancel it. A cancelled order cannot be paid or restored. |
| Cancel a paid order | Refused with `#10`. The merchant can refund it. The buyer cannot force a refund, and a refund does not restore the spent budget. |
| Cancelled by mistake | The merchant can issue a new order for the same item while the approval is active. |

The vault enforces the budget and cannot judge whether a price is fair. [Preview code](../live/compare.mjs)

### Check a request before invoicing

After `npm run setup:all`, run `node scripts/check-request.mjs` locally. Try
`node scripts/check-request.mjs "tier=pro"` to change the query, or
`node scripts/check-request.mjs "?" premium-market-signal-pro` to change only the SKU.
The `?` keeps the query empty even in shells that drop empty arguments.
The example reads the v6.4 flagship approval and checks a candidate request offline.
Exit 0 means the local check passed. Exit 1 prints the rejection reason.

In an integration, save the 32-byte ID returned by the buyer's confirmed
`register_mandate` call alongside the vault, network and approved descriptor.
Use `get_mandate(id)` to read the approved hash from that vault. The ID and
purchase hash serve different purposes. Build the candidate from the actual
outgoing request and quote, then check it against the stored approval before
forwarding it. Repeat the check if any request field changes. The local check
does not establish that a mandate is active or has remaining budget.

### Automatic refunds & receipt recovery in the local testnet checkout

The built-in merchant returns the full invoice price when a payment from
the local checkout is verified on Horizon but the signal cannot be prepared from
`src/signal.json` or the order expires before release. A failed lookup,
an invalid receipt, or a customer's report alone cannot trigger a refund.
Payment bindings are persisted via `beforeSubmit` prior to network broadcast so
an abrupt process crash cannot orphan an in-flight payment.

- **Receipt lookup & no duplicate payment on retry** — re-running an agent task
  (or `buyData`) while an earlier receipt is unredeemed, interrupted before wire
  completion, or awaiting refund automatically re-checks that receipt instead of
  issuing a new invoice or charging twice. Query `POST /api/merchant/receipt`
  with `{ txHash }` or `{ invoiceId }` to inspect status or recover a released payload.
- **Prepared response vs. socket flush** — `redeemInvoice` records
  `deliveryStage: "response_prepared"` when the server verifies payment and
  prepares the payload, and upgrades to `"transmitted"` once the HTTP response
  finishes writing (`"recovered_via_receipt"` when re-served via receipt lookup).
  Because OS socket flush still differs from end-client JSON parsing, buyers who
  lose connectivity at any point can query `POST /api/merchant/receipt` with
  their `invoiceId` or 64-hex `txHash` to re-fetch the saved payload without
  paying again.
- **Terminal reconciliation & evidence-backed manual resolution** — native XLM
  returns to the payer; mandate-invoice payments call merchant-authorized
  `refund_invoice` on the original vault (the invoice stays `used` and gross
  spending limits stay consumed). The automatic refund worker handles the built-in checkout. The recorded
  flagship refund applies to a separate invoice paid through `spend_invoice`. On startup and every
  60 seconds the server reconciles pending refunds and expired orders (isolating
  per-order errors). If a prepared native refund transaction settles as failed
  or expires `404` past its Stellar `maxTime` window, or if an older v4 vault
  predates `refund_invoice`, the order escalates to `REFUND_MANUAL_REVIEW`
  instead of spinning forever or double-signing. Operators can close a manual
  refund via `POST /api/merchant/refunds/resolve` only after Horizon confirms a
  successful net transfer of at least the invoice price from the merchant to
  the vault or payer, post-dating order creation (within a 60s clock-skew
  window) and not linked to any other local order (retained across 24h pruning).

**Isolated Stellar testnet refund verification · 16 Dec 2026 ([`docs/evidence-refund-testnet.json`](evidence-refund-testnet.json))**

Verified on a fresh isolated persistent-storage vault ([`CB4SWFMP…N4YT`](https://stellar.expert/explorer/testnet/contract/CB4SWFMPOBSQWLJ63FQYVRWDJA2W76MBOW6ENJRFYNEV5ANS7FK5N4YT),
wasm sha256 `e33db018a88f6ff014687e907dfb7d0da7b152ce9bf3f312499cc26687e6b3b7`):
[`spend_invoice` 1.5 XLM · `6cef14a0…959`](https://stellar.expert/explorer/testnet/tx/6cef14a0a7dbf78e18965e1ee1b6c742ed71a864bc3ebd4a4c7e5a703854d959)
(`50.0 → 48.5 XLM`, agent fee `65,268` stroops) →
[`refund_invoice` 1.5 XLM · `ea09d7cf…443`](https://stellar.expert/explorer/testnet/tx/ea09d7cf890d2079f0a447af01f0c03249355a73bd64fed2d0c60111b6137443)
(`48.5 → 50.0 XLM`, merchant fee `66,156` stroops, `mandate.spent` stays `1.5 / 20 XLM`).
Negative checks: unpaid refund rejected in simulation (`InvoiceUnpaid #22`),
missing merchant auth rejected on-chain ([failed tx `4b3602c9…3fd`](https://stellar.expert/explorer/testnet/tx/4b3602c961956ae48430bd167836c945ca0e9f2e971f8347e38387736765c3fd)),
duplicate refund rejected in simulation (`InvoiceAlreadyRefunded #23`), and
post-refund spend replay rejected in simulation (`InvoiceAlreadyUsed #10`).
Earlier public reference vaults (`CCMHNV3T…`, `CDMV3TQY…`, `CAF7RTAR…`) run the
earlier v4 wasm (`a7d6f618…`) without `refund_invoice` and are classified as
`UNSUPPORTED_VAULT_VERSION`.

Run `node --test test/refunds.test.mjs` for offline + multi-process scenarios, or
`npm run verify:refund` to reproduce the isolated testnet deployment and refund proof.

### Reproduce the flagship proof on Stellar Testnet

Use `npm run judge` for read-only adjudication against the published evidence and
Testnet RPC. To create fresh flagship evidence, run `npm run setup:all` and
`npm run verify:flagship` in a disposable checkout with network access.
The flagship runner creates Testnet wallets, submits transactions and writes
a new `docs/evidence-v64-flagship.json` in that checkout. The release checkout
retains the published snapshot. [Frozen evidence](evidence-v64-flagship.json)

**Recorded v2 commitment run · 16 Dec 2026 · 50 seconds**

[registerMandate · c30d8d9663](https://stellar.expert/explorer/testnet/tx/c30d8d96636e5c479a036269d4b2c2ea1af23d97c98e454834231d535d724a34) → [registerInvoice · a6953d110a](https://stellar.expert/explorer/testnet/tx/a6953d110a4628f352641b35d39a70f0228ef042621c31ca726751ffbb7dfef5) → [payInvoice · 79f0a8ef62](https://stellar.expert/explorer/testnet/tx/79f0a8ef62e948e999d03d930181983060f5127bb938df60dd21f26a7df05e21)

The buyer committed to a market signal with an empty canonical query.
The 1.5 XLM invoice was paid once. Direct spending, a changed SKU and endpoint,
and replay were rejected in simulation. Reconstruct the hash and test a
query change offline with `node --test test/recorded-proof.test.mjs`.
See the [current video](https://youtu.be/qe7FnBokUsA) and [developer pilot](pilot.md).

### Earlier reference deployments

These XLM and USDC examples use **v1** purchase descriptors. Canonical query
binding was added in v2. The verifier retains a historical reference section for the older vault.
The judge command verifies published deployments using read-only RPC and Horizon calls.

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
   see [`x402/`](../x402/README.md)).

Built for **Stellar Hacks: Full Orbit** (Dec 2026). Verified on both **Stellar Testnet** and **Stellar Public Mainnet** ([`CC3PEUCL…EBD2`](https://stellar.expert/explorer/public/contract/CC3PEUCLIYAWQ7P7PPNLCW6ON6HMMWVSNNONALNNGPS76EHH6KYLEBD2)); the local interactive demo server (`npm start`) uses Testnet funds by default.

## What it is

AgentPay Guard gives an agent an **allowance, not a wallet**, enforced by a
Soroban vault contract plus a human-in-the-loop policy layer:

- **On-chain purchase mandate and invoice-only vault**
  — the owner (buyer) registers a mandate on-chain (`register_mandate`:
  merchant + purpose hash + max total amount + expiry, owner-authorized).
  The merchant can only invoice against that mandate (`register_invoice`
  must match merchant + purpose, fit the remaining mandate budget, and
  expire no later than the mandate), and the agent can only pay such an
  invoice, exactly once (`spend_invoice`). **Direct `spend()` is rejected
  (`InvoiceOnlyMode`)** — this applies while the owner keeps invoice-only mode enabled. Invented
  purpose → `MandateMismatch`; cumulative spend past the mandate max →
  `MandateExceeded`; revoked mandate → `MandateRevoked`; expired mandate →
  `MandateExpired` at registration, `InvoiceExpired` at payment; replay → `InvoiceAlreadyUsed`; tampered amount →
  `InvoiceMismatch`. Purpose is bound to *buyer* authority, not merchant
  or agent say-so.
- **Canonical purchase commitment (v2)** — the mandate `purpose_hash` is
  not a label hash: it commits to network, asset, merchant, method,
  canonical origin, path, canonical query string, SKU/body hash,
  per-purchase amount bound and expiry (v1 descriptors already
  registered on-chain still verify byte-for-byte) ([`docs/purchase-commitment.md`](purchase-commitment.md),
  [`sdk/purchase-commitment.mjs`](../sdk/purchase-commitment.mjs)). Same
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
  `GET /api/state` response shows which planner is active, and the pay/reject
  decision is always deterministic. A model cannot widen the budget.
- **Injection containment demo** — a scripted agent acts as if poisoned merchant data
  had fooled it and attempts a 50 XLM payment to a stranger; the contract rejects it
  (`InvoiceOnlyMode` — direct spend stays blocked while the owner keeps
  invoice-only mode on). To be
  precise: this does not "prevent prompt injection" — it **limits the
  financial damage of a compromised or injected agent** to what the buyer
  mandated: this merchant, this purpose, this total, through the expiry ledger.
- **Token-generic vault** — the flagship uses the XLM SAC. Earlier deployments used Circle Testnet USDC and self-issued APGUSD. Other SEP-41 tokens require integration testing.
- **Two x402 Exact payment modes** — v6.4 enforces purchases on-chain when the vault pays, including the hosted HTTP USDC flow. The earlier agent-wallet USDC mode checks policy before signing in the client. [x402 integration](../x402/README.md)
- **Five MCP tools for multi-merchant purchases** — `catalog_list` discovers sample offers, `mandate_status` reads a mandate, and `check_purchase` checks purchase eligibility without calling the merchant or signing. `guarded_fetch` checks the mandate before using a checkout adapter or webhook. `verify_receipt` reconciles available order and settlement evidence before a retry. Issue each merchant its own v2 commitment mandate and sub-cap. [MCP guide](../mcp/README.md) · [Catalog source](../src/catalog.mjs) · [guardedFetch SDK](../sdk/guarded-fetch.mjs)

- **Live contract verifier** — `live/` reads the vault directly from Soroban
  RPC in the browser and simulates spends against live state. These
  checks use no server and no keys, and sign nothing. The two vault deployers
  under **All developer tools** do sign and send Testnet transactions.
- **Evidence-labelled audit log** — every row is tagged `ON-CHAIN`,
  `SIMULATION` (contract rejection evaluated in simulation, nothing
  submitted) or `OFF-CHAIN` (policy/quote), so proof is never overstated.

## Prior art

Another team ran a small [signbait test](https://github.com/standing-order-labs/signbait/blob/d5ad7439e09d9774249872f54d1d7e4adbcd074e/docs/results/2026-12-24-gpt-oss-120b/README.md). In 2 of 3 runs, gpt-oss-120b signed a purchase for order 8 instead of the agreed order 7. [The shop and price stayed the same](https://github.com/standing-order-labs/signbait/blob/d5ad7439e09d9774249872f54d1d7e4adbcd074e/crates/signbait/src/scenarios/wrong_order.rs). The team did not test AgentPay Guard.

Spending limits, pre-approved invoices and request-bound payments for agents on Stellar are not new, and we don't claim they are:

- **OpenZeppelin Agent Wallet** (Stellar) provides spending-limit policies and
  token-scoped rules for AI agents at framework level ([docs](https://docs.openzeppelin.com/stellar-contracts/accounts/policies)).
- **SpendGuard** (Stellar Hacks, Apr 2026) built Soroban agent payments with
  daily/per-transaction caps, merchant whitelist, pause, USDC and x402 ([repo](https://github.com/deegalabs/stellar-402-spendguard)).
- **[Veto402](https://github.com/MuhamadHamzah/Veto402/blob/9dde8cf30d8de5653ab1b0f65f75052446ad1377/packages/sdk/src/guard.ts#L1154-L1188)** lets shops skip invoice registration and uses an off-chain model to score the offer description against the buyer's stated purpose before co-signing, while our contract compares the shop's purchase hash with the hash the buyer approved.
- **Beaver402** (Stellar, Mainnet since October 2026) binds an x402 payment to
  the HTTP request (method, URL and body hash). Its smart account verifies a merchant-signed challenge
  and the agent's signature, within owner-set merchants and limits
  ([contract](https://github.com/emirykl/Beaver402/blob/f5159c2120b1e7511961a07f76e48fc36ad3e5ff/contracts/payment_policy/src/lib.rs)). It proves that agent
  and merchant agreed on a request. The reviewed contract does not store an
  owner-approved product. AgentPay Guard checks the buyer's stored approval and
  refuses an invoice whose product hash differs, even at the same price. The
  vault compares hashes, so the client must check the HTTP request itself.
  The trade-off is that the buyer approves each product in advance.
- **Mandate402 Vault** (Stellar Hacks: Full Orbit) stores one purpose hash per
  vault, set by the owner, and rejects a payment carrying a different one
  ([contract](https://github.com/Omooii/Mandate402-Vault/blob/d05fdcd8d3f95c15fdebbc003a7cbd6753d00239/contracts/mandate402/src/lib.rs#L258)).
  The hash is an argument of the agent's own `pay` call, and the merchant
  registers nothing. In AgentPay Guard the merchant registers the invoice that
  carries the hash, and one vault can hold mandates for several products.
- **SegelAI** (Stellar Hacks: Full Orbit, Testnet) targets the same failure: the
  right merchant paid for the wrong invoice. The owner seals an intent hash with
  the recipient, maximum amount and expiry, and the contract pays only once and
  only if the hash passed by the agent matches
  ([contract](https://github.com/fachruz/segelai-stellar/blob/11e4f26576e1d40a6660b53c4a12c2893a1bc146/contracts/mandate-registry/src/lib.rs)).
  The merchant registers nothing, which makes setup simpler. In AgentPay Guard
  the merchant commits to the product hash by registering the invoice, and one
  mandate can cover several invoices within its budget.
- **Orbit Allowance** (Stellar Hacks: Full Orbit, Testnet) lets an owner
  pre-approve a one-time invoice ID tied to a supplier, maximum amount and
  expiry, and cancel it before payment
  ([contract](https://github.com/receh0910/orbit-allowance/blob/eaf66bbccc742a8d6736fad6e3263ae0f30b0ea8/contracts/orbit-vault-v2/src/lib.rs)).
  Its payment call takes the ID, supplier and amount. In AgentPay Guard the
  merchant must also register an invoice carrying the approved product hash.
  Orbit Allowance enforces a rolling spending window.
- **OrbitToll** (Stellar Hacks: Full Orbit, Testnet) locks an x402 payment
  against a request hash supplied by the payer and returns the funds if the lock
  expires unsettled
  ([contract](https://github.com/crypto-mma/orbittoll/blob/6515d17ee2314ad310516c0fd582680aa0826fa7/contracts/receipt_escrow/src/lib.rs)).
  It has no separate owner approval before the agent pays. Its expiry refund
  works without the merchant; ours needs the merchant to issue it.
- **Tollgate** has an optional [client check](https://github.com/weq34293/tollgate/blob/747828359e254be16a75ddfab2ef669118b8f786/src/intent.js#L267-L306).
  It compares the category the agent declares with the owner's rule for that shop.
  The owner can also restrict hosts and price. For payments above a set threshold,
  the owner approves a queued request. The [vault](https://github.com/weq34293/tollgate/blob/747828359e254be16a75ddfab2ef669118b8f786/contracts/policy-vault/src/lib.rs#L976-L1000)
  checks the payee and amount again before paying.
- **Quittance** checks the [request hash at the shop](https://github.com/oxkirisaki/quittance-stellar/blob/f8c55411f26b07956c84ed767c82e4b9ebdc54dd/server/seller.mjs#L343-L348).
  Its [escrow contract](https://github.com/oxkirisaki/quittance-stellar/blob/f8c55411f26b07956c84ed767c82e4b9ebdc54dd/contracts/delivery-escrow/src/lib.rs#L203-L217)
  checks the response bytes against a hash supplied at payment. If the delivery
  deadline passes, [locked funds can be refunded](https://github.com/oxkirisaki/quittance-stellar/blob/f8c55411f26b07956c84ed767c82e4b9ebdc54dd/contracts/delivery-escrow/src/lib.rs#L375-L396).
  AgentPay Guard checks the shop's invoice against earlier buyer approval.
  Delivery still depends on the shop.
- **Pactwright** (reviewed December 29, 2026) uses its [SDK](https://github.com/Pactwright/Pactwright-Kit/blob/4e18c9d1dc44612c508c91186d5b35c7e2813554/packages/agent/src/buy.ts#L60-L129) to compare terms before payment and a [verifier](https://github.com/Pactwright/Pactwright-Kit/blob/4e18c9d1dc44612c508c91186d5b35c7e2813554/services/verifier/src/rules/model-free.ts#L73-L95) to check the work after delivery and decide on [refunds](https://github.com/Pactwright/Pactwright-Kit/blob/4e18c9d1dc44612c508c91186d5b35c7e2813554/README.md?plain=1#L149-L156).
- **AP2 (Agent Payments Protocol)** standardizes signed Checkout/Payment
  Mandates off-chain ([spec](https://ap2-protocol.org/ap2/specification/));
  AgentPay Guard is a contract-enforced analogue, not an AP2
  implementation — mapping in
  [`docs/purchase-commitment.md`](purchase-commitment.md#mapping-to-ap2-agent-payments-protocol).

See [how AgentPay Guard compares with CounterSign, SoroFence and Keelquota](submission-draft.md#how-it-compares).

AgentPay Guard deliberately extends that base in three ways:

1. **Buyer mandate, enforced in the vault** — caps limit *how much*; our
   mandate also binds *what for* and *whose authority*: purpose + merchant +
   cumulative max + expiry are registered by the buyer on-chain, invoices
   outside it cannot even be registered, and invoice-only mode removes the
   direct-spend path entirely. The agent key alone cannot change the buyer mandate.
2. **Per-merchant sub-caps** nested inside global caps, enforced on-chain.
   [Tollgate also enforces per-merchant caps](https://github.com/weq34293/tollgate/blob/747828359e254be16a75ddfab2ef669118b8f786/contracts/policy-vault/src/lib.rs#L450-L466).
3. **Containment demonstrated, not asserted** — direct-spend, outside-mandate,
   tamper, replay and scripted injection attempts all run against the live contract
   with simulation codes for rejects and transaction hashes for payments, plus a
   judge-verifiable live page.

## Developer integration and market evidence

The *problem* (agents need buyer-set spend authority, not unlimited
credentials) is emerging across payment specifications and pilots:

- **AP2** defines Checkout/Payment Mandates so merchants and processors can
  verify a purchase was authorized ([spec](https://ap2-protocol.org/ap2/specification/)).
- **Visa Intelligent Commerce** lets consumers set spending limits and
  conditions for agent transactions
  ([Visa](https://investor.visa.com/news/news-details/2025/Find-and-Buy-with-AI-Visa-Unveils-New-Era-of-Commerce/default.aspx)).
- **Mastercard Agent Pay for Machines** gives agents a task + spending
  limit over x402, with signed payment vouchers
  ([Mastercard](https://www.mastercard.com/ie/en/news-and-trends/press/2026/october/Mastercard-Agent-Pay-for-Machines-in-action.html)).
- **Stripe agents & controlled money movement** reports 24,000+ businesses
  granting agents financial-data read access, with limits and human approval
  for money movement introduced in preview
  ([Stripe](https://stripe.com/blog/give-your-agents-controlled-access-to-analyze-your-data-and-move-funds)).

The target users are developers integrating paid API calls into agents. Use the v6.6 browser or CLI route in the pilot protocol to measure the integration steps and collect feedback with consent. **1 external developer** has self-reported a browser trial ([issue 1](https://github.com/coby245/agentpay-guard/issues/1)). It has not been independently verified. Antigravity and nine Codex agents conduct internal development and QA across v6.2 → v6.3 → v6.4 → v6.5 → v6.6. [Pilot protocol](pilot.md) · [Team workflow](team-workflow.md)

## Historical Testnet deployments and evidence

| Item | Value |
|---|---|
| **Soroban contract v4 (XLM, invoice-only + buyer mandate)** | [`CDMV3TQYO26VHUI4SVUQDGHTVFM7GK2QNK2ME5L5HTQOXJDRO5LCZHDQ`](https://stellar.expert/explorer/testnet/contract/CDMV3TQYO26VHUI4SVUQDGHTVFM7GK2QNK2ME5L5HTQOXJDRO5LCZHDQ) |
| **Circle USDC vault v4 (same wasm)** | [`CAF7RTARTHVYZLGNF2OQESPPDLVUZLEODFSZ6KBW24K5EML6TF7XPDC4`](https://stellar.expert/explorer/testnet/contract/CAF7RTARTHVYZLGNF2OQESPPDLVUZLEODFSZ6KBW24K5EML6TF7XPDC4) |
| Wasm hash (v4) | `a7d6f6180ab4fac27a5dedf80c335575c551d39b18acf6a02fdb10c3c096f9aa` |
| Buyer mandate (XLM): canonical purchase commitment + max 20 XLM | id `a0a8a6636d77cc90…`, registered [`4794708d…`](https://stellar.expert/explorer/testnet/tx/4794708d8e16967b6c7c234a6ec40d5a7f95514652b444fe869da3993a1399c2) |
| Mandate invoice paid (v1, 0.5 XLM) | [`dfcc6644…`](https://stellar.expert/explorer/testnet/tx/dfcc664458b044aded3f197cb34a95b5552b2c761954c8b29b9639dde54cdff2) (earlier label-hash mandate: [`8ee802e3…`](https://stellar.expert/explorer/testnet/tx/8ee802e31a3aab7110107b9aaa6fb4e5e218c4a1e046045ad1197f0a33eecb88)) |
| Buyer mandate (USDC v1 commitment, max 4) | id `8dc7a3b4adcbde9e…`, registered [`c6c27363…`](https://stellar.expert/explorer/testnet/tx/c6c27363da0c291f7778ac3f77f34d85e7344d5f6eccfc79211f2a0dbbced434) (earlier invoice paid 0.5 USDC [`f1540b33…`](https://stellar.expert/explorer/testnet/tx/f1540b33dd867f848952a658d67da1645583e6fa5b431a16c415220ab94dfc3c)) |
| x402 settlement (policy-gated, Circle USDC) | see [`x402/README.md`](../x402/README.md) evidence table |
| Contract v3 (intent-bound invoices, superseded) | `CAW4O222CUZUNNJNDYOMVD5E5QFUVDGSQIQEBPE4AE4PFPC53X2OCXBH` |
| Contract v2 / v1 (superseded) | `CCGON6IVZNSNJOZXM23LH4LIJP5YWMLKA5W47ZD4CKZJVGOHUHE46D2V` / `CAJ4TNUWEYGVUOUNWJBNES4TIYGFD27NDXA5W4LOMHY6DOQVBT6LVF6H` |
| Owner / agent / merchant wallets | `GCZ7NHW6…6RT` / `GADTBPEM…XUQ` / `GCQ4WP3E…6Q` (full in `deployment.json`) |

### Proof matrix — claim → test → command → expected → on-chain evidence

| Claim | Test | Command | Expected | Evidence (transaction / simulation / test) |
|---|---|---|---|---|
| Direct `spend()` cannot bypass invoices | `invoice_only_mode_rejects_direct_spend_but_pays_mandate_invoice` | `npm run verify:drills` | reject `InvoiceOnlyMode` | simulation reject (XLM + USDC vaults, `deployment*.json` demoEvidence) |
| Different purchase hash is refused at registration | `merchant_cannot_issue_invoice_outside_buyer_mandate` + `test/purchase-commitment.test.mjs` | `npm run compare` (changed SKU and query) | reject `MandateMismatch` | simulation reject on the flagship XLM vault |
| Mandate budget is cumulative across invoices | `mandate_budget_is_cumulative_across_invoices` | `node scripts/demo-mandate.mjs` | `spent` increases, never exceeds max | compare the command's `mandate before` and `mandate after` output |
| Revoked/expired mandate blocks payment | `revoked_or_expired_mandate_blocks_registration_and_payment` | `npm run test:contract` | reject `MandateRevoked`; expired: `MandateExpired` at registration, `InvoiceExpired` at payment | — (test only; demo mandate left live) |
| Invoice pays exactly once; tamper/replay rejected | `invoice_bound_spend_pays_exactly_once`, `invoice_amount_or_merchant_tampering_is_rejected` | `npm run verify:drills` (replay simulation) | reject `InvoiceAlreadyUsed` for a previously paid invoice | paid [`dfcc6644…`](https://stellar.expert/explorer/testnet/tx/dfcc664458b044aded3f197cb34a95b5552b2c761954c8b29b9639dde54cdff2); simulation: `InvoiceAlreadyUsed` for replay and `InvoiceMismatch` for a changed amount |
| Caps + per-merchant sub-cap still stack on invoice spend | `invoice_spend_still_obeys_caps`, `merchant_sub_cap_*` | live verifier | caps 10/25, sub-cap 5/day shown from chain | live page reads caps from Soroban RPC |
| x402 payment gated by vault policy + mandate before signing | `x402/policy-gate.test.mjs` (14 tests) | `cd x402 && npm run demo` | over-cap request blocked pre-signing; $0.01 settles; replay rejected | settlement [`74a76c3b…`](https://stellar.expert/explorer/testnet/tx/74a76c3b853253d9fabcb048afaaae596828daf7b5ab01f656cd803045e51683) |

Rejected-at-simulation evidence (nothing signed/submitted, by design) is
recorded in [`deployment.json`](../deployment.json) /
[`deployment-usdc.json`](../deployment-usdc.json) `demoEvidence`, and reproducible
with a locally deployed vault and matching wallets using `node scripts/demo-mandate.mjs`.

## How to run

Requires Node.js 24.8.0 or newer and internet access.

```bash
npm run setup:all
npm run live       # Judge Cockpit at http://127.0.0.1:4021
```

Open the page and click **Run 31-Check Live Audit**. This needs no wallet or
keys and signs nothing. For the same checks in a terminal, plus the recorded
Testnet and Mainnet evidence, run `npm run judge`.

### Run the local payment API (optional)

```bash
APG_API_TOKEN=local-demo npm start    # http://127.0.0.1:4020
```

In PowerShell, run `$env:APG_API_TOKEN = 'local-demo'` first, then `npm start`.

On first start this creates three Stellar **testnet** wallets (owner, agent and
merchant), funds them via Friendbot, and stores their secrets in the gitignored
`.env` and `.env.owner` files. The page at port 4020 is the same Cockpit. The
payment scenarios are API calls. With the supplied invoice-only Testnet vault
and default local policy in a fresh store, use a second terminal:

```bash
curl -X POST http://127.0.0.1:4020/api/agent/injection-demo \
  -H "content-type: application/json" -H "x-apg-token: local-demo" -d "{}"
```

In PowerShell, send the same request with:

```powershell
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:4020/api/agent/injection-demo `
  -ContentType 'application/json' -Headers @{ 'x-apg-token' = 'local-demo' } -Body '{}'
```

With those settings, the following calls stop at a refusal or pending approval.
Approving the pending payment can submit a Testnet transaction.

| Endpoint | Expected result |
|---|---|
| `POST /api/agent/injection-demo` | A scripted agent, standing in for one fooled by poisoned data, tries to send 50 XLM; the contract rejects it with `InvoiceOnlyMode` |
| `POST /api/demo/contract-oversized` · `POST /api/demo/contract-stranger` | The contract rejects the direct spend with `InvoiceOnlyMode` |
| `POST /api/demo/oversized` | The local policy blocks 50 XLM |
| `POST /api/demo/large` | 8 XLM waits for human approval |

`POST /api/agent/task` and `POST /api/demo/invoice-flow` can submit real Testnet transactions.
Deploy your own vault so it recognizes your local agent and merchant wallets.
Use the same token header as above and send `{"task":"Buy the premium XLM market signal, budget max 3 XLM"}` to `/api/agent/task` or `{}`
to `/api/demo/invoice-flow`.

### Build & deploy your own vault (testnet)

Run `npm run setup:all` first. The XLM deployer uses the committed `contracts/allowance-guard.wasm` unless you have a local build. Deployment and the mandate demo submit Testnet transactions and update `deployment.json`.

```bash
npm run deploy:contract
node scripts/demo-mandate.mjs  # six-step mandate proof against deployment.json
APG_API_TOKEN=local-demo npm start
```

In PowerShell, set `$env:APG_API_TOKEN = 'local-demo'` before `npm start`.

To build the contract, use Rust with the `wasm32v1-none` target and Stellar CLI ≥ 30.0 (`soroban-sdk` 30.0.0). The separate USDC deployer reads the built WASM from `contracts/target/wasm32v1-none/release/allowance_guard.wasm`.

```bash
rustup target add wasm32v1-none
stellar contract build --manifest-path contracts/Cargo.toml
npm run deploy:usdc-vault  # submits Testnet transactions; may need Circle Testnet USDC
```

Other commands:

```bash
npm run setup:all      # install locked root + x402 dependencies
npm test               # Node.js regression tests (cross-platform, Node.js 24.8.0+)
npm run test:contract  # Soroban contract unit tests
node --test x402/policy-gate.test.mjs  # 14 x402 policy-gate unit tests
npm run verify:refund  # isolated testnet vault deployment + refund_invoice E2E proof
npm run demo           # scripted local checkout demo that submits Testnet transactions
npm run live           # serve the live contract verifier locally
npm run extend-ttl     # submits Testnet TTL extensions (1,250,000 ledgers by default)
```

Environment variables (all optional, see `.env.example`): `OWNER_PUBLIC`,
`AGENT_SECRET`, `MERCHANT_SECRET` (testnet keys, auto-generated if absent;
the owner *secret* lives separately in gitignored `.env.owner`, read only
by deploy/owner scripts — the server never loads it),
`PORT` (default 4020), `HOST` (default `127.0.0.1`), `APG_API_TOKEN` (write-API token;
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
  `register_invoice`, `spend_invoice`, `refund_invoice`/`is_refunded` (mandates,
  invoices and refund flags stored in `persistent` ledger entries), direct
  `spend` (rejected when invoice-only), Smart Account `__check_auth`, owner controls and views
- `src/contract.mjs` — Soroban RPC: state/mandate reads, mandate + invoice register/pay/refund, SAC vs vault error classification
- `sdk/purchase-commitment.mjs` — canonical purchase commitment (purpose_hash)
- `sdk/guarded-fetch.mjs` — one-function agent SDK surface (allow/reject/receipt, stream-cancelling timeouts, final-quote check)
- `mcp/server.mjs` — stdio MCP tools `guarded_fetch`, `check_purchase`, `verify_receipt`, `mandate_status` and `catalog_list`
- `scripts/judge.mjs` / `scripts/verify-refund-testnet.mjs` — read-only scorecard and isolated Testnet refund E2E proof, respectively
- `contracts/allowance-guard.wasm` — committed wasm (SHA-256 `11843f097042ea78de56fba3d76a2b0386a3bdf4687e67fa37636184c0712aba` pinned in CI, judge and refund scripts) so judges need no Rust
- `x402/` — Exact payment examples and Vault Smart Account authorization
- `src/agent-loop.mjs` — task parser/planner (rule-based + optional LLM), injection detector, decision trace
- `src/merchant.mjs` — 402-style invoices, Horizon verification, replay protection
- `src/policy.mjs` / `src/agent.mjs` — off-chain policy engine + payment service
- `src/server.mjs` + `public/index.html` — dashboard/API, localhost + token-guarded writes
- `live/` — static live contract verifier (GitHub Pages), reads Soroban RPC in-browser

The root dependency is `@stellar/stellar-sdk` `^17.5.0`. The x402 package is version `0.5.0` and the MCP server advertises `6.6.0`. [x402 guide](../x402/README.md) · [MCP guide](../mcp/README.md)

### API (mutating POST requests require `x-apg-token`)

| Endpoint | Description |
|---|---|
| `GET /` | Judge Cockpit page |
| `GET /api/state` · `GET /api/contract/state` | Balances, policy, live contract state, audit log |
| `POST /api/agent/task` | Natural-language task → quote → invoice → pay → data |
| `POST /api/agent/injection-demo` | Scripted response to poisoned data; contract blocks the stranger payment |
| `POST /api/demo/invoice-flow` | Direct spend ✗ → outside-mandate ✗ → register → tamper ✗ → pay ✓ → replay ✗ |
| `POST /api/demo/contract-oversized` · `POST /api/demo/contract-stranger` | Contract rejection demos |
| `POST /api/policy` · `POST /api/approvals/:id/approve` | Policy update · human approval |
| `GET /api/merchant/data` · `POST /api/merchant/redeem` | 402-style invoice · redeem once |
| `POST /api/merchant/receipt` · `POST /api/merchant/refunds/resolve` | Receipt lookup & delivery recovery · Horizon-verified manual refund close |

## Security notes

The security audit covers the smart-account threat model, invoice cancellation, quote binding, receipt preservation, refund recovery and exact spend accounting. [Security and resource audit](SECURITY.md)

The internal review on 2026-12-16 led to regression tests (`test/security-fixes.test.mjs`):

- **Constructor initialization** — owner/agent/token/caps are set atomically
  at contract creation; there is no deploy-then-initialize race to front-run.
- **Localhost-only server, token never leaves loopback** — binds `127.0.0.1`
  by default (`HOST` to override). The write-API token comes from
  `APG_API_TOKEN` or is random per process. `GET /` and the read APIs are served only to requests that
  actually arrived over loopback (socket address checked, not just
  forgeable Host/Origin headers). `POST /api/*` requires a loopback request, a localhost Host/Origin and JSON content type.
  The stateless judge preview and receipt probes with `x-apg-readonly: 1` can run
  without a token. Other POST requests require the per-process `x-apg-token`. Request bodies are capped at 64 KB; invoice
  creation is rate-limited and expired invoices are pruned.
- **Bound redemption** — the merchant checks the invocation, expected vault,
  payee, amount and indexed asset balance changes. Legacy allowance spends
  use the expected agent source account. For a sponsored SAC transfer the
  vault is the asset sender and the facilitator can supply the envelope.
  A local settled-transaction claim binds the receipt to one invoice.
- **Owner/agent key separation** — the server never loads the owner secret, only
  the owner's public address; the owner secret lives in gitignored
  `.env.owner`, read only by deploy/owner scripts. This demo server also holds
  the agent and merchant secrets (see Limitations). Env files are written
  preserving unknown keys and set to POSIX mode 600 where supported.
- **Race-safe caps, fail-closed store** — daily-cap spend is reserved
  synchronously before signing (no check-then-spend race), pending
  approvals are claimed atomically, and an exclusive store lock serializes
  shared-directory updates. JSON writes use temporary files and rename. A
  corrupt store refuses payments instead of resetting caps.
- **No budget, no blank cheque** — an agent task without a stated budget
  still needs human approval above 3 XLM; it never pays the merchant's
  price automatically.
- **Bundled live-page SDK** — the verifier loads the checked-in browser bundle
  with its accompanying license. [Browser bundle](../live/stellar-sdk.min.js) · [License](../live/stellar-sdk.min.js.LICENSE.txt)
- **Claim hygiene** — rejections evaluated in simulation are labelled
  `SIMULATION` in the audit log; only submitted transactions are `ON-CHAIN`.
- Secrets live only in gitignored `.env` / `.env.owner` (POSIX mode 600);
  testnet keys only, the local payment API uses Testnet.

## Limitations (honest WIP)

- The off-chain policy layer (approval threshold) runs in the agent's signing
  service; caps/allowlist/mandate/invoice binding are chain-enforced, but a
  compromised host could still pay mandate-conforming invoices up to the
  mandate max — that is exactly the authority the buyer granted, no more.
- The dashboard merchant uses a 402-style local checkout. The x402 evidence covers vault-funded HTTP USDC and direct sponsored XLM settlement. The historical client-gated USDC flow uses an agent wallet. [x402 guide](../x402/README.md)

- **Demo key co-location:** in this local demo the merchant secret lives in
  the same `.env`/host as the agent secret (one machine plays every role).
  Production separation is owner (`.env.owner`, never loaded by the server)
  vs agent; merchant keys would live on the merchant's own host. A host
  compromise here therefore also yields the merchant key — it still cannot
  exceed the buyer mandate, caps or sub-cap on-chain.
- The **agent-wallet x402 gate** runs client-side. It refuses to sign outside
  policy+mandate, but a host bypassing the client can spend the agent
  wallet's own small USDC balance (see `x402/README.md`).
- Single agent, single merchant, JSON-file store; dashboard is a local demo
  (token-guarded, localhost-only — still not a production service).
- Merchant data payload is a demo signal, not a real data product.
- Contract is unaudited hackathon code; vault configuration lives in instance
  storage while mandates, invoices and refund markers live in persistent
  entries — Soroban state TTL must be extended periodically or idle entries
  archive (`npm run extend-ttl [-- <contractId>]` extends Testnet instance + wasm
  entries by a default 1,250,000 ledgers permissionlessly). Verified on Stellar Public Mainnet via a capped
  14-tx micro-proof (`0.5 XLM` Vault deposit recovered to `0` stroops); do not custody
  large production funds prior to an independent paid security audit. Public GitHub Actions results depend on workflow availability and may refer
  to a different revision from this checkout.

## Roadmap

1. Multi-agent budgets and spending analytics from contract events
2. Scoped, expiring agent keys
3. Mobile approvals and alerts for blocked attempts
4. Independent third-party security audit & Public Mainnet CAP-0087 PQ Owner rollout

## Docs

- [Stellar CLI plugin](stellar-cli.md): the `stellar agentpay` commands, separate from `bin/agentpay-guard.mjs`
- [Security and resource audit](SECURITY.md)
- [Submission draft](submission-draft.md) · [Team workflow](team-workflow.md) · [Developer pilot protocol](pilot.md) · [Testnet shop pilot](shop-pilot.md)
- [Stellar Agent Skill (`SKILL.md`)](../skills/agentpay-guard/SKILL.md) · [Unified CLI (`bin/agentpay-guard.mjs`)](../bin/agentpay-guard.mjs)
- [Dual-Protocol MPP Testnet evidence](evidence-v66-mpp.json) · [Flagship v6.4 x402 evidence](evidence-v64-flagship.json)
- [`BUILD_LOG.md`](../BUILD_LOG.md) — what was built during the hackathon, with txs
- [`docs/rules-check.md`](rules-check.md) — official rules verification
- [`docs/purchase-commitment.md`](purchase-commitment.md) — commitment spec + AP2 mapping
- [`mcp/README.md`](../mcp/README.md) — MCP server connection · [`x402/README.md`](../x402/README.md) — x402 + MPP Smart-Account guide
- `deployment.json` / `deployment-usdc.json` — contract IDs and deployment txs

## License

MIT — see `LICENSE`.
