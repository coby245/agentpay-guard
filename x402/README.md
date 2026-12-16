# AgentPay Guard × x402 — real USDC pay-per-call on Stellar testnet

A working [x402](https://www.x402.org/) flow using the official
[`@x402/stellar`](https://www.npmjs.com/package/@x402/stellar) packages
(`exact` scheme, x402 v2), settled in **real Circle testnet USDC** through
Coinbase's hosted testnet facilitator (`https://www.x402.org/facilitator`,
fees sponsored, no API key).

**x402 is the transport; the AgentPay Guard vault is the policy.**
x402 standardises how an agent pays an HTTP 402 invoice. It does not decide
*how much* the agent may spend, *to whom*, or *how often* — that is what the
Soroban allowance vault in the parent project enforces on-chain
(per-transaction / daily / per-merchant caps, allowlist, intent-bound
invoices). This folder proves the transport half with the real protocol;
the vault half is proven in the parent README.

## Run it (one command)

```bash
cd x402
npm install
npm run demo
```

`demo.mjs` boots the merchant on a random local port, then:

1. Unpaid request → **HTTP 402** with x402 payment requirements
   (`exact`, `stellar:testnet`, 0.01 USDC, payTo = merchant wallet).
2. Agent signs a Soroban auth entry for the USDC `transfer`, retries with the
   `PAYMENT-SIGNATURE` header; the facilitator verifies and settles on-chain;
   merchant returns **HTTP 200** with the premium signal.
3. The exact same payment header is **replayed** → rejected
   (`invalid_exact_stellar_payload_simulation_failed`), because the auth
   entry is already consumed on-chain.

Or run the pieces separately: `npm run merchant` (port 4030) and
`npm run agent` in another terminal.

## Evidence (2026-12-16, Stellar testnet)

| Step | Result |
|---|---|
| Unpaid request | HTTP 402, `amount: "100000"` (0.01 USDC), asset `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` (Circle USDC SAC) |
| Paid request | HTTP 200, settlement `success: true` |
| Settlement tx | [`fa5566bb72b6bc68670ae29ef8fe88880013eb0dcc66759eb4f579c1b1a85f93`](https://stellar.expert/explorer/testnet/tx/fa5566bb72b6bc68670ae29ef8fe88880013eb0dcc66759eb4f579c1b1a85f93) — ledger 6274262, facilitator-sponsored source account |
| Balances | payer 10.00 → 9.99 USDC, merchant 2.00 → 2.01 USDC |
| Replay same header | HTTP 402 `invalid_exact_stellar_payload_simulation_failed` |

Payer: owner testnet wallet `GCZ7NHW6SOEI3QKUWGB72IIMUOPRT7535OALMABD6PEOMMT2QEI2T6RT`
(key read from `../.env`, never printed). PayTo:
`GCQ4WP3EC5KDXNWZRRBXV4PYBR6TPOSMLRIREZXWFTYTKKSCQCESAW6Q` (USDC trustline set).

## Files

- `merchant.mjs` — Express merchant, `@x402/express` payment middleware +
  `ExactStellarScheme` server, Coinbase facilitator client.
- `agent.mjs` — agent client, `createEd25519Signer` + `ExactStellarScheme`
  client; fee cloned to 1 stroop per the Stellar x402 quickstart
  (facilitator rebuilds/sponsors settlement).
- `demo.mjs` — happy path + replay-rejection proof in one command.

Config via env: `X402_PAY_TO`, `X402_FACILITATOR_URL`, `X402_PORT`,
`X402_MERCHANT_URL`, `STELLAR_RPC_URL`.

## Honest limitations

- **Testnet only.** Coinbase's facilitator supports Stellar on testnet only;
  mainnet would use the OpenZeppelin Built-on-Stellar facilitator
  (`https://channels.openzeppelin.com/x402`, API key required) or a
  self-hosted facilitator. Swapping is one env var (`X402_FACILITATOR_URL`)
  plus auth headers the OZ facilitator requires.
- **Payer is the owner wallet, not yet the vault.** In this transport proof
  the agent signs from a funded wallet. Routing the x402 payment *through*
  the allowance vault (vault as payer, caps enforced before the auth entry
  is signed) is the integration step that merges both halves; the vault
  already spends USDC on testnet (see `../deployment-usdc.json`).
- Price is fixed at $0.01; no dynamic pricing or `upto` scheme.
- `@stellar/stellar-sdk` must be ≥17 here: older SDKs cannot parse the
  Soroban auth entries `@x402/stellar` 2.34 produces
  (`unknown SorobanCredentialsType member for value 2`).
- Facilitator verify can be slow; the middleware default timeout is 90s.
  A first run with the wrong fee (not cloned to 1 stroop) timed out at
  verify — the clone in `agent.mjs` is load-bearing.
