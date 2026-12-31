# AgentPay Guard MCP server v6.6 (6.6.0)

The stdio server reads Soroban Testnet mandates by simulation and delegates
payments to a configured checkout. The MCP server requires no signing keys.

On the page, open **All developer tools**. In **Ledger Explorer & MCP RPC**, select a walkthrough scenario and click
**Inspect 5-Tool Agent Flow** to trace
`catalog_list` → `mandate_status` → `check_purchase` → `guarded_fetch` →
`verify_receipt`. The walkthrough models a successful HTTP 402 → 200 purchase,
receipt recovery after HTTP 503, and a quote mismatch blocked before signing.
It shows example tool requests, responses and links to recorded Testnet
transactions. Run the stdio server below when integrating a real checkout.
[Check it in 3 minutes](../JUDGE.md)

- `catalog_list()` returns three sample pay-per-call service templates and
  instructions for setting up a separate mandate and daily sub-cap per merchant.
- `mandate_status(mandateId?, contractId?)` reads the mandate and vault state.
  Default IDs come from the historical [deployment fixture](../deployment.json).
  Pass an explicit vault and mandate to inspect a different deployment. [Flagship evidence](../docs/evidence-v64-flagship.json)
- `guarded_fetch(url, maxAmount, purpose, mandateId, commitment, contractId?)`
  checks the mandate's purpose hash, merchant, expiry and revocation state as
  well as the committed URL origin, path and canonical query before fetching
  the merchant URL. A free JSON response needs no checkout. For HTTP 402,
  both `maxAmount` in token units and the commitment bound must cover the quote.
  Any quoted payee, asset or network must match the commitment.
  After a receipt arrives, the server retries delivery once with the supplied
  headers. Merchant redirects are blocked to keep quotation and delivery on
  the approved URL. A non-redirect checkout or webhook error can return
  `receipt` and `paymentUncertain: true`, including refund details from HTTP
  503. Call `verify_receipt` before considering another payment.
- `check_purchase(url, maxAmount, mandateId, commitment, contractId?, quotedAmount?)`
  simulates mandate and vault reads on Stellar Testnet. It returns
  `eligible`, `commitmentHash`, both IDs, `reasons` and `limits`
  (`maxAmount`, `mandateRemaining`, `vaultRemainingToday`, `perTxCap`).
  Supply a decimal string for exact quoted amounts with up to seven decimal
  places. With a quote, the amount must fit the caller budget, the commitment
  bound and all three chain limits. Without a quote, the check verifies that
  the limits have capacity and reports them for comparison. This snapshot
  makes no reservation or merchant request and uses no signing key.
- `verify_receipt(invoiceId?, txHash?, localReceiptUrl?, contractId?)`
  requires an invoice ID or a 64-hex transaction hash. It POSTs the existing
  identifiers to an explicit HTTP(S) loopback receipt URL or to
  `/api/merchant/receipt` at the configured checkout origin. It never follows
  redirects. `localReceipt` contains the lookup status and body, including any
  released data, refund state or support guidance. The MCP probe sends
  `x-apg-readonly: 1` and leaves delivery and refund state unchanged.
  A 64-hex invoice ID also allows unsigned reads of the on-chain refund and
  cancellation flags, using the supplied contract ID or the one from
  `deployment.json`. The simulation uses the agent address from that fixture.
  A local order ID and an on-chain invoice ID can differ.

`check_purchase` and `verify_receipt` advertise `readOnlyHint: true` in MCP.
`alreadySettled: true` means the original payment has settlement or refund
evidence. A true on-chain refund flag confirms the invoice's status and does
not independently verify a supplied transaction hash.
`safeToRetryWithoutPaying: true` refers to receipt reconciliation or delivery
recovery using existing evidence. If either flag is false, consult `reasons`,
`localReceipt` and `onChain` before taking any payment action. A missing receipt,
an in-flight checkout or two false chain flags leave payment status unresolved.
When `verify_receipt` finds no local receipt and both flags are false,
[read the invoice's `used` flag on Testnet](../docs/stellar-cli.md#check-an-invoice).

## Set up a mandate per merchant

| Sample service SKU | GET path | Reference XLM per call | Commitment bound in stroops |
| --- | --- | ---: | ---: |
| `premium-market-signal` | `/api/merchant/data` | 1.5 | 30000000 |
| `soroban-contract-risk-score` | `/api/risk/score` | 2.0 | 40000000 |
| `maritime-eta-feed` | `/api/logistics/eta` | 1.0 | 20000000 |

The entries are templates. Supply the actual merchant address and service
origin for each integration. In the vault, the owner calls
`add_merchant_with_cap(merchant, cap)` to allowlist each address and set its
daily sub-cap in stroops. For an existing allowlist entry, use
`set_merchant_cap(merchant, cap)`.

Build each descriptor with
`buildServiceCommitment({ sku, merchant, asset, expiryLedger, query, origin })`.
Use the vault's asset identifier and the buyer-approved query. Pass the
descriptor to `computePurchaseCommitment` and register a mandate with the
resulting `purpose_hash`, the same merchant and expiry ledger, and the buyer's
cumulative budget. For each call, pass that mandate's ID and descriptor to
`guarded_fetch`. The commitment bound applies to a single quote, the mandate
budget applies across its invoices, and the sub-cap applies per merchant per day.
See [the catalog module](../src/catalog.mjs) and
[the purchase commitment specification](../docs/purchase-commitment.md).

## Connect checkout

Payment uses the first configured option in this order.

1. **Embedded adapter.** Pass an async function as
   `createCallTool({ payAdapter })` in your agent host. The function receives
   `{ url, amount, amountStroops, atomic, purpose, contractId, mandateId,
   commitment, commitmentHash, quote, verifyFinalQuote, signal }`.
   `atomic` is a BigInt. Call `verifyFinalQuote` with the current quote
   immediately before delegating payment to your checkout, and honor the
   abort signal.
2. **Existing local checkout.** Set `APG_LOCAL_CHECKOUT_URL` to the HTTP(S)
   endpoint of your local checkout process on `127.0.0.1`, `[::1]` or
   `localhost`. This server posts JSON with the checkout fields above, using
   the decimal string `amountStroops` for the exact amount and omitting
   `atomic`, the function and the signal. Checkout owns signing and must
   independently validate the mandate and current invoice, including its
   payee, asset, exact amount, expiry and commitment hash, before signing.
   The endpoint must implement this request and response contract.
3. **Existing webhook.** Set `APG_PAY_WEBHOOK`. The server keeps the existing
   JSON POST fields `{ url, amount, amountStroops, purpose, mandateId,
   commitmentHash, quote }`. The webhook verifies the current invoice before
   signing. The endpoint policy allows HTTPS for public hosts and
   explicit HTTP(S) loopback for local use. It rejects embedded credentials,
   URL fragments, cloud metadata and private-address literals outside the
   allowed loopback hosts. Checkout and webhook requests use redirect
   rejection. Successful checkout and webhook responses have a 1 MiB cap.
   Error JSON is read for up to five seconds and capped at 65,536 bytes to
   preserve any existing receipt or refund details.
   [Security audit](../docs/SECURITY.md#eight-vulnerabilities-and-protocol-traps-addressed-from-v61-to-v64)

All options return `{ receipt, headers?, finalQuote? }`. `guarded_fetch` handles both **HTTP `x402 v2`** (`PAYMENT-REQUIRED` → `PAYMENT-SIGNATURE`) and **Stellar `MPP`** (`WWW-Authenticate: Payment` → `Authorization: Payment` + `Payment-Receipt`), and attaches an RFC 9457 `problemDetails` object (`application/problem+json`) whenever `decision === "reject"`. If provided,
`finalQuote` is checked before delivery. A failed checkout call does not
trigger another payment option. After a payment timeout (`paymentUncertain: true`), check the wallet or
ledger via `verify_receipt` (passing `{ contractId, invoiceId }` for on-chain check or `{ txHash, localReceiptUrl }`) before retrying. With no option configured, a payable HTTP 402 returns
configuration guidance. See also the [Stellar Agent Skill (`SKILL.md`)](../skills/agentpay-guard/SKILL.md) and [Dual-Protocol x402 + MPP guide](../x402/README.md).

### Use an MPP order from the CLI

For a custom SKU, use the buyer's `order.descriptor` directly. The sample catalog only knows its own SKUs.
Save the [SDK example](../skills/agentpay-guard/SKILL.md#pay-one-testnet-invoice-with-the-sdk) as
`examples/buy.mjs`. Follow its invoice registration step, then stop before running `buy.mjs`.
For MCP, save this as `examples/buy-mcp.mjs`. Replace `INVOICE_ID` with the 64-hex `invoiceId` from registration and run
`node examples/buy-mcp.mjs examples/order.json INVOICE_ID` from the root.
The imported module reads the order and checks the invoice before signing.

```js
import { createCallTool } from '../mcp/server.mjs';
import { deserializeMppChallenge } from '../sdk/mpp-wire.mjs';
import { authorize, maxAmount, order, showResult, url } from './buy.mjs';

const args = {
  url, maxAmount, contractId: order.vault, commitment: order.descriptor, mandateId: order.mandateId,
};
const call = createCallTool({
  async payAdapter(payment) {
    // The checkout receives only the request fields in payment.quote.
    const res = await fetch(url, { redirect: 'error', signal: payment.signal });
    await res.body?.cancel();
    if (res.status !== 402) throw new Error('Expected an MPP challenge.');
    const mppChallenge = deserializeMppChallenge(res.headers.get('WWW-Authenticate'));
    return authorize({ ...payment, mppChallenge });
  },
});
const check = await call('check_purchase', args);
if (!check.eligible) throw new Error(check.reasons.join(' '));
const result = await call('guarded_fetch', { ...args, purpose: order.descriptor.sku, timeoutMs: 90000 });
showResult(result);
```

This shop offers one challenge. The extra unsigned GET supplies its ID, realm and expiry.
`authorize` checks the new quote against the first price and the invoice. It returns the
`Authorization` header and `receipt.invoiceId`. Let `guarded_fetch` send the signed GET once.
An HTTP checkout also needs the full challenge. It must do its own checks because the POST has no
`verifyFinalQuote` function.

### Configure stdio

Example stdio MCP client configuration for a checkout process you provide. Replace the sample address with its endpoint.

```json
{
  "mcpServers": {
    "agentpay-guard": {
      "command": "node",
      "args": ["/absolute/path/to/agentpay-guard/mcp/server.mjs"],
      "env": { "APG_LOCAL_CHECKOUT_URL": "http://127.0.0.1:4030/checkout" }
    }
  }
}
```

Install repository dependencies with `npm run setup:all` from the root on Node.js 24.8.0 or newer. For a smoke test, run
`node mcp/server.mjs` and send newline-delimited JSON-RPC
(`initialize`, `tools/list`, `tools/call`).

**1 external developer** has self-reported a browser trial ([issue 1](https://github.com/coby245/agentpay-guard/issues/1)). It has not been independently verified. The
10-agent AI team performs internal development and verification. [Pilot protocol](../docs/pilot.md)
