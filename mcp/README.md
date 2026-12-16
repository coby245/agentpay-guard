# AgentPay Guard MCP server

Thin stdio MCP server (no dependencies, holds no keys, moves no money
itself). Tools:

- `guarded_fetch(url, maxAmount, purpose, mandateId, commitment)` —
  fetch a pay-per-call URL under a declared budget, **bound to an
  on-chain buyer mandate**. `mandateId` and the canonical purchase
  `commitment` descriptor are required: before any fetch or payment the
  server reads the mandate from the vault (simulation only), recomputes
  the commitment and rejects — without calling the payment webhook —
  unless `purpose_hash`, merchant and expiry match the mandate and the
  URL matches the committed origin/path/query. Free (200) returns data;
  a 402 quote above `maxAmount` is rejected **before** any payment.
  Within budget, payment is delegated to `APG_PAY_WEBHOOK`
  (`POST {url, amount, purpose, mandateId, commitmentHash, quote}` →
  `{receipt, headers}`); with no webhook configured it rejects honestly
  instead of paying. Wire the webhook to the mandate-invoice flow
  (`src/`) or the x402 policy gate (`x402/`) in your agent host.
- `mandate_status(mandateId?, contractId?)` — read the buyer mandate and
  vault state from Stellar testnet (simulation only). Defaults come from
  `../deployment.json`.

## Connect

Claude Code / Cursor / any stdio MCP client:

```json
{
  "mcpServers": {
    "agentpay-guard": {
      "command": "node",
      "args": ["/absolute/path/to/agentpay-guard/mcp/server.mjs"],
      "env": { "APG_PAY_WEBHOOK": "http://127.0.0.1:4020/your-pay-endpoint" }
    }
  }
}
```

Run standalone for a smoke test: `node mcp/server.mjs` then send
newline-delimited JSON-RPC (`initialize`, `tools/list`, `tools/call`).
