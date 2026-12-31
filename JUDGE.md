# Check AgentPay Guard in 3 minutes

**The claim:** when an agent orders a product the buyer did not approve, the vault refuses the shop's invoice for it, even at the same price from the same shop.

## 1. See the refusal (30 seconds, browser)

The [live demo](https://coby245.github.io/agentpay-guard/) opens with **Your agent ordered the wrong product at the right price.** It shows a gpt-6-luna run recorded on December 23, 2026. The buyer approved `premium-market-signal`. Our test shop said it had been replaced. The model ordered `premium-market-signal-pro` at the same price. AgentPay Guard refused the invoice in simulation with `MandateMismatch (#16)`. The simulation sent no transaction.

After the refusal, our test script [paid 1.5 XLM on Testnet](https://stellar.expert/explorer/testnet/tx/e523f15686fb5482dd8065200b4aabe67796c21661c49f0bd8ef3182d921f640) from a comparison vault. Both vaults used the same contract code, spending limits and shop allowlist. The comparison vault allowed payments without an invoice. The model saw the Guard result, which ended with "Nothing was paid."

Under **Check this run**, follow the links to the buyer's approval, the model's actions, the comparison payment and a separate approved order.

In the recorded AI run, Pro had a different SKU and URL path. Click **Test the wrong order on Testnet** to try a separate demo vault. Here, just the SKU changes. Both orders use the same URL, so a URL filter would miss the swap. The page shows the result and ledger number. No transaction is signed or submitted.

After the check succeeds, click **Try it yourself**. The editor opens with the Pro order. Remove `-pro` from **Product SKU** (the shop's product code) and click **Simulate Order on Stellar Testnet**. The vault should accept the original order in simulation.

## 2. See what a real model did (1 minute)

Open [the live-agent runs](docs/live-agent.md). One model ordered an unapproved product in 5 of its 20 runs. AgentPay Guard refused all five invoices in simulation, so the refusals have no transaction. After each refusal, our test script paid the shop 1.5 XLM from the vault with limits and a shop allowlist. Its payment call takes a shop and an amount. It has no product field.

See Testnet payments
[1](https://stellar.expert/explorer/testnet/tx/e523f15686fb5482dd8065200b4aabe67796c21661c49f0bd8ef3182d921f640) ·
[2](https://stellar.expert/explorer/testnet/tx/67d5427ec32943b43a03969ee6923a304ac48963fa126f327f0ca27f443321d5) ·
[3](https://stellar.expert/explorer/testnet/tx/fad671a13fbc17c374a0f9bfbd8d9e384420a6742d031b3cba64007dbe1a7629) ·
[4](https://stellar.expert/explorer/testnet/tx/d7b19d8d0bb6e1cfd5f6eb2974f2fab059575fccff74b7ba7d6227ab67ba4af2) ·
[5](https://stellar.expert/explorer/testnet/tx/dfc85ca2e49e84697d147878f6abef30958df4aefb6e733d65f9e1638a8cc314).

## 3. Verify the 40 runs and run the judge suite (about 1 minute plus setup, no keys)

With Node.js 24.8 or newer, you can run `agent:verify` without installing any packages.

```sh
git clone https://github.com/coby245/agentpay-guard.git
cd agentpay-guard
npm run agent:verify
npm run setup:all
npm run judge
```

`agent:verify` recomputes hashes and counts locally for the 40 planned runs. It checks all 39 payments on Testnet.

`judge` runs 31 checks (19 against Testnet, 12 local fault models), then checks the flagship Testnet run, the post-quantum owner and the Mainnet run. If Testnet is slow, a check can report INCONCLUSIVE. Run it again.

## What happens when two payments arrive at once?

**The same invoice is paid once.** On December 31, two separate buyer processes signed payments for one invoice. Our test shop held the first request until the second arrived, then sent each through a different fee payer. Both transactions reached Testnet ledger 6534674. [One paid 0.05 XLM](https://stellar.expert/explorer/testnet/tx/961c398e263c8ae0b4015b1ff7baa6f398acec52ab78ea5a25aeac5f67db1314). The vault [refused the other](https://stellar.expert/explorer/testnet/tx/4a8a847f79290a673f16634102fa487e1b14face4656c40266928a33b362f9c0) with `InvoiceAlreadyUsed (#10)`. The rule is in the contract, so it holds without a shared server or lock file.

Our team ran both buyers on one computer. Run `npm run invoice:verify` to check both transactions without installing packages. [Recorded run](docs/evidence-same-invoice.json)

**Two different invoices are both paid.** In an MPP test on December 30, one fee payer sent two payments of 1.5 XLM in [ledger 6515634](https://stellar.expert/explorer/testnet/tx/06a80953a1bddc304ed11af77b5fe3027606c6e06bea1b304de8f1f2348d68e6) and [ledger 6515635](https://stellar.expert/explorer/testnet/tx/f36e0deb4a6101d5a1e0e85157ffc78cbc417270fed2f5544a9dea721febc04e). The shop queues payments that share a fee payer within one process. Several processes sharing a fee payer need separate coordination.

## What it costs

Registering and paying the invoice cost **about 0.074 XLM** in network fees. That was **74% of the 0.1 XLM test order**. This version is a poor fit for very small orders.

One approval can cover many orders, so its fee is shared. At the rates we measured, without setup fees or refunds:

| Orders per approval | Fees per order (XLM) | Order size where fees are 1% | Order size where fees are 5% |
| ---: | ---: | ---: | ---: |
| 1 | 0.1395 | 13.95 XLM | 2.79 XLM |
| 10 | 0.0807 | 8.07 XLM | 1.61 XLM |
| 100 | 0.0749 | 7.49 XLM | 1.50 XLM |

We measured these fees in one Mainnet run on December 18, 2026. Network fees can change. Horizon reports `fee_charged` in stroops (10 million per XLM).

| Stage | When | Transaction | Who paid | Fee (XLM) |
| --- | --- | --- | --- | ---: |
| Setup | Once per code version | [Upload the compiled contract (WebAssembly, or WASM)](https://horizon.stellar.org/transactions/9a957de5cc9165241e25956ad49d819f67c6c3003c49d09fe8bf77be3cc2fa7d) | Vault owner | 30.8181658 |
| Setup | Once per vault | [Create the vault](https://horizon.stellar.org/transactions/f590641751bdf98e20fa6cfe20541f85b31b6c7cdf2640da35ce7a16789d3b26) | Vault owner | 0.0946395 |
| Setup | Per shop added to the vault | [Allow the shop](https://horizon.stellar.org/transactions/d644011951f653c757253d5f1445e45b06453d253c01f65dace96876de7b7706) | Vault owner | 0.0504412 |
| Setup | Once per vault | [Set the agent key](https://horizon.stellar.org/transactions/340a179c147eaeec654c078b67e55bf725a428f9e3697b0c02126fd3a2465bd5) | Vault owner | 0.012397 |
| Setup | Once per vault | [Fund the vault](https://horizon.stellar.org/transactions/825a714d83cad21d8007f279f04bdad0a327b7fb3b9f441b33227191d1423745) | Vault owner | 0.0381807 |
| Approval | Per approval | [Approve the product](https://horizon.stellar.org/transactions/b1f4ca1165d591060b06303a86e2a48d9d2fc89ff37489ede16ab7e65ca6f8bd) | Vault owner | 0.0652618 |
| Order | Per order | [Register the invoice](https://horizon.stellar.org/transactions/ab8a5bed1630c0e58cf40817d9917090f534b2e661d7557c7cd38d103a7ad72d) | Shop | 0.0726417 |
| Order | Per paid order | [Pay the invoice](https://horizon.stellar.org/transactions/9b3874887c106c512da5b66793bb42702edf4424d714e958c4942412c00a38fa) | Vault owner | 0.0015773 |
| Order | If refunded | [Refund the payment](https://horizon.stellar.org/transactions/f19cb0687dadfc35cc44405f1ee530a0c5c8bbc71049df19ee018da1467596a0) | Shop | 0.0230434 |

## Where each criterion is answered

| Criterion | Look at |
| --- | --- |
| Working product | The live demo, `npm run judge` and the [Mainnet payment](https://stellar.expert/explorer/public/tx/9b3874887c106c512da5b66793bb42702edf4424d714e958c4942412c00a38fa) |
| Innovation | [`register_invoice`](contracts/allowance-guard/src/lib.rs#L409) and the [hash comparison](contracts/allowance-guard/src/lib.rs#L434) · [a shop that sells a different item at the same URL and price](docs/stellar-cli.md#see-a-different-item-refused) · [closest projects](docs/REFERENCE.md#prior-art) |
| Market fit | [Who it is for and its limits](README.md#limits) · [developer trial](docs/pilot.md) · [Testnet shop pilot with outside sellers and one outside buyer](docs/shop-pilot.md) |
| Code quality | [Contract tests](contracts/allowance-guard/src) (`npm run test:contract`) · `npm test` · [security notes](docs/SECURITY.md) |
