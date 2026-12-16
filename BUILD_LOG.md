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
