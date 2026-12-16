# AgentPay Guard × x402 — policy-gated USDC pay-per-call on Stellar testnet

> ⚠️ **Advisory gate:** the policy/mandate check runs client-side before
> signing. It is not chain-enforced settlement — a compromised host that
> bypasses this client can still spend the agent wallet's own small USDC
> balance. Chain-enforced spends are the mandate-invoice path in the
> parent project. See Honest limitations.

A working [x402](https://www.x402.org/) flow using the official
[`@x402/stellar`](https://www.npmjs.com/package/@x402/stellar) packages
(`exact` scheme, x402 v2), settled in **real Circle testnet USDC** through
Coinbase's hosted testnet facilitator (`https://www.x402.org/facilitator`,
fees sponsored, no API key) — with every payment **gated by the AgentPay
Guard vault policy + buyer mandate read on-chain before the agent signs**.

**x402 is the transport; the AgentPay Guard vault is the policy.**
x402 standardises how an agent pays an HTTP 402 invoice. It does not decide
*how much* the agent may spend, *to whom*, or *how often*. Before signing,
`agent.mjs` reads the USDC vault
(`CAF7RTARTHVYZLGNF2OQESPPDLVUZLEODFSZ6KBW24K5EML6TF7XPDC4`, see
`../deployment-usdc.json`) via Soroban RPC simulation — `get_state`,
`is_allowed`, `get_merchant_cap`, `get_merchant_spent_today`,
`get_mandate`, payer token `balance` — and refuses to sign if the payment
breaks the per-tx cap, daily cap (all merchants), per-merchant sub-cap,
allowlist, pause flag, asset/network, payer balance, or the buyer mandate
(merchant, canonical purchase commitment hash, cumulative budget, expiry,
per-purchase bound). Allowed payments take a reservation under a mutex
before signing (confirmed/released after settlement), so parallel
payments cannot race past a cap; a corrupt audit log fails closed.
Reservations expire after 10 minutes (`X402_RESERVATION_TTL_MS`): if the
process dies between reserve and confirm/release, startup reconciliation
releases the expired reservation (explicit audit event) so caps are not
wedged, and a lockfile next to the audit log serializes gate sections
across processes. Decisions are appended to `policy-audit.jsonl`
(gitignored).

## Run it (one command)

```bash
cd x402
npm install
npm run demo
npm test   # policy-gate unit tests, no network
```

`demo.mjs` runs three proofs:

1. **Over-cap merchant ($6.00 > vault per-tx cap 5 USDC)** → policy gate
   blocks *before signing*: no payment payload, no transaction.
2. **Normal merchant ($0.01)** → unpaid request gets **HTTP 402**; gate
   approves against on-chain vault state; agent signs the Soroban auth
   entry, facilitator settles real USDC, merchant returns **HTTP 200**.
3. **Replay** of the exact same payment header → rejected
   (`invalid_exact_stellar_payload_simulation_failed`), auth entry already
   consumed on-chain.

Or run the pieces separately: `npm run merchant` (port 4030) and
`npm run agent` in another terminal.

Payer is the **agent wallet** (`AGENT_SECRET` in `../.env`). The owner key
is never read by the x402 client and no longer lives in `../.env` at all —
it is only in `../.env.owner` (mode 600), used by owner/deploy scripts and
the one-time `fund-agent.mjs` setup (agent USDC trustline + 1 testnet USDC
from the owner wallet).

## Evidence (2026-12-16, Stellar testnet)

| Step | Result |
|---|---|
| Over-cap $6.00 request | **Blocked before signing** — `amount 60000000 exceeds per-tx cap 50000000; merchant sub-cap exceeded`, no tx |
| Unpaid $0.01 request | HTTP 402, `amount: "100000"` (0.01 USDC), asset `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` (Circle USDC SAC) |
| Policy gate | Allowed — vault per-tx cap 50,000,000 stroops, remaining today 80,000,000, merchant allowlisted |
| Paid request | HTTP 200, settlement `success: true`, payer = agent `GADTBPEMB7QF5VGTMFLLS46RSIDTIA3ROKMBXOLV2ZUAQULZBZHVQXUQ` |
| Settlement tx (v5 mandate gate) | [`74a76c3b853253d9fabcb048afaaae596828daf7b5ab01f656cd803045e51683`](https://stellar.expert/explorer/testnet/tx/74a76c3b853253d9fabcb048afaaae596828daf7b5ab01f656cd803045e51683) |
| Settlement tx (earlier gate) | [`acf0baa76172637a9d6ad58ce2369a5b6aa32a9cbc5b58d532196551f4f775ad`](https://stellar.expert/explorer/testnet/tx/acf0baa76172637a9d6ad58ce2369a5b6aa32a9cbc5b58d532196551f4f775ad) |
| Replay same header | HTTP 402 `invalid_exact_stellar_payload_simulation_failed` |
| Agent funding (one-time) | trustline [`fd8e3fc8…`](https://stellar.expert/explorer/testnet/tx/fd8e3fc8b89636f6c0a8c29a7a375aa29ce683e973a63c889e6094154b5b2bfd), owner→agent 1 USDC [`659d2c51…`](https://stellar.expert/explorer/testnet/tx/659d2c51c8bdc1b5cea91c34bda5df2853995f764901d5037ad8c33e55ad931e) |
| Earlier transport-only proof | owner-wallet payer, tx [`fa5566bb…`](https://stellar.expert/explorer/testnet/tx/fa5566bb72b6bc68670ae29ef8fe88880013eb0dcc66759eb4f579c1b1a85f93), ledger 6274262 |

PayTo: `GCQ4WP3EC5KDXNWZRRBXV4PYBR6TPOSMLRIREZXWFTYTKKSCQCESAW6Q`
(USDC trustline set, on the vault allowlist with a 5 USDC/day sub-cap).

## Files

- `policy-gate.mjs` — reads vault policy on-chain (simulation only),
  evaluates the payment requirement, audit-logs the decision, throws
  `PolicyBlockedError` instead of signing.
- `agent.mjs` — agent client; gates, then signs via `ExactStellarScheme`;
  fee cloned to 1 stroop per the Stellar x402 quickstart (facilitator
  rebuilds/sponsors settlement).
- `merchant.mjs` — Express merchant, `@x402/express` payment middleware +
  `ExactStellarScheme` server, Coinbase facilitator client.
- `demo.mjs` — over-cap block + happy path + replay rejection, one command.
- `policy-gate.test.mjs` — unit tests: policy evaluation, audit accounting, reservation expiry/reconciliation, lockfile.
- `fund-agent.mjs` — one-time owner setup (trustline + 1 USDC to agent).

Config via env: `X402_PAY_TO`, `X402_FACILITATOR_URL`, `X402_PORT`,
`X402_MERCHANT_URL`, `X402_VAULT_CONTRACT_ID`, `STELLAR_RPC_URL`.

## Honest limitations

- **The vault is the policy source, not the settlement payer.** x402
  `exact` on Stellar settles a SEP-41 `transfer(from,to,amount)` authorised
  by the payer account; the vault is a contract without a custom-account
  `__check_auth`, so it cannot be the payer in the standard
  scheme/facilitator flow. The gate enforces vault policy at signing time
  in the agent client, and settlement pays from the agent wallet — it does
  **not** decrement the vault's on-chain `spent_today` (the gate compensates
  by counting today's approved x402 payments from its audit log). A
  compromised agent host that bypasses this client could still spend the
  agent wallet's own USDC balance; keep that balance small. Vault-funded spends with full on-chain enforcement are the
  mandate-bound `spend_invoice` path in the parent project (the v4 vault
  is invoice-only: direct `spend()` is rejected on-chain).
- **Testnet only.** Coinbase's facilitator supports Stellar on testnet
  only; mainnet would use the OpenZeppelin Built-on-Stellar facilitator
  (`https://channels.openzeppelin.com/x402`, API key required) or a
  self-hosted facilitator.
- Price is fixed per merchant instance; no dynamic pricing or `upto` scheme.
- `@stellar/stellar-sdk` must be ≥17 here: older SDKs cannot parse the
  Soroban auth entries `@x402/stellar` 2.34 produces.
- Facilitator verify can be slow; the middleware default timeout is 90s.
  The 1-stroop fee clone in `agent.mjs` is load-bearing.
