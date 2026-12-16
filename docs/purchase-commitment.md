# Canonical purchase commitment (v2; v1 readable)

The buyer mandate's on-chain `purpose_hash` is **not** a hash of a label
like `"premium-market-signal"`. It is the sha256 of a canonical,
domain-separated serialization of the whole purchase the buyer
authorized, so the same label cannot be replayed for a different
endpoint, query string, SKU, asset, merchant, price bound or expiry.

**Versions.** v2 (current; new mandates, judge bootstrap) adds the
canonical `query` field. v1 descriptors — no `version`, no `query`
field, e.g. the mandates already registered in `deployment*.json` —
still hash byte-for-byte as v1, so existing on-chain mandates keep
verifying. The version line in the serialization means a v1 and a v2
descriptor can never collide.

Implementation: [`sdk/purchase-commitment.mjs`](../sdk/purchase-commitment.mjs)
(`computePurchaseCommitment`, `verifyPurchaseCommitment`,
`premiumSignalCommitment`). Tests + vectors:
`test/purchase-commitment.test.mjs`.

## Descriptor fields (fixed order)

| Field | Meaning | Demo value |
|---|---|---|
| `network` | chain/network id | `stellar:testnet` |
| `asset` | token contract (SAC) id being spent | native SAC / Circle USDC SAC |
| `merchant` | payee account | merchant `G…` address |
| `method` | HTTP method of the purchase | `GET` |
| `origin` | canonical merchant origin authorized by the buyer | `http://127.0.0.1:4020` (dashboard) / `http://localhost:4030` (x402) |
| `path` | resource path | `/api/merchant/data` / `/api/premium-signal` |
| `query` | canonical query string (v2 only) | `` (empty for the demo endpoints) |
| `sku` | product/SKU identifier (or empty if `bodyHash` used) | `premium-market-signal` |
| `bodyHash` | sha256 hex of the canonical request body, or empty | `` |
| `amountBoundStroops` | per-purchase ceiling the buyer authorizes (actual price may be lower) | `30000000` (3 XLM) / `10000000` (1 USDC) |
| `expiryLedger` | mandate expiry ledger; must equal the on-chain mandate expiry | e.g. `7274837` |

## Serialization

```
agentpay-guard/purchase-commitment
version=2
network=<byteLen>:<value>
asset=<byteLen>:<value>
merchant=<byteLen>:<value>
method=<byteLen>:<value>
origin=<byteLen>:<value>
path=<byteLen>:<value>
query=<byteLen>:<value>
sku=<byteLen>:<value>
bodyHash=<byteLen>:<value>
amountBoundStroops=<byteLen>:<value>
expiryLedger=<byteLen>:<value>
```

Domain line + version line, then each field length-prefixed
(`name=<utf8ByteLen>:<value>\n`) in fixed order. Length-prefixing makes
field boundaries unambiguous. Normalization: method upper-cased, origin
reduced to `scheme://host[:port]` lower-cased, path forced to start
with `/`. `purpose_hash = sha256(serialization)` hex.

Test vectors (premium signal, 3 XLM bound, expiry 7274430):
v2 (empty query) `1b6ff01ea7398ee35b7f9b6173b7e3c4a44308d857d30f254e202df3dad392df`;
legacy v1 `1c27098ceab4d61e4df71de12d3f60ff6610887012c19e138b857d0ce167fa34`.

## Canonical query string (v2)

`canonicalizeQuery` in `sdk/purchase-commitment.mjs`:

- Input: raw string (leading `?` optional), `URLSearchParams`, array of
  `[key, value]` pairs, or a plain object (array values = repeated key).
  A query embedded in `path` is lifted into the `query` field; a v1
  descriptor whose path carries a query is rejected, never hashed.
- Pairs split on `&`; empty segments dropped; a segment without `=`
  means value `''`. Fragments (`#`) and malformed percent-encoding are
  rejected.
- Keys/values are percent-decoded (`+` = space, form-urlencoded) then
  re-encoded `encodeURIComponent`-style (space → `%20`, never `+`):
  `?a=+b` ≡ `?a=%20b`, but a literal plus `?a=%2Bb` stays distinct.
- Pairs are **stable-sorted by decoded key**: distinct keys may be
  reordered freely (`?b=2&a=1` ≡ `?a=1&b=2`), duplicate keys keep their
  original relative order (`?a=1&a=2` ≢ `?a=2&a=1`).
- Empty/missing query canonicalizes to `''`.

Vectors for reorder/encoding/duplicate/empty/tampered query are in
`test/purchase-commitment.test.mjs`.

## How it is enforced

1. Owner registers the mandate on-chain with `purpose_hash` = commitment
   hash (`register_mandate`, owner-authorized).
2. Merchant registers an invoice referencing the mandate; the contract
   requires the invoice purpose hash to equal the mandate's, so an
   invoice for a tampered SKU/endpoint/asset cannot even be registered
   (`MandateMismatch` — demonstrated in `scripts/demo-mandate.mjs` and
   `npm run judge`).
3. The x402 policy gate recomputes the commitment from the descriptor
   stored in `deployment-usdc.json`, compares it to the mandate's
   on-chain `purpose_hash`, and refuses to sign on mismatch or when the
   price exceeds `amountBoundStroops`.
4. The MCP `guarded_fetch` tool requires `mandateId` + commitment,
   reads the mandate on-chain, recomputes the commitment and rejects
   (without calling the payment webhook) unless `purpose_hash`,
   merchant and expiry match and the URL matches the committed
   origin/path/query. `guardedFetch` carries the commitment hash into
   the payment callback and audit record.

Honest scope: the commitment binds the purchase *descriptor* the buyer
authorized. It does not prove the merchant's off-chain data matches the
SKU — that remains a merchant-trust / receipt problem (see AP2 receipts).

## Mapping to AP2 (Agent Payments Protocol)

AP2 ([spec](https://ap2-protocol.org/ap2/specification/)) separates a
**Checkout Mandate** (what is being bought, verified by the merchant,
bound to the merchant-signed checkout by hash) from a **Payment Mandate**
(authority to pay for that checkout, verified by credential provider /
network / processor), each in open (constraints) and closed
(single-transaction) form. AgentPay Guard is a Stellar-native,
contract-enforced analogue, not an AP2 implementation:

| AP2 concept | AgentPay Guard equivalent |
|---|---|
| Open Checkout Mandate (allowed merchants, line items) | Buyer mandate + purchase commitment descriptor (merchant, origin, path, SKU, bound, expiry) registered by the owner |
| Closed Checkout Mandate bound by `checkout_hash` | Merchant invoice bound to the mandate + commitment hash on-chain |
| Open Payment Mandate (budget, allowed payees, amount range) | Vault caps + per-merchant sub-cap + mandate cumulative max, enforced in the Soroban vault |
| Closed Payment Mandate (payee, amount, instrument, transaction id) | `spend_invoice(invoice_id, merchant, amount)` — exact, single-use, replay rejected on-chain |
| Checkout/Payment Receipts | Contract events + tx hashes + evidence-labelled audit log (no signed SD-JWT receipts — roadmap) |

Difference that matters: AP2 mandates are signed credentials verified
off-chain by each party; here the mandate, commitment hash, caps and
single-use invoice state live in contract storage, so a compromised
agent host cannot talk its way past them — it can only spend inside the
mandate the buyer registered.
