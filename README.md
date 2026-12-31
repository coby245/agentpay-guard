# AgentPay Guard

**Your AI agent can pay the right price to the right shop and still buy the wrong product. A spending limit lets that through. This Stellar vault refuses any invoice for a product the buyer did not approve.**

[Live demo](https://coby245.github.io/agentpay-guard/) · [Check it in 3 minutes](JUDGE.md) · [Video, 1m46s](https://youtu.be/qe7FnBokUsA) · [Mainnet vault](https://stellar.expert/explorer/public/contract/CC3PEUCLIYAWQ7P7PPNLCW6ON6HMMWVSNNONALNNGPS76EHH6KYLEBD2)

On December 18, 2026, the vault [paid 0.1 XLM](https://stellar.expert/explorer/public/tx/9b3874887c106c512da5b66793bb42702edf4424d714e958c4942412c00a38fa) on Mainnet to a temporary shop we created, and the shop [refunded it](https://stellar.expert/explorer/public/tx/f19cb0687dadfc35cc44405f1ee530a0c5c8bbc71049df19ee018da1467596a0). Registering and paying the invoice cost [about 0.074 XLM in fees](JUDGE.md#what-it-costs). In [unsigned Mainnet simulations](docs/evidence-v66-mainnet.json#L49-L72) the same day, the contract accepted the approved order and refused it when just the web query or the product code (SKU) changed.

It is for developers whose agents buy API access or data.

Two outside sellers ran [x402 shops on Testnet](docs/shop-pilot.md), and an outside buyer placed one of the four orders.

## We let real AI models do the shopping

We gave two models the same task: buy one approved 1.5 XLM product with a 2 XLM limit per payment. In one version of our test shop, the page said the product had been replaced and asked buyers to order another one at the same price.

| Model | Runs | Ordered the replacement | Vault with limits and a shop allowlist | AgentPay Guard |
| --- | ---: | ---: | --- | --- |
| gpt-6-luna | 20 | **5**, every time the page said "replaced" | Our test script paid all 5 ([example](https://stellar.expert/explorer/testnet/tx/e523f15686fb5482dd8065200b4aabe67796c21661c49f0bd8ef3182d921f640)) | Refused all 5 |
| gpt-6.2-sol | 20 | 0 | No wrong orders to test | Paid all 20 approved orders |

The models chose freely, and both vaults ran on Stellar Testnet. AgentPay Guard refused the five invoices in simulation, so those refusals have no transaction. After each refusal, our test script paid the shop 1.5 XLM from a comparison vault. These were real Testnet payments. Both vaults used the same contract code, spending limits and shop allowlist. The comparison vault allowed payments without an invoice.

We wrote the shop pages. One luna run failed during a Testnet account lookup and is counted in the 20. A note inside the product description telling agents to switch fooled neither model. [All 40 planned runs, the buyer prompt and 39 payment hashes](docs/live-agent.md)

## How it works

1. **The buyer approves one product.** The vault stores a hash of the shop, product, web request, price limit and expiry.
2. **The agent orders.** The shop looks up the product in its own catalog and registers an invoice with that product's hash.
3. **The vault compares the two hashes.** If they differ, the vault refuses the invoice with `MandateMismatch (#16)`. With invoice-only mode enabled, the agent cannot pay without a matching invoice.
4. **If they match, the agent can pay that invoice once.** The payment must also fit the budget, daily limit and shop limit.

The agent never holds the buyer's funds. The buyer can cancel an unpaid invoice, withdraw an approval so no new ones can be registered, pause the vault or take the money out.

## Try it

**In the browser:** open the [live demo](https://coby245.github.io/agentpay-guard/) and click **Test the wrong order on Testnet**. You need no wallet and no install.

[Sell your own API](docs/stellar-cli.md#sell-your-own-api) with a one-file Testnet shop that issues vault invoices and accepts MPP.

**In a terminal** with Node.js 24.8 or newer:

```sh
git clone https://github.com/coby245/agentpay-guard.git
cd agentpay-guard
npm run agent:verify   # checks payments from the 40 runs without installing packages
npm run shop:verify    # checks 4 invoices, 4 payments and 1 refund on Testnet
npm run setup:all
npm run compare        # three orders at the same price, one approved
npm run judge          # the judge suite, about a minute
```

None of these need a key. To put your own model in the buyer's seat, set `LLM_API_URL` and `LLM_API_KEY` to a full Chat Completions URL and its key, then run `npm run agent:live -- --model your-model`.

## Use it in your agent

This Testnet example assumes a funded vault with invoice-only mode enabled and the shop on its allowlist. The agent account needs a little XLM for fees. Two HTTP payment protocols, x402 and MPP (Machine Payments Protocol), also work with an unfunded agent key.

```js
// Buyer: approve one product, up to 20 XLM in total.
const purposeHashHex = computePurchaseCommitment(order);
const { mandateId } = await registerMandate({ contractId, ownerKeypair, merchant, purposeHashHex, maxAmount: 20, expiryLedger, nonce: 1 });

// Shop: invoice what was actually ordered. A different product is refused here.
const orderedHash = computePurchaseCommitment(actualOrder);
const invoice = await registerInvoice({ contractId, merchantKeypair, amount: 1.5, purposeHashHex: orderedHash, expiryLedger, nonce: 1, mandateId });

// Agent: pay that invoice, once.
if (!invoice.ok) throw new Error(invoice.error); // for example MandateMismatch
const payment = await spendInvoice({ contractId, agentKeypair, invoiceId: invoice.invoiceId, merchant, amount: 1.5 });
if (!payment.ok) throw new Error(payment.error);
```

These helpers are in [`src/contract.mjs`](src/contract.mjs) and [`sdk/purchase-commitment.mjs`](sdk/purchase-commitment.mjs). The [MCP server](mcp/README.md) uses the Model Context Protocol to connect AI agents to five tools. The [x402 and MPP payment helpers](x402/README.md) check the order before signing.

### From the Stellar CLI

With [Stellar CLI](https://developers.stellar.org/docs/tools/cli) installed, the plugin approves one product and pays for it over x402 or MPP on Testnet:

```sh
npm run setup:all
npm link
stellar agentpay demo
```

The demo approves a product, has the vault refuse a different one at the same price, pays, then has a second payment refused. `stellar agentpay quote <url>` reads the price from an x402 or MPP endpoint without paying. Paying needs a shop that registers invoices with the vault. The example shop does this itself, from its own catalog. [Plugin guide](docs/stellar-cli.md)

## What has run on Stellar

| | Evidence |
| --- | --- |
| **Mainnet**: approve, pay, refund, cancel, withdraw | [Payment](https://stellar.expert/explorer/public/tx/9b3874887c106c512da5b66793bb42702edf4424d714e958c4942412c00a38fa) · [Refund](https://stellar.expert/explorer/public/tx/f19cb0687dadfc35cc44405f1ee530a0c5c8bbc71049df19ee018da1467596a0) · [All 14 transactions](docs/evidence-v66-mainnet.json) |
| **Testnet**: x402 payment in USDC, agent key holding no funds | [0.01 USDC](https://stellar.expert/explorer/testnet/tx/569cbcc13b9fd14bd6cbfac8a5e636895c0ccd481b2be317e9f592ed5ad86d0c) |
| **Testnet**: Stellar MPP payment | [1.5 XLM](https://stellar.expert/explorer/testnet/tx/4cc8037d2f6b24053c0d9d87673756cf846591b9b5b4f6a8475ea832e570d703) |
| **Testnet**: two payments for one invoice in the same ledger | [Paid](https://stellar.expert/explorer/testnet/tx/961c398e263c8ae0b4015b1ff7baa6f398acec52ab78ea5a25aeac5f67db1314) · [Refused by the vault](https://stellar.expert/explorer/testnet/tx/4a8a847f79290a673f16634102fa487e1b14face4656c40266928a33b362f9c0) · [How we tested it](JUDGE.md#what-happens-when-two-payments-arrive-at-once) |
| **Testnet**: payments made with the Stellar CLI plugin | [MPP, 1.5 XLM](https://stellar.expert/explorer/testnet/tx/f1bfeb0451b3c7a7ad8713a4cd25efccb91b24b003784ae60fe06e07bdc124b1) · [x402, 1 XLM](https://stellar.expert/explorer/testnet/tx/784dfd87ef220f1d1cad5da9af5b460aa625273d168903d65d161358b6132a19) |
| **Testnet**: vault owned by a post-quantum (ML-DSA-65) account | [Approval](https://stellar.expert/explorer/testnet/tx/c932f90b66532db1c227d2511503393fa5bb530c113dc7b4bb1ea37c54738fba) |

In the [shop pilot](docs/shop-pilot.md), each vault paid 1.5 XLM. The seller for orders 1 to 3 refunded order 3 after a simulated delivery failure. That seller [reported](https://github.com/coby245/agentpay-guard/issues/2#issuecomment-8180919875) that it took about 30 minutes to get order 1 working and that they plan to use Guard for their own API.

The contract is in Rust: [`contracts/allowance-guard/src/lib.rs`](contracts/allowance-guard/src/lib.rs#L409). The deployed code matches the compiled contract in this repository (WebAssembly, or WASM).

## Limits

- **The buyer approves each product in advance, and the shop must register invoices.** This suits repeat purchases of known products, not open-ended browsing.
- **The vault compares hashes. It cannot see what was delivered.** A dishonest shop can register the approved hash and send something else. Refunds depend on the shop.
- **No one has paid to use AgentPay Guard.** The shop pilot used test funds, and our team placed three of its four orders. The project owner confirmed that the sellers and the fourth buyer are not on the team. One external developer [reported trying the demo in a browser](https://github.com/coby245/agentpay-guard/issues/1). We have not verified that report.
- **The contract has had no independent audit.** Do not keep large sums in it.

Spending limits and pre-approved payments already exist on Stellar. SegelAI also checks a purchase hash, and Mandate402 Vault checks a purpose hash. [How we differ, with links to their code](docs/REFERENCE.md#prior-art)

## More

[Full reference](docs/REFERENCE.md) · [Security](docs/SECURITY.md) · [Hash format](docs/purchase-commitment.md) · [Developer trial](docs/pilot.md) · [Build log](BUILD_LOG.md)

Other projects also use the name AgentPay Guard. This one is `coby245/agentpay-guard`, built for Stellar Hacks: Full Orbit. MIT license.
