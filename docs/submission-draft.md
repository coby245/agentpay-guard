# Stellar Hacks: Full Orbit — submission draft (DoraHacks)

**Project name:** AgentPay Guard

**Tagline:** Intent-bound spending allowance for AI agents on Stellar — the
agent can only pay merchant-issued invoices, exactly once, inside on-chain caps.

**Track/category:** AI agents / payments (pick closest available on the form)

## Description

AI agents that can pay are useful. AI agents with an unrestricted wallet are a
liability: one prompt injection, one bug, one runaway loop, and the balance
is gone. Spending caps alone (the existing prior art: OpenZeppelin Agent
Wallet, SpendGuard) limit *how much* an agent can spend — but a compromised
agent can still spend the full envelope on the wrong thing, to the wrong
merchant, at an inflated amount.

AgentPay Guard binds spend authorization to **intent**: the merchant registers
an invoice on-chain (merchant + amount + purpose hash + expiry + nonce,
merchant-authorized), and the agent can only pay exactly that invoice, exactly
once, inside layered caps (per-transaction 10 XLM, daily 25 XLM, per-merchant
sub-cap 5 XLM/day, allowlist). Tampered amount → `InvoiceMismatch`; replay →
`InvoiceAlreadyUsed`; expired → `InvoiceExpired` — all rejected by the Soroban
contract itself. Owner controls (pause, rotate/revoke agent, withdraw) and
constructor initialization (no front-run window) complete the vault.

On top sits a real agent loop: natural-language task + budget → 402-style
quote → merchant registers the invoice on-chain → agent pays the exact invoice
→ merchant verifies on Horizon → data released, with a decision trace
(rule-based planner offline, LLM-pluggable, pay/reject always deterministic).
Our containment demo: poisoned merchant data fools the agent into attempting a
50 XLM payment to a stranger — the contract rejects it. Precisely: this limits
the financial damage of a compromised or injected agent; it does not claim to
detect prompt injection.

The same vault runs denominated in **Circle testnet USDC** (deployed, agent
spend verified) and XLM. A live contract verifier reads the vault from Soroban
RPC in the browser. Everything is on Stellar testnet with real transactions
judges can verify; all code was built during the hackathon (see BUILD_LOG.md).

## Links

- GitHub (public): https://github.com/coby245/agentpay-guard
- Live contract verifier: https://coby245.github.io/agentpay-guard/live/
- Soroban contract v3 (XLM): CAW4O222CUZUNNJNDYOMVD5E5QFUVDGSQIQEBPE4AE4PFPC53X2OCXBH
  https://stellar.expert/explorer/testnet/contract/CAW4O222CUZUNNJNDYOMVD5E5QFUVDGSQIQEBPE4AE4PFPC53X2OCXBH
- Circle USDC vault: CBMFHLY36JQEIVH7GDWMIYBAZP2I5PYJIWMQBFMYPLU6TOXQPF6EKPYC
- Demo video (optional item, 92s): [upload agentpay-guard-demo-v2.mp4 or paste hosted link]

## Evidence transactions (testnet)

- Invoice registered on-chain: bbd47750785ea11af9fd022d9e1f4c62a9f0387db0183f6f390d74183547104c
- Invoice-bound spend 1.5 XLM: be8b77493c9465fa871dce6d6017df145908d3bb3d59c19f897ba4a20725ab86
- Agent task end-to-end via registered invoice: ab3ce8563ba321643f6b8313ada6a9bc306d7193ce61b21b3b908ffd90c671dd
- USDC vault: deposit 10 USDC 06208ddf9b774d82c252499b0a155fe1108c26969d807ce5450d2d717957811f;
  agent spend 2 USDC 6acc7e40ebcc50a87ffefd5dd555aa0fd8070a6562d578a0179c4cfdb8c2c735
- Tamper/replay/oversized/stranger/sub-cap attempts rejected by the contract in
  simulation (InvoiceMismatch / InvoiceAlreadyUsed / PerTxCapExceeded /
  MerchantNotAllowed / MerchantCapExceeded) — labelled SIMULATION in the audit
  log, covered by 16 contract unit tests.

## Judging mapping (30/25/25/20)

- Working product (30): full loop runs on testnet from one command; live verifier.
- Innovation (25): single-use intent-bound invoice spend authorization layered
  inside caps — beyond spending-limit prior art (see README prior-art section).
- Market fit (25): agent operators buying API/data/compute; merchants get
  amount-exact single-use payment intents; USDC-proven for production.
- Code quality (20): 16 contract + 43 JS tests (incl. security-audit regression tests),
  constructor init, localhost token-guarded write API (token served only
  over true loopback), fully-bound merchant redeem, owner/agent key
  separation, provenance-labelled audit, honest limitations.

## Tech stack

Soroban smart contract (Rust, soroban-sdk 30), Stellar JS SDK + Horizon/RPC,
Node.js dashboard/API, XLM + Circle USDC via Stellar Asset Contracts
(any SEP-41 token).

## How to run

```bash
git clone https://github.com/coby245/agentpay-guard
cd agentpay-guard && npm install && npm start   # http://127.0.0.1:4020
npm test && npm run test:contract
```

## What's next

x402-protocol-compatible responses on intent-bound invoices, session keys with
expiry, multi-agent budgets, SDK for agent frameworks, audited mainnet launch.

## Honest limitations

Testnet only; contract unaudited; 402 flow is 402-style, not yet x402
interoperable; daily window is UTC-day based; dashboard is a localhost-only,
token-guarded demo; planner is rule-based unless an LLM key is configured.
