# [Archived v3 Script] Demo video script — Stellar Hacks: Full Orbit (≤3 min, English)

> **Archive note:** Historical v3 dashboard script preserved for build provenance. For the current **v6.6** demo video guide (note: demo video is **optional** under official Full Orbit rules in [`docs/rules-check.md`](rules-check.md)), see [`docs/demo-v6.md`](demo-v6.md).

Format: screen recording of the dashboard (http://localhost:4020) + voiceover.
Target 2:40. Show the Soroban contract card, real testnet transactions and the
explorer. The contract is the centerpiece: limits enforced **on-chain**.

## 0:00–0:25 — Problem
**On screen:** Dashboard header.
**VO:** "AI agents can write code, browse and reason — but the moment an agent needs to
*pay* for something, we have a problem. Hand it a wallet and one bad loop — or one
prompt injection — can drain it. Don't, and it can't buy API calls, data or compute.
AgentPay Guard gives an agent an allowance, enforced by a Soroban smart contract."

## 0:25–0:55 — On-chain allowance (Soroban)
**On screen:** Soroban card — contract ID (click → explorer), vault balance,
remaining today, caps 10 / 25 XLM.
**VO:** "The owner funds this Soroban vault and sets hard limits on-chain: at most
10 XLM per transaction, 25 XLM per day, and only allowlisted merchants can be paid.
The agent never holds the vault keys — it can only call the contract's spend
function, and the chain itself rejects anything outside the allowance. The owner can
pause or revoke the agent at any time."

## 0:55–1:25 — Agent spends via contract
**On screen:** Click "Agent spends 2 XLM via contract" → result with tx hash,
remaining today drops. Click tx in audit log → explorer. Show contract event.
**VO:** "Here the agent pays the merchant 2 XLM through the contract. The transaction
succeeds, the remaining daily allowance drops on-chain, and the contract emits an
audit event. This is the real testnet transaction."

## 1:25–1:55 — Contract rejects abuse
**On screen:** Click "Try 50 XLM — contract rejects" → 403 PerTxCapExceeded.
Click "Try stranger — contract rejects" → 403 MerchantNotAllowed. Red audit pills.
**VO:** "Now the abuse cases. Fifty XLM in one spend? The contract rejects it —
per-transaction cap exceeded. Paying a wallet that isn't allowlisted? Rejected by the
contract. Even a compromised agent host cannot bypass this: the rules live on-chain,
not in our server."

## 1:55–2:30 — Pay-per-call API + human approval
**On screen:** Click "Buy data for 1.5 XLM" → 402 invoice, memo nonce, data released.
Then "Try paying 8 XLM" → NEEDS_APPROVAL → Approve & pay.
**VO:** "On top of the contract, the agent buys pay-per-call API data: the merchant
answers 402 with an invoice, the agent pays with a memo nonce, the merchant verifies
on Horizon and releases the data — replaying the tx hash is rejected. Larger payments
above 3 XLM queue for one-click human approval."

## 2:30–2:50 — Close
**On screen:** Audit log, then README architecture + contract ID.
**VO:** "AgentPay Guard: a Soroban Protocol 30 Smart-Account Vault, on-chain buyer
mandates, and Dual-Protocol x402 + MPP agent payments — verified live on both Stellar
Testnet and Stellar Public Mainnet, with Circle USDC, 0-XLM agent signers, and CAP-0087
Post-Quantum cold treasury governance. Code, contract IDs and run instructions are in
the repo. Thanks for watching."

## Recording checklist
- Contract must show a healthy vault balance and remaining allowance
  (top up with `deposit` or redeploy if a rehearsal drained the daily cap —
  daily allowance resets at UTC midnight).
- Zoom browser to 110–125% so numbers and the contract ID are readable.
- Pre-open the contract + a spend tx on Stellar Expert in a second tab.
- Do one full rehearsal: off-chain demo spends 9.5/25 XLM, contract demo spends
  2/25 XLM of the on-chain daily allowance per take.
- Keep it under 3:00 — demo video is optional under official rules, shipped for judge clarity.
