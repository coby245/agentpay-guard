# AgentPay Guard | Submission draft

**Tagline:** Give your AI agent a purchase order, not a wallet.

| DoraHacks field | Value |
| --- | --- |
| Repository | [GitHub](https://github.com/coby245/agentpay-guard) |
| Live demo | [AgentPay Guard](https://coby245.github.io/agentpay-guard/) |
| Demo video (2m30s) | [Mainnet demo](https://youtu.be/-HMRNQEO0p8) |
| Mainnet contract | `CC3PEUCLIYAWQ7P7PPNLCW6ON6HMMWVSNNONALNNGPS76EHH6KYLEBD2` |

Paste the project description below into DoraHacks.

---

## Give AI agents a purchase order

AgentPay Guard is a Stellar vault for developers building agents that buy API access or data. A spending cap can allow a 1.5 XLM payment even if the agent asks for the wrong product tier. In our demo, changing the query to `?tier=pro` changes the order while the price stays at 1.5 XLM.

The buyer chooses the product before the agent spends. They set a budget and expiry and approve a purchase description. The vault stores its hash on-chain. The description covers the merchant, asset, product and HTTP request. The payment client checks the request before signing. On-chain, the vault checks the merchant and purchase hash when an invoice is registered. At payment it requires a matching, unused invoice and an active mandate with enough budget.

The vault holds the funds. In the recorded x402 and MPP Testnet payments, the agent signed with an unfunded key and a sponsor paid network fees. The buyer or issuing merchant can cancel an unpaid invoice. The issuing merchant can refund a paid invoice, and each invoice can be paid only once.

## Try it in a browser

Open the demo. You can run it without a wallet or installation. [Live demo](https://coby245.github.io/agentpay-guard/)

1. Click **Run 31-Check Live Audit**. It runs 19 live Testnet checks and 12 local fault simulations.
2. In the **Tamper Ticket**, choose **Query ?tier=pro**. The price stays at 1.5 XLM.
3. Click **Simulate Order on Stellar Testnet**. The unsigned contract simulation returns `MandateMismatch (#16)`.
4. Scroll to **Fix an Order**. See how the vault answers when an agent picks the wrong item, the buyer switches to another item, or an order is cancelled before payment, after payment or by mistake.

Each step in **Fix an Order** is a separate unsigned check against the Testnet vault. Switching items takes two buyer approvals: withdraw the old item and approve the new one. A paid order needs a refund from the merchant.

To run it from source, use Node.js 24.8 or newer:

```sh
git clone https://github.com/coby245/agentpay-guard.git
cd agentpay-guard
npm run setup:all
npm run judge
```

The judge command runs the 31 checks (19 on Testnet, 12 local models), then verifies the recorded Testnet, post-quantum owner and Mainnet evidence. It needs internet access and runs without keys. The repository includes a JavaScript SDK and an MCP server with five tools.

## Check the Stellar transactions

| Network | Result | Evidence |
| --- | --- | --- |
| Mainnet | The 14-transaction run deployed the vault, registered a buyer mandate, paid and refunded one invoice, and cancelled another. The full 0.5 XLM deposit was recovered. The run incurred about 31.25 XLM in network fees, mostly from the one-time WASM upload (30.82 XLM). The agent payment itself cost about 0.0016 XLM. | [Vault](https://stellar.expert/explorer/public/contract/CC3PEUCLIYAWQ7P7PPNLCW6ON6HMMWVSNNONALNNGPS76EHH6KYLEBD2), [Approval](https://stellar.expert/explorer/public/tx/b1f4ca1165d591060b06303a86e2a48d9d2fc89ff37489ede16ab7e65ca6f8bd), [Payment](https://stellar.expert/explorer/public/tx/9b3874887c106c512da5b66793bb42702edf4424d714e958c4942412c00a38fa), [Refund](https://stellar.expert/explorer/public/tx/f19cb0687dadfc35cc44405f1ee530a0c5c8bbc71049df19ee018da1467596a0), [Cancellation](https://stellar.expert/explorer/public/tx/28c66a858962cbccbb1c65f79c09bdb2dc1afaa67a0d8b260b9034f866895004), [Withdrawal](https://stellar.expert/explorer/public/tx/1b58b3c27c69c267e2a937178866acf8f2bd7bc2e4996f76e50e4aab1accee8b) |
| Testnet | Paid 0.01 Circle USDC using x402 v2 through the hosted x402.org facilitator. | [x402 payment](https://stellar.expert/explorer/testnet/tx/569cbcc13b9fd14bd6cbfac8a5e636895c0ccd481b2be317e9f592ed5ad86d0c) |
| Testnet | Paid 1.5 XLM using Stellar MPP. A separate invoice lifecycle test refunded 1.5 XLM. | [MPP payment](https://stellar.expert/explorer/testnet/tx/4cc8037d2f6b24053c0d9d87673756cf846591b9b5b4f6a8475ea832e570d703), [Refund](https://stellar.expert/explorer/testnet/tx/49581c63b68438cf5638d52535cd6c3727274016a224411ae7aa0dd821233140) |
| Testnet | An ML-DSA-65 account owned a vault and registered a buyer mandate. | [Owner contract](https://stellar.expert/explorer/testnet/contract/CCF3OY3BU2HO6VTRMKUIK3JEBJWQKIRUM77HSVIPFRPKALVYI27ZCUNP), [Mandate](https://stellar.expert/explorer/testnet/tx/c932f90b66532db1c227d2511503393fa5bb530c113dc7b4bb1ea37c54738fba) |

If StellarExpert is rate-limited, check the same Mainnet records on Horizon: [Payment](https://horizon.stellar.org/transactions/9b3874887c106c512da5b66793bb42702edf4424d714e958c4942412c00a38fa), [Refund](https://horizon.stellar.org/transactions/f19cb0687dadfc35cc44405f1ee530a0c5c8bbc71049df19ee018da1467596a0), [Withdrawal](https://horizon.stellar.org/transactions/1b58b3c27c69c267e2a937178866acf8f2bd7bc2e4996f76e50e4aab1accee8b).

## How it compares

Spending limits and request-bound payments already exist on Stellar. AgentPay Guard adds a buyer's approval of a specific product, stored on-chain before the agent spends. An invoice for another product at the same merchant and price is refused, even when it fits every cap. The vault compares hashes and cannot see the HTTP request, so the client must check that the request matches.

**Beaver402** is the closest project we reviewed. Its smart account checks a merchant signature over the exact HTTP request and transfer. That proves the agent and merchant agreed on the request. Its owner approves merchants and limits, and the reviewed contract has no owner-approved product. [Beaver402 contract](https://github.com/emirykl/Beaver402/blob/f5159c2120b1e7511961a07f76e48fc36ad3e5ff/contracts/payment_policy/src/lib.rs)

| | Beaver402 | AgentPay Guard |
| --- | --- | --- |
| Owner approves | Merchants and spending limits | Merchants, limits and a hash of each product request |
| Contract checks the request against | The merchant's signed challenge | The buyer's stored mandate, through a merchant-registered invoice |
| After approval | Owner can halt payments or revoke the agent | Owner can also cancel one unpaid invoice, and the merchant can refund a paid one on-chain |

Our approach has a cost: the buyer must approve each product first, so it suits repeat purchases of known products more than open-ended browsing. Beaver402 also has passkey ownership and reports a merchant setup by an independent developer. We have neither.

OpenZeppelin's Stellar smart-account framework includes a policy that caps transfers of a chosen token over a rolling window. [OpenZeppelin policies](https://docs.openzeppelin.com/stellar-contracts/accounts/policies)

SpendGuard applies daily and per-payment caps, a merchant allowlist and an emergency pause to x402 USDC payments. AgentPay Guard focuses on a buyer-approved purchase hash that the vault checks through a one-time invoice. We show this purchase flow with both x402 and Stellar MPP. [SpendGuard repository](https://github.com/deegalabs/stellar-402-spendguard)

## Pilot and limits

As of December 18, 2026, the project had recorded zero external developer pilots. AI coding agents contributed to development and internal testing. The sample merchant serves demo data, and delivery still depends on the merchant. The contract has yet to receive an independent security audit.
