---
name: agentpay-guard
description: Enforce on-chain Soroban Protocol 30 Smart-Account purchase mandates (canonical v2 SKU + URL query commitment, 0-XLM agent signer, per-invoice kill-switch, and RFC 9457 Problem Details) before an AI agent pays any HTTP 402 endpoint over x402 v2 or Stellar MPP (WWW-Authenticate Payment).
---

# AgentPay Guard · Stellar Smart-Account Mandate Skill

Use this skill whenever an autonomous AI agent or application needs to purchase paid HTTP `402 Payment Required` APIs, data feeds, or metered MCP tools on **Stellar / Soroban (Protocol 30)** without holding funds on the agent's signing key.

## Core Security Invariants

1. **Zero-Balance Agent Key (`0 XLM / 0 USDC`):** All spending capital stays inside a Soroban Protocol 30 Smart-Account Vault (`CustomAccountInterface::__check_auth`). The agent holds only a revocable Ed25519 signing seed (`set_agent_signer`) with zero token balance.
2. **Canonical v2 Purchase Commitment (`MandateMismatch #16`):** Spending caps alone do not stop prompt-injected parameter tampering at the same price. Always bind `version=2` (`network`, `asset`, `merchant`, `method`, `origin`, `path`, sorted canonical `query`, `sku`, `bodyHash`, `amountBoundStroops`, `expiryLedger`) on-chain via `register_mandate`.
3. **Dual-Protocol HTTP 402 Coverage (`x402 v2` + `MPP`):**
   - **`x402 v2`:** Parses `PAYMENT-REQUIRED` headers and settles sponsored SEP-41 / SAC transfers via `PAYMENT-SIGNATURE`.
   - **`MPP` (`draft-httpauth-payment` / `@stellar/mpp` `draft-stellar-charge-00`):** Parses `WWW-Authenticate: Payment ...` (`method="stellar"`, `intent="charge"`), signs sponsored `ALL_ZEROS` Smart-Account credentials (`did:pkh:stellar:<network>:<C_VAULT>`), sends `Authorization: Payment ...`, and verifies `Payment-Receipt`.
4. **Lifecycle Guardrails:** Use `cancel_invoice` (`InvoiceCancelled #26`) to revoke a single stalled or suspicious unpaid invoice while preserving the parent mandate. Merchant `refund_invoice` (`InvoiceAlreadyRefunded #23` on replay) returns tokens to the Vault without restoring consumed gross spend caps.

## 1-Line MCP Server Integration (Claude Code, Cursor, Codex, Antigravity)

Configure the 5-tool stdio JSON-RPC 2.0 MCP server (`catalog_list`, `mandate_status`, `check_purchase`, `guarded_fetch`, `verify_receipt`):

```json
{
  "mcpServers": {
    "agentpay-guard": {
      "command": "npx",
      "args": ["agentpay-guard", "mcp"]
    }
  }
}
```

Always follow the 5-step MCP sequence:
1. `catalog_list` — inspect allowlisted endpoints, SKUs, and expected SAC token addresses.
2. `mandate_status` — verify remaining mandate allowance and active `purpose_hash` on Soroban RPC.
3. `check_purchase` — verify candidate `(url, query, sku, quotedAmount)` against the mandate before contacting the merchant.
4. `guarded_fetch` — execute the Dual-Protocol (`x402 v2` / `MPP`) HTTP `402 → 200` checkout; on rejection, inspect the RFC 9457 `application/problem+json` diagnostic (`signedStroops: "0"`).
5. `verify_receipt` — if an upstream `503` or stream timeout occurs after settlement, reconcile the salvaged `txHash` / `invoiceId` receipt before any retry so the agent never double-pays.

## SDK Quick-Start (`sdk/guarded-fetch.mjs`)

```js
import { guardedFetch, toProblemDetails } from './sdk/guarded-fetch.mjs';
import { computePurchaseCommitment } from './sdk/purchase-commitment.mjs';

const commitment = {
  version: 2,
  network: 'stellar:testnet',
  asset: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
  merchant: 'GDGRPC4HVVMT2NHASQPAKC6PL74QELRVNPNHPFUPGZM26JS4SNMFPC3G',
  method: 'GET',
  origin: 'https://merchant.example',
  path: '/api/signal',
  query: '',
  sku: 'premium-market-signal',
  bodyHash: '',
  amountBoundStroops: '30000000',
  expiryLedger: '7275845',
};

const result = await guardedFetch('https://merchant.example/api/signal', {
  maxAmount: '3',
  purpose: commitment.sku,
  commitment,
  pay: async ({ protocol, mppChallenge, quote, verifyFinalQuote }) => {
    verifyFinalQuote(quote);
    // Delegate to payHttp402FromVault (x402) or payMppFromVault (MPP) based on protocol
    return settleFromSmartAccountVault({ protocol, mppChallenge, quote }, computePurchaseCommitment(commitment));
  },
});

if (result.decision === 'reject') {
  console.error(toProblemDetails(result)); // RFC 9457 application/problem+json
}
```

## Verification CLI Commands

- `npx agentpay-guard judge --json` — Run all 31 live Stellar Testnet + Chaos checks.
- `npx agentpay-guard check "?" "premium-market-signal-pro"` — Test pre-invoice SKU tamper detection (`EXIT 1`).
- `npx agentpay-guard problem prompt-injected-query` — Inspect RFC 9457 output for `?tier=pro` (`MandateMismatch #16`).
- `npx agentpay-guard mainnet:check` — Verify Stellar Public Mainnet Protocol 30 & Official XLM/Circle USDC SAC footprints.
