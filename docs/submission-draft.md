# AgentPay Guard | Submission draft

**Tagline:** Give your AI agent a purchase order, not a wallet.

| DoraHacks field | Value |
| --- | --- |
| Project name | AgentPay Guard: Purchase Orders for AI Agents |
| Repository | [GitHub](https://github.com/coby245/agentpay-guard) |
| Live demo | [AgentPay Guard](https://coby245.github.io/agentpay-guard/) |
| Demo video (1m46s) | [AgentPay Guard demo](https://youtu.be/qe7FnBokUsA) |
| Mainnet contract | `CC3PEUCLIYAWQ7P7PPNLCW6ON6HMMWVSNNONALNNGPS76EHH6KYLEBD2` |

Paste the project description below into DoraHacks.

---

## Give AI agents a purchase order

Your agent ordered the wrong product at the right price from the right shop. A spending cap lets that through. AgentPay Guard refuses it.

[Try the live demo](https://coby245.github.io/agentpay-guard/)

Click **Test the wrong order on Testnet** to see `#16`, choose **Try it yourself**, remove `-pro` from **Product SKU** (the product code) and simulate again to see `ACCEPT`.

The demo opens with a recorded run of gpt-6-luna. The buyer approved `premium-market-signal`. Our test shop said it had been replaced. The model ordered `premium-market-signal-pro`. The shop listed both products at 1.5 XLM. In this AI trial, both the SKU and the URL path changed (`/api/merchant/data` to `/api/merchant/data-pro`).

| Recorded AI trial | What happened |
| --- | --- |
| AgentPay Guard | Refused the invoice in simulation with `MandateMismatch (#16)`. The purchase hash differed from the approved hash. No transaction was sent. The model saw "Nothing was paid." |
| Comparison vault with limits and a shop allowlist | After the refusal, our test script [paid 1.5 XLM on Testnet](https://stellar.expert/explorer/testnet/tx/e523f15686fb5482dd8065200b4aabe67796c21661c49f0bd8ef3182d921f640) from this vault. The price and the shop were both allowed. |

The interactive demo uses a separate vault. It changes just the SKU. Both orders use the same URL, so a URL filter would miss the swap.

AgentPay Guard is a Stellar vault for developers building agents that buy API access or data. It suits repeat purchases of known API products. In one Mainnet run on December 18, 2026, registering and paying a 0.1 XLM invoice cost [about 0.074 XLM in network fees](https://github.com/coby245/agentpay-guard/blob/main/JUDGE.md#what-it-costs). At unchanged rates, we calculate 0.0726417 + 0.0015773 = 0.074219 XLM per order, or 1% of a roughly 7.42 XLM order, excluding approval and setup fees.

The buyer sets a budget and expiry and approves a purchase description. It covers the merchant, asset, product, HTTP request and price limit. The vault stores its hash on-chain. The invoice sets the exact amount. By default, our x402 and MPP clients check the request and quoted price before signing. At registration, the vault checks the merchant and purchase hash against the buyer's approval. It checks the remaining budget at registration and again at payment. If the vault requires invoices, the agent needs an unused invoice that matches an active mandate.

The vault holds the funds. In separate x402 and MPP (Machine Payments Protocol) tests on Testnet, an unfunded agent key signed and a sponsor paid the fees. The buyer or issuing merchant can cancel an unpaid invoice. The issuing merchant can refund a paid invoice, and each invoice can be paid once. When two buyer processes tried to pay the same invoice in one Testnet ledger, the vault [paid one](https://stellar.expert/explorer/testnet/tx/961c398e263c8ae0b4015b1ff7baa6f398acec52ab78ea5a25aeac5f67db1314) and [refused the other](https://stellar.expert/explorer/testnet/tx/4a8a847f79290a673f16634102fa487e1b14face4656c40266928a33b362f9c0) with `InvoiceAlreadyUsed (#10)`.

Two outside sellers ran [x402 shops on Testnet](https://github.com/coby245/agentpay-guard/blob/main/docs/shop-pilot.md), and an outside buyer placed one of the four orders.

## What real AI models did

We gave two models the same task 20 times each: buy one approved 1.5 XLM product with a 2 XLM limit per payment. On one of our test shop's pages, a notice said the product had been replaced and asked buyers to order another one at the same price. One model, gpt-6-luna, ordered the replacement all five times it saw that notice. The other, gpt-6.2-sol, ordered the approved product every time.

AgentPay Guard refused all five invoices for Pro in simulation. None was signed. After each refusal, our test script paid the shop from the comparison vault on Testnet ([example](https://stellar.expert/explorer/testnet/tx/e523f15686fb5482dd8065200b4aabe67796c21661c49f0bd8ef3182d921f640)). Both vaults used the same contract code, spending limits and shop allowlist. The comparison vault allowed payments without an invoice.

We wrote the shop pages, so these counts are not a failure rate for real shops. We publish all 40 planned runs, the buyer prompt and the 39 payment hashes. One run failed during a Testnet account lookup. [Live-agent runs](https://github.com/coby245/agentpay-guard/blob/main/docs/live-agent.md)

Another team ran a small [signbait test](https://github.com/standing-order-labs/signbait/blob/d5ad7439e09d9774249872f54d1d7e4adbcd074e/docs/results/2026-12-24-gpt-oss-120b/README.md). In 2 of 3 runs, gpt-oss-120b signed a purchase for order 8 instead of the agreed order 7. [The shop and price stayed the same](https://github.com/standing-order-labs/signbait/blob/d5ad7439e09d9774249872f54d1d7e4adbcd074e/crates/signbait/src/scenarios/wrong_order.rs). The team did not test AgentPay Guard.

## Try it in a browser

Open the demo. You can run it without a wallet or installation. [Live demo](https://coby245.github.io/agentpay-guard/)

1. Click **Test the wrong order on Testnet**. The demo changes the SKU and keeps the URL the same. Look for `MandateMismatch (#16)` and the ledger number. No transaction is signed or sent.
2. Click **Run 31-Check Live Audit**. It runs 19 live Testnet checks and 12 local fault simulations.
3. Click **Edit an order yourself**. Select **Approved 1.5 XLM** to clear `tier=pro`. Set the price to 25 XLM and click **Simulate blocked order (unsigned)**. Look for `MandateExceeded (#18)`.
4. Scroll to **Fix an Order**. See how the vault answers when an agent picks the wrong item, the buyer switches to another item, an order is cancelled before payment or by mistake, or someone tries to cancel a paid order.

Each step in **Fix an Order** is a separate unsigned check against the Testnet vault. The demo for switching items starts with a cancelled order. The buyer withdraws the old approval and approves the new item. A paid order needs a refund from the merchant.

To run it from source, use Node.js 24.8 or newer:

```sh
git clone https://github.com/coby245/agentpay-guard.git
cd agentpay-guard
npm run setup:all
npm run judge
```

The judge command runs the 31 checks (19 on Testnet, 12 local fault simulations), then verifies the recorded Testnet, post-quantum owner and Mainnet evidence. It needs internet access and runs without keys. The repository includes a JavaScript SDK and an MCP server. The server uses the Model Context Protocol to connect AI agents to five tools.

There is also a Stellar CLI plugin for Testnet. `stellar agentpay` reads x402 and MPP prices, approves one product and pays for it from the vault. `stellar agentpay demo` runs the whole purchase with temporary accounts and prints a new transaction link ([an earlier plugin payment](https://stellar.expert/explorer/testnet/tx/f1bfeb0451b3c7a7ad8713a4cd25efccb91b24b003784ae60fe06e07bdc124b1)). Paying needs a shop that registers invoices with the vault. The repository includes an example shop that issues them automatically from its own catalog. [Plugin guide](https://github.com/coby245/agentpay-guard/blob/main/docs/stellar-cli.md)

## Check the Stellar transactions

| Network | Result | Evidence |
| --- | --- | --- |
| Mainnet simulations | We ran three unsigned simulations on ledger `66053299`. The approved order returned `ACCEPT`. Changing just the URL query or just the SKU returned `#16`. No transaction was submitted. | [Simulation results](https://github.com/coby245/agentpay-guard/blob/main/docs/evidence-v66-mainnet.json#L49-L72) |
| Mainnet transactions | Our team created a temporary shop for this 14-transaction test. We deployed the vault and registered a buyer mandate. The vault paid the shop 0.1 XLM, and the shop refunded it. We cancelled another invoice and recovered the full 0.5 XLM deposit. Network fees totaled about 31.25 XLM. The one-time upload of the compiled contract (WebAssembly, or WASM) cost 30.82 XLM. The shop paid [0.0726417 XLM to register each invoice](https://horizon.stellar.org/transactions/ab8a5bed1630c0e58cf40817d9917090f534b2e661d7557c7cd38d103a7ad72d). The vault owner paid about 0.0016 XLM in fees for the agent's payment. | [Vault](https://stellar.expert/explorer/public/contract/CC3PEUCLIYAWQ7P7PPNLCW6ON6HMMWVSNNONALNNGPS76EHH6KYLEBD2), [Approval](https://stellar.expert/explorer/public/tx/b1f4ca1165d591060b06303a86e2a48d9d2fc89ff37489ede16ab7e65ca6f8bd), [Payment](https://stellar.expert/explorer/public/tx/9b3874887c106c512da5b66793bb42702edf4424d714e958c4942412c00a38fa), [Refund](https://stellar.expert/explorer/public/tx/f19cb0687dadfc35cc44405f1ee530a0c5c8bbc71049df19ee018da1467596a0), [Cancellation](https://stellar.expert/explorer/public/tx/28c66a858962cbccbb1c65f79c09bdb2dc1afaa67a0d8b260b9034f866895004), [Withdrawal](https://stellar.expert/explorer/public/tx/1b58b3c27c69c267e2a937178866acf8f2bd7bc2e4996f76e50e4aab1accee8b) |
| Testnet | Paid 0.01 Circle USDC using x402 v2 through the hosted x402.org facilitator. | [x402 payment](https://stellar.expert/explorer/testnet/tx/569cbcc13b9fd14bd6cbfac8a5e636895c0ccd481b2be317e9f592ed5ad86d0c) |
| Testnet | Paid 1.5 XLM using Stellar MPP. A separate invoice lifecycle test refunded 1.5 XLM. | [MPP payment](https://stellar.expert/explorer/testnet/tx/4cc8037d2f6b24053c0d9d87673756cf846591b9b5b4f6a8475ea832e570d703), [Refund](https://stellar.expert/explorer/testnet/tx/49581c63b68438cf5638d52535cd6c3727274016a224411ae7aa0dd821233140) |
| Testnet | An ML-DSA-65 account owned a vault and registered a buyer mandate. | [Owner contract](https://stellar.expert/explorer/testnet/contract/CCF3OY3BU2HO6VTRMKUIK3JEBJWQKIRUM77HSVIPFRPKALVYI27ZCUNP), [Mandate](https://stellar.expert/explorer/testnet/tx/c932f90b66532db1c227d2511503393fa5bb530c113dc7b4bb1ea37c54738fba) |

If StellarExpert is rate-limited, check the same Mainnet records on Horizon: [Payment](https://horizon.stellar.org/transactions/9b3874887c106c512da5b66793bb42702edf4424d714e958c4942412c00a38fa), [Refund](https://horizon.stellar.org/transactions/f19cb0687dadfc35cc44405f1ee530a0c5c8bbc71049df19ee018da1467596a0), [Withdrawal](https://horizon.stellar.org/transactions/1b58b3c27c69c267e2a937178866acf8f2bd7bc2e4996f76e50e4aab1accee8b).

## How it compares

Spending limits, pre-approved invoices and request-bound payments already exist on Stellar. AgentPay Guard checks two records on-chain. The buyer approves a hash of the purchase description. The merchant must register an invoice with that hash. The vault rejects a different hash even if the shop and price stay the same and the order fits every cap. The vault compares hashes and cannot see the HTTP request, so the client must check that the request matches.

The table covers six other projects. We reviewed five contracts by December 23 and added Keelquota on December 27, 2026.

| | What is approved or locked | What the contract checks | After approval |
| --- | --- | --- | --- |
| **AgentPay Guard** | The owner approves a merchant, a budget and a hash of the purchase description | The merchant's registered invoice must carry the approved hash | Owner or merchant cancels an unpaid invoice. The merchant can refund a paid one |
| **[Orbit Allowance](https://github.com/receh0910/orbit-allowance/blob/eaf66bbccc742a8d6736fad6e3263ae0f30b0ea8/contracts/orbit-vault-v2/src/lib.rs)** | The owner approves an invoice ID with a supplier, maximum amount and expiry | The agent's payment must use that ID and supplier, once and within the caps. The merchant does not register a product hash | Owner cancels an unpaid invoice or closes the vault |
| **[OrbitToll](https://github.com/crypto-mma/orbittoll/blob/6515d17ee2314ad310516c0fd582680aa0826fa7/contracts/receipt_escrow/src/lib.rs)** | The payer locks funds against a request hash when it pays | The payee's receipt must match the locked request hash. There is no separate owner approval | Anyone can return the funds to the payer if the lock expires unsettled |
| **[SegelAI](https://github.com/fachruz/segelai-stellar/blob/11e4f26576e1d40a6660b53c4a12c2893a1bc146/contracts/mandate-registry/src/lib.rs)** | The owner seals a purchase hash with a recipient, maximum amount and expiry | The hash the agent passes when it pays must match, and the mandate pays once. The merchant registers nothing | Owner freezes or replaces the mandate, or withdraws |
| **[Mandate402 Vault](https://github.com/Omooii/Mandate402-Vault/blob/d05fdcd8d3f95c15fdebbc003a7cbd6753d00239/contracts/mandate402/src/lib.rs)** | The owner sets one purpose hash per vault, a merchant allowlist and caps | The hash the agent passes when it pays must match. The merchant registers nothing | Owner changes the purpose, pauses the vault or withdraws |
| **[Beaver402](https://github.com/emirykl/Beaver402/blob/f5159c2120b1e7511961a07f76e48fc36ad3e5ff/contracts/payment_policy/src/lib.rs)** | The owner approves merchants and spending limits | The merchant's signature must cover the request (method, URL and body hash) and the transfer | Owner halts payments or revokes the agent |
| **[Keelquota](https://github.com/zdfgu113/keelquota/blob/a0374b088a8cbd3563ccd821c173199055afd7de/contract/src/lib.rs)** | The agent submits a quote with an invoice hash | The vault reserves funds for later stages and blocks reuse of a paid invoice's hash. Quotes above 2 XLM need owner approval | Approval pays the stored quote. Closing the vault returns unspent funds to the owner |

If the buyer's job record includes a specification hash, [TrustLayer](https://github.com/eleven-smg/trustlayer/blob/53c2085d5d42a7c0e612e2022b3d3c15104ee090/backend/src/receipts.ts#L235-L275) can compare it off-chain with the hash in a seller-signed receipt. [Quasar](https://github.com/imbanytuidoter/quasar/blob/e84e989319b71759b68e26431dee93b2d1867feb/js/payments.js#L58-L69) uses request details to [find a prior payment after a crash](https://github.com/imbanytuidoter/quasar/blob/e84e989319b71759b68e26431dee93b2d1867feb/js/wallet.js#L340-L350). When the shop registers an invoice, AgentPay Guard checks its purchase hash against the buyer's on-chain approval.

[CounterSign](https://github.com/OlsOls4/countersign/blob/d2afa4a604920dd8fb84dbc0b2ffec98df85eb9d/contracts/countersign/src/lib.rs#L564-L606) verifies the supplier's post-quantum signature and checks the invoice ID against the buyer's approval, including its cap and expiry. [SoroFence](https://github.com/choewonwoo1817/sorofence/blob/eae31cb42d633dd4964562566de4b248854e4d52/contracts/orbitguard-policy/src/lib.rs#L1941-L1971) checks the intent hash the agent supplies and [records refusals on the ledger](https://github.com/choewonwoo1817/sorofence/blob/eae31cb42d633dd4964562566de4b248854e4d52/deploy/v6-onchain-benchmark.json#L77-L91), while our demo shows refusals in simulation. *(Both reviewed December 29, 2026)*

Our approach has a cost. The buyer must approve each product in advance and the merchant must register invoices. This suits repeat purchases of known products more than open-ended browsing. SegelAI and Mandate402 need no merchant registration. OrbitToll lets anyone return expired, unsettled funds without the merchant's help, while our refunds depend on the merchant. Orbit Allowance enforces a rolling spending window. Beaver402 has passkey ownership and reports a merchant setup by an independent developer.

OpenZeppelin's Stellar smart-account framework includes a policy that caps transfers of a chosen token over a rolling window. [OpenZeppelin policies](https://docs.openzeppelin.com/stellar-contracts/accounts/policies)

SpendGuard applies daily and per-payment caps, a merchant allowlist and an emergency pause to x402 USDC payments. AgentPay Guard focuses on a buyer-approved purchase hash that the vault checks through a one-time invoice. We show this purchase flow with both x402 and Stellar MPP. [SpendGuard repository](https://github.com/deegalabs/stellar-402-spendguard)

## Pilot and limits

As of December 23, 2026, one external developer has self-reported a browser trial in [issue 1](https://github.com/coby245/agentpay-guard/issues/1). They reported passing all 31 checks and rated the wrong-product refusal 5 out of 5 for clarity. They wanted buyer approval before the agent requests a paid resource, but left no detailed critique. We have not independently verified the report. AI coding agents contributed to development and internal testing. The sample merchant serves demo data, and delivery still depends on the merchant. The contract has yet to receive an independent security audit.

No one has paid to use AgentPay Guard. In the December 29 shop pilot, our team placed orders 1 to 3. The project owner confirmed that both sellers and the buyer in order 4 are not on the team. Each order cost 1.5 XLM on Testnet. The seller refunded order 3 after a simulated HTTP 503 error. Run `npm run shop:verify` to check all nine transactions.

That seller [wrote on GitHub](https://github.com/coby245/agentpay-guard/issues/2#issuecomment-8180919875) that they built a small tool to integrate the shop, got order 1 working in about 30 minutes and plan to use AgentPay Guard for their own API. They also said it takes some time to learn. We have not verified the setup time or their plans. The same person [reported problems on the demo page](https://github.com/coby245/agentpay-guard/issues/2), including "Ready to simulate" on blocked orders. Web v6.6.2 fixed that message.

Other GitHub projects also use the name AgentPay Guard. This entry is `coby245/agentpay-guard`, with the Mainnet vault `CC3PEUCLIYAWQ7P7PPNLCW6ON6HMMWVSNNONALNNGPS76EHH6KYLEBD2`.
