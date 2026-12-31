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
1. `catalog_list` — read the product templates and the steps for approving one. Take the real origin, merchant and asset from the buyer's trusted order.
2. `mandate_status` — verify remaining mandate allowance and active `purpose_hash` on Soroban RPC.
3. `check_purchase` — pass `{ url, maxAmount, mandateId, commitment, contractId, quotedAmount }` before contacting the merchant. The query and SKU belong inside `commitment`.
4. `guarded_fetch` — execute the Dual-Protocol (`x402 v2` / `MPP`) HTTP `402 → 200` checkout; on rejection, inspect `result.problemDetails` (RFC 9457 `application/problem+json`).
5. `verify_receipt` — after an unclear result, pass `{ contractId, invoiceId }` or `{ txHash, localReceiptUrl }`. If there is no receipt and both chain flags are false, [check the invoice](../../docs/stellar-cli.md#check-an-invoice).

## Pay one Testnet invoice with the SDK

Use the buyer's trusted `order.json` and an unpaid invoice from the shop.
For the [forecast shop](../../docs/stellar-cli.md#sell-your-own-api), stop after `check`, before `pay`.
Keep the shop running. In the buyer window, register the invoice once.

```sh
node cli/stellar-agentpay.mjs invoice --order examples/order.json --source shop --url http://127.0.0.1:4023/api/forecast --sku forecast-v1 --amount 0.37 --json
```

Stop unless `ok` is true. Save the code below as `examples/buy.mjs`.
Replace `INVOICE_ID` with the 64-hex `invoiceId` and run
`node examples/buy.mjs examples/order.json INVOICE_ID` from the repository root.
For another MPP shop, use its order file and the ID from [invoice registration](../../docs/stellar-cli.md#register-an-invoice-by-hand).

```js
import { currentLedger } from '../cli/lib/ledger.mjs';
import { readOrder } from '../cli/lib/order.mjs';
import { formatUnits } from '../cli/lib/quote.mjs';
import { createStellar } from '../cli/lib/stellar.mjs';
import { guardedFetch } from '../sdk/guarded-fetch.mjs';
import { createVaultMppCredential } from '../x402/vault-mpp.mjs';

const [file, invoiceId] = process.argv.slice(2);
export const order = readOrder(file); // Checks the Testnet descriptor and its hash.
if (order.protocol !== 'mpp' || !/^[a-f0-9]{64}$/.test(invoiceId)) {
  throw new Error('Use an MPP order and a 64-hex invoice ID.');
}
const { vault, descriptor: d } = order;
export const url = d.origin + d.path + (d.query ? '?' + d.query : '');
export const maxAmount = formatUnits(d.amountBoundStroops);
const stellar = createStellar();

export async function authorize({ atomic, mppChallenge: challenge, verifyFinalQuote, signal }) {
  const invoice = await stellar.invoke({
    contractId: vault, source: d.merchant, fn: 'get_invoice', args: { invoice_id: invoiceId }, readOnly: true,
  });
  if (invoice?.used !== false || invoice.cancelled !== false || invoice.merchant !== d.merchant
      || invoice.mandate_id !== order.mandateId || invoice.purpose_hash !== order.purposeHash
      || BigInt(invoice.amount) !== atomic || atomic > BigInt(order.maxTotalStroops)
      || !(invoice.expiry_ledger > await currentLedger())) {
    throw new Error('The invoice is unavailable or does not match this order.');
  }
  const request = challenge?.request;
  if (request?.methodDetails?.network !== d.network || request.currency !== d.asset
      || request.recipient !== d.merchant) throw new Error('Unexpected MPP offer.');
  signal?.throwIfAborted();
  verifyFinalQuote(challenge);
  const { authorizationHeader } = await createVaultMppCredential({
    challenge, invoiceId, vaultContractId: vault, agentSecret: await stellar.secret('agent'),
  });
  signal?.throwIfAborted();
  return {
    headers: { Authorization: authorizationHeader },
    receipt: { protocol: 'mpp', challengeId: challenge.id, invoiceId },
  };
}

export function showResult(result) {
  console.log({ invoiceId, ...result });
  const receipt = result.mppReceipt;
  if (result.decision !== 'allow' || receipt?.method !== 'stellar' || receipt.status !== 'success'
      || !/^[a-f0-9]{64}$/i.test(receipt.reference)) {
    console.error('Check the invoice before trying again.');
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  const result = await guardedFetch(url, {
    maxAmount, commitment: d, purpose: d.sku, pay: authorize, timeoutMs: 90000,
  });
  showResult(result);
}
```

The callback returns the invoice ID for lookup. The shop submits the payment on the signed GET.
Look for HTTP 200 and `mppReceipt.reference` in the result. If the reply is missing or unclear,
[check the invoice](../../docs/stellar-cli.md#check-an-invoice) before any retry.
For x402, use [CLI payment](../../docs/stellar-cli.md#agent-payment) with `--invoice INVOICE_ID`.

## Verification CLI Commands (from repository root)

- `node ./bin/agentpay-guard.mjs judge --json` — Run all 31 Cockpit checks (19 live Stellar Testnet + 12 Chaos), 17 v6.4 on-chain evidence checks, CAP-0087 Post-Quantum Owner verification, and 18 live Stellar Public Mainnet checks (requires Node.js >= 24.8.0).
- `node ./bin/agentpay-guard.mjs pq:verify` — Verify the 4 recorded FIPS 204 ML-DSA-65 vectors, 14 live Testnet transactions, and 5 live RPC Red-Team rejection drills.
- `node ./bin/agentpay-guard.mjs check "?" "premium-market-signal-pro"` — Test pre-invoice SKU tamper detection (`EXIT 1`).
- `node ./bin/agentpay-guard.mjs problem prompt-injected-query` — Inspect RFC 9457 output for `?tier=pro` (`MandateMismatch #16`).
- `node ./bin/agentpay-guard.mjs pilot --self-test --offline` — Emit a verifiable `agentpay-guard/pilot-session@1` JSON report.
- `node ./bin/agentpay-guard.mjs mainnet:check` — Verify all 18 checks on Stellar Public Mainnet Vault `CC3PEUCLIYAWQ7P7PPNLCW6ON6HMMWVSNNONALNNGPS76EHH6KYLEBD2` (14 live Mainnet XDR envelopes, 6 persistent ledger entries & TTLs, `0` stroop final Vault balance, and official XLM/Circle USDC SAC footprints).
