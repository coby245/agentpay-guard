# Stellar Hacks: Full Orbit — submission draft (DoraHacks)

**Project name:** AgentPay Guard

**Tagline:** On-chain purchase mandate for AI agents on Stellar — the buyer
registers merchant + purpose + max + expiry on-chain, the vault is
invoice-only, and the agent can only pay mandate-conforming invoices, once.

**Track/category:** AI agents / payments (pick closest available on the form)

## Description

AI agents that can pay are useful. AI agents with an unrestricted wallet are a
liability: one prompt injection, one bug, one runaway loop, and the balance
is gone. Spending caps alone (the existing prior art: OpenZeppelin Agent
Wallet, SpendGuard; signer-firewall policy: OrbitGuard-402 in this hackathon)
limit *how much* an agent can spend — but a compromised agent or host can
still spend the full envelope on the wrong thing, for an invented purpose.

AgentPay Guard binds spend authorization to a **buyer mandate registered
on-chain by the owner**: merchant + purpose hash + cumulative max amount +
expiry (`register_mandate`). The vault runs **invoice-only** — direct
`spend()` is rejected by the contract (`InvoiceOnlyMode`), so there is no
path around the mandate. The merchant can only invoice against the mandate
(matching merchant + purpose, inside remaining budget and expiry); an
invented purpose fails at registration (`MandateMismatch`). The agent pays
exactly that invoice, exactly once, inside layered caps (per-transaction
10 XLM, daily 25 XLM, per-merchant sub-cap 5 XLM/day, allowlist). Cumulative
mandate spend can never exceed the mandate max (`MandateExceeded`); revoked
or expired mandates block payment; tamper → `InvoiceMismatch`, replay →
`InvoiceAlreadyUsed` — all rejected by Soroban contract state, not by
client-side policy a compromised host could skip.

Three proof points judges can verify in a minute:
1. Buyer mandate registered on-chain, mandate invoice paid 1.5 XLM
   (tx links below); live verifier reads mandate spent/max from chain.
2. Every escape hatch rejected by the contract: direct spend
   (`InvoiceOnlyMode`), outside-mandate invoice (`MandateMismatch`),
   tampered amount, replay — re-runnable via `node scripts/demo-mandate.mjs`.
3. Same vault in **Circle testnet USDC** (mandate invoice paid 0.5 USDC),
   plus a real **x402** pay-per-call flow (`@x402/stellar`, Coinbase
   facilitator) policy-gated by the vault before signing — honestly scoped:
   the gate enforces policy at signing time; the vault is the policy source,
   not the x402 settlement payer.

On top sits a real agent loop: natural-language task + budget → 402-style
quote → merchant invoices against the mandate → agent pays the exact invoice
→ merchant verifies on Horizon → data released, with a decision trace
(rule-based planner offline, LLM-pluggable, pay/reject always deterministic),
a one-function `guardedFetch(url, {maxAmount, purpose, pay})` SDK surface,
and a containment demo: poisoned merchant data fools the agent into
attempting a 50 XLM stranger payment — the contract rejects it. Precisely:
this limits the financial damage of a compromised or injected agent to the
mandate the buyer granted; it does not claim to detect prompt injection.

Everything is on Stellar testnet with real transactions; all code was built
during the hackathon (see BUILD_LOG.md).

## Links

- GitHub (public): https://github.com/coby245/agentpay-guard
- Live contract verifier: https://coby245.github.io/agentpay-guard/live/
- Soroban contract v4 (XLM, invoice-only):
  https://stellar.expert/explorer/testnet/contract/CDMV3TQYO26VHUI4SVUQDGHTVFM7GK2QNK2ME5L5HTQOXJDRO5LCZHDQ
- Circle USDC vault v4:
  https://stellar.expert/explorer/testnet/contract/CAF7RTARTHVYZLGNF2OQESPPDLVUZLEODFSZ6KBW24K5EML6TF7XPDC4
- Demo video (optional item, 92s v2; v4 flow in README proof matrix):
  [upload agentpay-guard-demo-v2.mp4 or paste hosted link]

## Evidence transactions (testnet)

- Buyer mandate registered (XLM, max 20): b9add54b5a72af4176011e463f3854887a795adcd9dac5cf69eb01fe6366a946
- Mandate invoice registered: 5ce904c3768ab3d1037c7243ca1644ecb7d2a5fd00b433bccbbebc75a5d62c2f
- Mandate invoice paid 1.5 XLM: 8ee802e31a3aab7110107b9aaa6fb4e5e218c4a1e046045ad1197f0a33eecb88
- USDC mandate registered (max 4): c2c40f6862277b958ad868a9a54008f1996648c81492f875386a7a1545a006b6
- USDC mandate invoice paid 0.5 USDC: f1540b33dd867f848952a658d67da1645583e6fa5b431a16c415220ab94dfc3c
- Direct spend / outside-mandate invoice / tamper / replay rejected by the
  contract in simulation (InvoiceOnlyMode / MandateMismatch /
  InvoiceMismatch / InvoiceAlreadyUsed) — recorded in deployment*.json
  demoEvidence, covered by 20 contract unit tests, re-runnable:
  `node scripts/demo-mandate.mjs`
- x402 settlement + over-cap pre-signing block: see x402/README.md

## Judging mapping (30/25/25/20)

- Working product (30): full loop runs on testnet from one command; live
  verifier reads vault + mandate state; 6-step proof script.
- Innovation (25): buyer-registered on-chain purchase mandate + invoice-only
  vault — purpose bound to buyer authority, no direct-spend bypass —
  beyond caps/signing-policy prior art (README prior-art section).
- Market fit (25): agent operators buying API/data/compute get a mandate
  they control; merchants get amount-exact single-use intents; USDC-proven;
  x402-gated; guardedFetch SDK surface.
- Code quality (20): 20 contract + 48 JS + 6 x402 tests (incl. security-audit
  regression tests), constructor init, localhost token-guarded write API,
  fully-bound merchant redeem, owner/agent key separation, TTL extend
  script, provenance-labelled audit, honest limitations.

## Tech stack

Soroban smart contract (Rust, soroban-sdk 30), Stellar JS SDK + Horizon/RPC,
Node.js dashboard/API, x402 (`@x402/stellar`), XLM + Circle USDC via Stellar
Asset Contracts (any SEP-41 token).

## How to run

```bash
git clone https://github.com/coby245/agentpay-guard
cd agentpay-guard && npm install && npm start   # http://127.0.0.1:4020
npm test && npm run test:contract
node scripts/demo-mandate.mjs   # 6-step mandate proof run (testnet)
cd x402 && npm install && npm run demo   # policy-gated x402 USDC flow
```

## What's next

Vault-as-payer x402 via Soroban custom account (`__check_auth`) so mandate
enforcement and settlement are one transaction; session keys with expiry;
multi-agent mandates; audited mainnet launch.

## Honest limitations

Testnet only; contract unaudited; dashboard merchant flow is 402-style
(real x402 in x402/, policy-gated at signing, vault not settlement payer);
daily window is UTC-day based; dashboard is a localhost-only, token-guarded
demo; planner is rule-based unless an LLM key is configured; a compromised
host can still pay mandate-conforming invoices up to the mandate max — that
is the authority the buyer granted, no more.
