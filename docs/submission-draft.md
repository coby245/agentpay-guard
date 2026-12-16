# Stellar Hacks: Full Orbit — submission draft (DoraHacks)

**Project name:** AgentPay Guard

**Tagline:** A controlled spending allowance for AI agents on Stellar — caps, allowlists and human approval, enforced on-chain by a Soroban vault.

**Track/category:** AI agents / payments (pick closest available on the form)

## Description

AI agents that can pay are useful. AI agents with an unrestricted wallet are a liability: one prompt injection, one bug, one runaway loop, and the balance is gone.

AgentPay Guard gives an agent an allowance instead of a wallet. The owner deposits XLM into a Soroban vault contract and sets the rules: a per-transaction cap (10 XLM), a daily cap (25 XLM), and a merchant allowlist. The agent can only call `spend()` inside those rules — anything over the cap or to a stranger is rejected by the contract itself, not by a server that can be bypassed. The owner can pause, rotate/revoke the agent, change caps, or withdraw at any time. Every spend and every rejection lands in an audit log with explorer links.

On top of the vault sits a real agent loop: give it a natural-language task and a budget, it requests a 402 quote, decides, pays through the vault and reports with a reasoning trace (rule-based planner offline, LLM-pluggable). Our headline demo is a prompt injection: poisoned merchant data fools the agent into attempting a 50 XLM payment to a stranger — the contract rejects it on-chain. Per-merchant daily sub-caps, human approval for large payments, and a token-generic vault (proven with a second stablecoin-denominated vault) complete the picture. A read-only live page reads the vault from Soroban RPC in the browser.

Everything runs on Stellar testnet today, with real transactions judges can verify.

## Links

- GitHub (public): https://github.com/coby245/agentpay-guard
- Soroban contract (testnet): CCGON6IVZNSNJOZXM23LH4LIJP5YWMLKA5W47ZD4CKZJVGOHUHE46D2V
  https://stellar.expert/explorer/testnet/contract/CCGON6IVZNSNJOZXM23LH4LIJP5YWMLKA5W47ZD4CKZJVGOHUHE46D2V
- Demo video (1m53s): [upload agentpay-guard-demo.mp4 or paste hosted link at submission time]

## Evidence transactions (testnet)

- Agent task purchase 1.5 XLM via vault: 3ce4f8a3167b80d76be83801205312ab7b1d8e264ee4ac255b2d6480c5b5bbc6
- Stablecoin (APGUSD) vault spend 2: c85e0d5c294e5adb4ada3e63e5ee9ccca820b1a40925ebe770bfccc27698533f
- Oversized/stranger/sub-cap spends rejected by the contract at simulation (PerTxCapExceeded / MerchantNotAllowed / MerchantCapExceeded) — shown live in the demo, covered by 11 contract unit tests.

## Tech stack

Soroban smart contract (Rust, soroban-sdk 30), Stellar JS SDK + Horizon, Node.js dashboard/API, native XLM via Stellar Asset Contract (any SEP-41 token supported by design).

## How to run

```bash
git clone https://github.com/coby245/agentpay-guard
cd agentpay-guard && npm install && npm start   # http://localhost:4020
npm test && npm run test:contract
```

The dashboard connects to the already-deployed testnet contract. To deploy your own vault: build the contract and run `npm run deploy:contract` (see README).

## What's next

Circle USDC vault (faucet-gated today, script ready), session keys with expiry, multi-agent budgets, and an SDK so any agent framework can request a guarded payment in one call.

## Honest limitations

Testnet only; contract not audited; daily window is UTC-day based; dashboard is local-only without auth (by design for the demo).
