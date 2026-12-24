---
name: agentpay-guard
description: Enforce on-chain Soroban Protocol 30 Smart-Account purchase mandates (canonical v2 SKU + URL query commitment, 0-XLM agent signer, per-invoice kill-switch, and RFC 9457 Problem Details) before an AI agent pays any HTTP 402 endpoint over x402 v2 or Stellar MPP (WWW-Authenticate Payment).
---

# AgentPay Guard · Stellar Smart-Account Mandate Skill

Use this skill whenever an autonomous AI agent or application needs to purchase paid HTTP `402 Payment Required` APIs, data feeds, or metered MCP tools on **Stellar / Soroban (Protocol 30)** without holding funds on the agent's signing key.

## Core Security Invariants

1. **Zero-Balance Agent Key (`0 XLM / 0 USDC`) & Optional Post-Quantum Cold Owner (`CAP-0071-02` + `CAP-0087 ML-DSA-65`):** All spending capital stays inside a Soroban Protocol 30 Smart-Account Vault (`CustomAccountInterface::__check_auth`). The agent holds only a revocable Ed25519 signing seed (`set_agent_signer`) with zero token balance, while the Vault `owner: Address` can be either a classic `G...` wallet (Varial v7.0) or a `PqOwnerAccount` (`contracts/pq-owner-account`, NIST FIPS 204 `ML-DSA-65` verified via `env.crypto().ml_dsa_65_verify` on **Node.js >= 24.8.0** / OpenSSL 3.5+, recorded Testnet proof: `docs/evidence-v66-pq.json`, verifiable via `node ./bin/agentpay-guard.mjs pq:verify`).
2. **Canonical v2 Purchase Commitment (`MandateMismatch #16`):** Spending caps alone do not stop prompt-injected parameter tampering at the same price. Always hash `version=2` (`network`, `asset`, `merchant`, `method`, `origin`, `path`, sorted canonical `query`, `sku`, `bodyHash`, `amountBoundStroops`, `expiryLedger`) into `purpose_hash` on-chain via `register_mandate`. Note the dual enforcement split: the contract verifies `purpose_hash` equality and enforces on-chain cumulative `max_amount`, `per_tx_cap`, `daily_cap`, and merchant sub-caps, while the client SDK (`guardedFetch` / `assertFinalQuote`) enforces the per-order `amountBoundStroops` price ceiling before signing.
3. **Dual-Protocol HTTP 402 Coverage (`x402 v2` + `MPP`):**
   - **`x402 v2`:** Parses `PAYMENT-REQUIRED` headers (`amount` in atomic stroops) and settles sponsored SEP-41 / SAC transfers via `PAYMENT-SIGNATURE` (recorded Circle USDC Testnet proof: `docs/evidence-v64-flagship.json`).
   - **`MPP` (`draft-httpauth-payment` / `@stellar/mpp` `draft-stellar-charge-00`):** Parses `WWW-Authenticate: Payment ...` (`method="stellar"`, `intent="charge"`), signs sponsored `ALL_ZEROS` Smart-Account credentials (`did:pkh:stellar:<network>:<C_VAULT>`), sends `Authorization: Payment ...`, and validates RFC 3339 `Payment-Receipt` headers (recorded Testnet proof: `docs/evidence-v66-mpp.json`).
4. **Lifecycle & Uncertain-Payment Guardrails:**
   - Use `cancel_invoice` (`InvoiceCancelled #26`) to revoke a single unpaid invoice while preserving the parent mandate, and `refund_invoice` (`InvoiceAlreadyRefunded #23` on replay) to return tokens to the Vault without restoring consumed gross spend caps.
   - If a payment callback times out (`paymentUncertain: true`), `toProblemDetails(result)` emits HTTP `504` (`code: "PaymentOutcomeUncertain"`, `signedStroops: "unknown_reconcile_before_retry"`). **Never auto-retry payment without reconciling the ledger or receipt first.**

## 1-Line MCP Server Integration (Claude Code, Cursor, Codex, Antigravity)

From a local checkout of `agentpay-guard` (run `npm run setup:all` once), configure the 5-tool stdio JSON-RPC 2.0 MCP server (`catalog_list`, `mandate_status`, `check_purchase`, `guarded_fetch`, `verify_receipt`):

```json
{
  "mcpServers": {
    "agentpay-guard": {
      "command": "node",
      "args": ["/absolute/path/to/agentpay-guard/bin/agentpay-guard.mjs", "mcp"]
    }
  }
}
```

*(Note: After running `npm link` inside the checkout, `agentpay-guard mcp` can also be invoked directly as a binary.)*

Always follow the 5-step MCP sequence:
1. `catalog_list` — inspect allowlisted endpoints, SKUs, and expected SAC token addresses.
2. `mandate_status` — verify remaining mandate allowance and active `purpose_hash` on Soroban RPC.
3. `check_purchase` — verify candidate `(url, query, sku, quotedAmount)` against the mandate before contacting the merchant.
4. `guarded_fetch` — execute the Dual-Protocol (`x402 v2` / `MPP`) HTTP `402 → 200` checkout; on rejection, inspect `result.problemDetails` (RFC 9457 `application/problem+json`).
5. `verify_receipt` — if an upstream `503` or stream timeout occurs after settlement, pass `{ contractId, invoiceId }` (for on-chain Soroban invoice check) or `{ txHash, localReceiptUrl }` before any retry so the agent never double-pays.

## Self-Contained SDK Quick-Start (`sdk/guarded-fetch.mjs`)

`guardedFetch` refuses a URL that differs from the approved order, handles quote parsing (`PAYMENT-REQUIRED` for `x402 v2`, `WWW-Authenticate: Payment` for `MPP`, or JSON `402`), enforces `maxAmount` and `commitment` bounds before invoking `pay`, and retries the resource request once with `{ headers }` returned by `pay`:

```js
import { guardedFetch, toProblemDetails } from './sdk/guarded-fetch.mjs';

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
  amountBoundStroops: '30000000', // 3.0 XLM ceiling (7 decimals = 10^7 stroops)
  expiryLedger: '7275845',
};

const result = await guardedFetch('https://merchant.example/api/signal', {
  maxAmount: '3',
  purpose: commitment.sku,
  commitment,
  pay: async ({ protocol, mppChallenge, quote, verifyFinalQuote }) => {
    // Normalizes x402 atomic stroops, MPP challenge.request, or JSON decimal quotes
    verifyFinalQuote(quote);

    if (protocol === 'mpp') {
      // Production: use `createVaultMppCredential` from `./x402/vault-mpp.mjs`
      // (or call `payMppFromVault` directly for standalone one-shot MPP checkout)
      const { authorizationHeader } = await createMppAuthorization(mppChallenge);
      return {
        receipt: { protocol: 'mpp', challengeId: mppChallenge.id },
        headers: { Authorization: authorizationHeader },
      };
    }

    // Production x402 v2: build `PAYMENT-SIGNATURE` via `createVaultX402Client` in `./x402/vault-x402.mjs`
    // (or call `payHttp402FromVault` directly for standalone one-shot x402 checkout)
    const { paymentSignatureHeader, invoiceId } = await createX402Signature(quote);
    return {
      receipt: { protocol: 'x402', invoiceId },
      headers: { 'PAYMENT-SIGNATURE': paymentSignatureHeader },
    };
  },
});

if (result.decision === 'reject') {
  const problem = toProblemDetails(result); // RFC 9457 application/problem+json
  console.error(problem);
  if (problem.paymentUncertain) {
    // Reconcile receipt / Soroban invoice state before retrying!
  }
}
```

## Verification CLI Commands (from repository root)

- `node ./bin/agentpay-guard.mjs judge --json` — Run all 31 Cockpit checks (19 live Stellar Testnet + 12 Chaos), 17 v6.4 on-chain evidence checks, CAP-0087 Post-Quantum Owner verification, and 18 live Stellar Public Mainnet checks (requires Node.js >= 24.8.0).
- `node ./bin/agentpay-guard.mjs pq:verify` — Verify the 4 recorded FIPS 204 ML-DSA-65 vectors, 14 live Testnet transactions, and 5 live RPC Red-Team rejection drills.
- `node ./bin/agentpay-guard.mjs check "?" "premium-market-signal-pro"` — Test pre-invoice SKU tamper detection (`EXIT 1`).
- `node ./bin/agentpay-guard.mjs problem prompt-injected-query` — Inspect RFC 9457 output for `?tier=pro` (`MandateMismatch #16`).
- `node ./bin/agentpay-guard.mjs pilot --self-test --offline` — Emit a verifiable `agentpay-guard/pilot-session@1` JSON report.
- `node ./bin/agentpay-guard.mjs mainnet:check` — Verify all 18 checks on Stellar Public Mainnet Vault `CC3PEUCLIYAWQ7P7PPNLCW6ON6HMMWVSNNONALNNGPS76EHH6KYLEBD2` (14 live Mainnet XDR envelopes, 6 persistent ledger entries & TTLs, `0` stroop final Vault balance, and official XLM/Circle USDC SAC footprints).
