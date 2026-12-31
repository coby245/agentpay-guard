# AgentPay Guard for the Stellar CLI

The buyer approves a GET request for a specific item. The shop registers an invoice against that approval. The agent can then pay from a Stellar Testnet vault over HTTP using x402 or MPP (Machine Payments Protocol).

**This plugin is limited to Stellar Testnet and has not been audited.** Use disposable Testnet identities. A public HTTP 402 quote does not mean the shop supports vault payments.

## Install

You need Node.js 24.8 or newer and [Stellar CLI](https://developers.stellar.org/docs/tools/cli). From a clone of this repository:

```sh
npm run setup:all
npm link
stellar agentpay --help
```

`npm link` puts `stellar-agentpay` in npm's global folder. Stellar CLI finds it if that folder is on your PATH, which is usual after installing Node.js. On Windows, Stellar CLI runs the plugin but `stellar plugin ls` lists only `.exe` files. To try it without linking, replace `stellar agentpay` with `node cli/stellar-agentpay.mjs`. `quote`, `check` and `demo` do not need Stellar CLI at all.

## Read a quote

```sh
stellar agentpay quote https://stellar.org/x402-demo/api/protected/testnet
```

Look for HTTP 402, the protocol, network, asset, amount and recipient. This GET uses no keys, follows no redirects and makes no payment. Add `--json` for integer amounts in atomic units. Use this public endpoint to inspect offers. The payment walkthrough below uses a shop that can register invoices.

## Try the live demo

```sh
stellar agentpay demo
```

The demo needs internet access to Friendbot and Stellar Testnet. It creates temporary keys in memory, funds the buyer and shop, deploys a vault and runs a local MPP shop. It uses no saved identities. Expect four results.

1. The buyer approves `daily-signal` for 1.5 XLM.
2. The vault rejects `weekly-signal` at the same price with `MandateMismatch`.
3. The agent pays for `daily-signal`. Follow the printed Stellar Expert link to inspect the transaction.
4. A second attempt with the same invoice fails with `InvoiceAlreadyUsed`.

## Run the purchase yourself

Create three identities. The buyer owns the vault, the shop gets paid, and the agent signs payments.

```sh
stellar keys generate buyer --network testnet --fund
stellar keys generate shop --network testnet --fund
stellar keys generate agent
```

The agent can be unfunded. **Use the agent identity for `pay --source`.** The plugin reads that identity's secret from Stellar CLI through a pipe for signing in memory. A secure store or Ledger may prevent export. The commands below share one Stellar CLI configuration, which is fine for a trial. In real use, give each role its own folder with `--config-dir <dir>`, written after `agentpay` and its command, and pass the agent and shop as public addresses. Never pass secret keys or recovery phrases as arguments.

### Start a shop

In a separate terminal, start the example shop with the shop identity. Keep it open through payment.

```sh
node examples/mpp-shop.mjs shop
```

It charges 1.5 XLM, or 15,000,000 stroops, and issues its own invoices. The shop's secret key is read from Stellar CLI and stays in memory. For another shop, substitute its URL, recipient, token, SKU (product code) and price throughout. The shop must support the vault as payer and sponsor fees through MPP `stellar/charge` with `feePayer: true` or x402 v2 `exact` with `extra.areFeesSponsored: true` and a string amount.

### Buyer and agent setup

In the buyer's terminal, check that the quote pays the shop's public address. Use the agent's public address in place of `agent` if its identity lives in a separate configuration. You can also replace `shop` in `--merchant` with its public address.

```sh
stellar agentpay quote http://127.0.0.1:4022/mpp/signal
stellar agentpay vault create --source buyer --agent agent --merchant shop --token native --deposit 5 --per-payment 2 --per-day 10
stellar agentpay vault show VAULT_ID --source buyer
```

Replace `VAULT_ID` with the printed contract address starting with `C`. Check the owner, agent, token, balance, limits and `Invoices required` flag. If setup stops after deployment, inspect that vault before doing anything else. Running `create` again deploys a new one.

`--token` also accepts `usdc` or a token contract address. Use tokens with seven decimal places. The daily limit applies to the vault and the shop.

### Buyer approval

Preview the order. Verify the merchant, URL, SKU and limits before running the second command. It reads a fresh quote and registers the mandate without a confirmation prompt.

```sh
stellar agentpay approve http://127.0.0.1:4022/mpp/signal --vault VAULT_ID --source buyer --sku daily-signal --max-price 1.5 --max-total 1.5 --dry-run
stellar agentpay approve http://127.0.0.1:4022/mpp/signal --vault VAULT_ID --source buyer --sku daily-signal --max-price 1.5 --max-total 1.5 --out order.json
```

The dry run creates no mandate or file. Replacing an order with `--force` does not cancel the earlier approval, which stays valid until it expires. The default lifetime is 17,280 ledgers. The [purchase commitment](purchase-commitment.md) binds the network, token, merchant, GET origin, path, canonical query, SKU, price ceiling and expiry. The vault tracks the total separately. Each invoice can be paid once. Several invoices for the same item can fit within a single total.

Give the generated `order.json` to the agent through a trusted channel. It contains no signing key, but it includes the URL and query. Keep credentials out of both. Keep the buyer's original copy.

### Agent check

```sh
stellar agentpay check http://127.0.0.1:4022/mpp/signal --order order.json
```

This compares a fresh quote with the saved order without signing. It does not query the vault, verify a live mandate or guarantee delivery.

### Agent payment

From the folder containing the approved order:

```sh
stellar agentpay pay http://127.0.0.1:4022/mpp/signal --order order.json --source agent
```

The agent asks the shop for an invoice, checks it on Testnet against the approval, then pays. On success, inspect the returned content and follow the transaction link. The contract checks the invoice against the approval. It cannot verify the content the shop delivers.

### See a different item refused

Stop the shop and start it again selling another item at the same URL and price. Approve `daily-signal` once more, then try to pay with that order. `VAULT_ID` is the same vault.

```sh
node examples/mpp-shop.mjs shop --sku weekly-signal
stellar agentpay approve http://127.0.0.1:4022/mpp/signal --vault VAULT_ID --source buyer --sku daily-signal --max-price 1.5 --max-total 1.5 --out order2.json
stellar agentpay pay http://127.0.0.1:4022/mpp/signal --order order2.json --source agent
```

The command exits with code 3 and `MandateMismatch`. The quote looks identical, but the vault refuses the shop's invoice and nothing is paid.

## Sell your own API

Open two terminals at the repository root with the same fresh Stellar CLI configuration.
You need Node.js 24.8+, Stellar CLI on PATH, Friendbot and Testnet access.
Run `npm run setup:all` once. It installs the Stellar SDK at the root and the MPP server dependencies, including Express, under `x402`.

**Shop window.** Start [the one-file example](../examples/api-shop.mjs). Wait for `Shop open`.

```sh
stellar keys generate shop --network testnet --fund
node examples/api-shop.mjs shop
```

**Buyer window.** Create the buyer and agent, then look up the shop address.

```sh
stellar keys generate buyer --network testnet --fund
stellar keys generate agent
stellar keys public-key shop
```

Choose one shell. Stop on any error. Check that the quote is for 0.37 XLM and pays the address printed by `public-key`.
Create the vault once and review the preview before approving. Wait for `Quote matches the order`.
For the [SDK](../skills/agentpay-guard/SKILL.md#pay-one-testnet-invoice-with-the-sdk) or
[MCP](../mcp/README.md#use-an-mpp-order-from-the-cli) example, stop after `check` and skip `pay`.

<details>
<summary>Bash</summary>

```bash
set -e -o pipefail
agentpay() { node cli/stellar-agentpay.mjs "$@"; }
api=http://127.0.0.1:4023/api/forecast
order=examples/order.json
agentpay quote "$api"
```

```bash
vault=$(agentpay vault create --source buyer --agent agent --merchant shop --deposit 1 --json |
  node -pe 'const r=JSON.parse(require("fs").readFileSync(0)); if(!r.ok) throw Error(r.message); r.vault')
approve_forecast() { agentpay approve "$api" --vault "$vault" --source buyer --sku forecast-v1 --max-price 0.37 "$@"; }
approve_forecast --dry-run
```

```bash
approve_forecast --out "$order"
agentpay check "$api" --order "$order"
```

Run this block for CLI payment after a successful check.

```bash
agentpay pay "$api" --order "$order" --source agent --json
```

</details>

<details>
<summary>PowerShell</summary>

```powershell
$cli = 'cli/stellar-agentpay.mjs'
$api = 'http://127.0.0.1:4023/api/forecast'
node $cli quote $api
```

```powershell
$setup = node $cli vault create --source buyer --agent agent --merchant shop --deposit 1 --json | ConvertFrom-Json
if (!$setup.ok) { throw $setup.message }
$vault = $setup.vault
node $cli approve $api --vault $vault --source buyer --sku forecast-v1 --max-price 0.37 --dry-run
```

```powershell
node $cli approve $api --vault $vault --source buyer --sku forecast-v1 --max-price 0.37 --out examples/order.json
if ($LASTEXITCODE -eq 0) { node $cli check $api --order examples/order.json }
```

Run this block for CLI payment after a successful check.

```powershell
if ($LASTEXITCODE -eq 0) {
  $paid = node $cli pay $api --order examples/order.json --source agent --json | ConvertFrom-Json
  $paid
}
```

</details>

Expect `status` 200, a forecast, `invoiceId` and `txHash`. [Check the invoice](#check-an-invoice), then stop the shop with Ctrl+C.
The buyer pays setup and approval fees. The shop pays to register each invoice and receives the price from the vault.
The shop creates a temporary Friendbot-funded wallet for MPP payment fees. The agent needs no XLM.

Edit `path`, `sku`, `price` and `resourcePayload` in the example. It converts the price to stroops for MPP.
Keep the [invoice POST](#issue-invoices-from-your-own-shop) on the same origin.
For `ECONNREFUSED`, check the port and wait for the shop. For `MandateMismatch`, compare the URL, SKU and price with the approval.
If a signed payment times out, check the invoice before doing anything else.

## Issue invoices from your own shop

[`sdk/merchant-invoices.mjs`](../sdk/merchant-invoices.mjs) does the shop's side. Give it the shop's key and its catalog, and serve it at `/.well-known/agentpay-guard/invoice`. [`examples/mpp-shop.mjs`](../examples/mpp-shop.mjs) is a complete shop. Both setups below sell `daily-signal` at `/mpp/signal` for 1.5 XLM.

- **Before adding the invoice desk**, run `node examples/mpp-shop.mjs G...` with the shop's full public address. [Register the invoice by hand](#register-an-invoice-by-hand) and pass `--invoice INVOICE_ID` to `pay`.
- **With the invoice desk**, run `node examples/mpp-shop.mjs shop` with the shop's Stellar CLI identity. The `pay` command requests an invoice from the shop automatically.

```js
const desk = createInvoiceDesk({ merchantKeypair, catalog: [
  { url: 'https://shop.example/signal', sku: 'daily-signal', price: '1.5', asset: NATIVE_SAC },
] });
app.post(desk.path, express.json({ limit: '8kb' }), async (req, res) => {
  try {
    const result = await desk.issue(req.body); // { ok: true, invoiceId, ... } or { ok: false, code }
    res.status(result.ok ? 200 : 409).json(result);
  } catch {
    res.status(503).json({ ok: false, code: 'InvoiceNotConfirmed' });
  }
});
```

- Keep these status codes. The plugin expects **200** with an invoice ID.
- **409** means the shop refused the invoice request. Check `code` for the reason, such as `MandateMismatch`.
- **503** (`InvoiceNotConfirmed`) means the shop could not confirm registration on Testnet. The invoice may already exist. On either 409 or 503, `pay` stops before signing a payment.
- The desk answers `Busy` when too many requests are waiting. The plugin exits with 1, and the buyer can try again.
- The JSON request holds five strings: `vault`, `mandateId`, `url`, `amountBoundStroops` and `expiryLedger`.
- The product and price always come from the shop's catalog.
- The shop signs only for contracts that run the published vault code. A different contract could misuse the shop's signature.
- The shop pays the Testnet fee for each invoice. A refused invoice stops in simulation and costs nothing. A repeated request returns the same unpaid invoice while the shop still remembers it, until about five minutes before it expires. After a restart or a lost Testnet reply, the shop may register another one. The approved total still limits what the agent can pay.
- Add your own rate limit before exposing the route.

### Register an invoice by hand

A shop that does not issue invoices can register one from the buyer's order file, then send back the printed 64-character ID. Use an order whose total has not been spent yet.

```sh
stellar agentpay invoice --order order.json --source shop --amount 1.5 --sku daily-signal --url http://127.0.0.1:4022/mpp/signal --expires-in 720
stellar agentpay pay http://127.0.0.1:4022/mpp/signal --order order.json --invoice INVOICE_ID --source agent
```

Supply the SKU and URL of the item actually sold. Omitting either uses the value from the order. An invoice cannot outlive the mandate. To run the example shop this way, start it with the shop's public address instead of its identity.

### Check an invoice

For [the API sale](#sell-your-own-api), use the original order and replace `INVOICE_ID` with the
64-hex invoice ID. If `pay --json` has no `invoiceId`, look in `hint` or ask the shop for the ID.

**Bash**

```bash
vault=$(node -p 'require("./examples/order.json").vault')
shop=$(node -p 'require("./examples/order.json").descriptor.merchant')
stellar contract invoke --id "$vault" --network testnet --send=no --source "$shop" -- get_invoice --invoice_id INVOICE_ID
```

**PowerShell**

```powershell
$order = Get-Content -Raw examples/order.json | ConvertFrom-Json
$vault = $order.vault
$shop = $order.descriptor.merchant
stellar contract invoke --id $vault --network testnet --send=no --source $shop -- get_invoice --invoice_id INVOICE_ID
```

This read uses the shop's public address. It sends no transaction.
Check `mandate_id`, `purpose_hash`, `merchant` and `amount` (stroops) against the order and price.

- `used: true` means the invoice was paid, even if later refunded. Do not pay again.
- `used: false` means no payment was recorded at that ledger. A signed transfer may still be pending.
- A missing invoice or a failed read leaves the outcome unknown. Check the ID, vault and transaction before retrying.

Without a local receipt, MCP `verify_receipt` reads only refund and cancellation flags for an invoice ID.
Both can be false on a paid invoice. Use `get_invoice` to check `used`.

## Automation and recovery

Use `--config-dir <dir>` to select a Stellar CLI configuration and `--help` for command options. With `--json`, stdout contains one JSON object and progress goes to stderr. Inspect `ok` and the exit code.

| Exit | Meaning | Next step |
| --- | --- | --- |
| 0 | Command completed | Save the order, invoice ID or payment summary with its transaction link. |
| 1 | Command error, possibly after payment | Read the error. After a delivery failure, check the transaction hash in the message. |
| 2 | Invalid arguments | Check the command's help. |
| 3 | Refused before payment | Review the URL, quote, invoice and approval. |
| 4 | Signed transaction outcome unknown | Do not pay again. Check the transaction and vault on Testnet. |

An HTTP 402 after signing is insufficient evidence that no money moved. Never automatically retry a signed payment.
