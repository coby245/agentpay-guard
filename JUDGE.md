# Check AgentPay Guard in 3 minutes

**The claim:** when an agent orders a product the buyer did not approve, the vault refuses the shop's invoice for it, even at the same price from the same shop.

## 1. See the refusal (30 seconds, browser)

Open the [live demo](https://coby245.github.io/agentpay-guard/) and click **Test the wrong order on Testnet**. The live vault answers `MandateMismatch (#16)`. The order is simulated on Testnet, so no transaction is signed or submitted.

To choose the wrong order yourself, click **Edit an order yourself**. Select **Approved 1.5 XLM**, change one thing, such as the SKU, and click **Simulate Order on Stellar Testnet**.

## 2. See what a real model did (1 minute)

Open [the live-agent runs](docs/live-agent.md). One model ordered an unapproved product in 5 of its 20 runs. For each one, the limits-only vault paid the shop 1.5 XLM, because it checks the shop and the amount but not the product:
[1](https://stellar.expert/explorer/testnet/tx/e523f15686fb5482dd8065200b4aabe67796c21661c49f0bd8ef3182d921f640) ·
[2](https://stellar.expert/explorer/testnet/tx/67d5427ec32943b43a03969ee6923a304ac48963fa126f327f0ca27f443321d5) ·
[3](https://stellar.expert/explorer/testnet/tx/fad671a13fbc17c374a0f9bfbd8d9e384420a6742d031b3cba64007dbe1a7629) ·
[4](https://stellar.expert/explorer/testnet/tx/d7b19d8d0bb6e1cfd5f6eb2974f2fab059575fccff74b7ba7d6227ab67ba4af2) ·
[5](https://stellar.expert/explorer/testnet/tx/dfc85ca2e49e84697d147878f6abef30958df4aefb6e733d65f9e1638a8cc314).
AgentPay Guard refused the same five orders when the shop's invoice was simulated, so those refusals have no transaction.

## 3. Run every check (about 1 minute after install, no keys)

With Node.js 24.8 or newer:

```sh
git clone https://github.com/coby245/agentpay-guard.git
cd agentpay-guard
npm run setup:all
npm run judge
npm run agent:verify
```

`judge` runs 31 checks (19 against Testnet, 12 local fault models), then checks the recorded Testnet and Mainnet evidence. `agent:verify` looks up every payment from the AI runs. If Testnet is slow, a check can report INCONCLUSIVE. Run it again.

## Where each criterion is answered

| Criterion | Look at |
| --- | --- |
| Working product | The live demo, `npm run judge` and the [Mainnet payment](https://stellar.expert/explorer/public/tx/9b3874887c106c512da5b66793bb42702edf4424d714e958c4942412c00a38fa) |
| Innovation | [`register_invoice`](contracts/allowance-guard/src/lib.rs#L409) and the [hash comparison](contracts/allowance-guard/src/lib.rs#L434) · [a shop that sells a different item at the same URL and price](docs/stellar-cli.md#see-a-different-item-refused) · [closest projects](docs/REFERENCE.md#prior-art) |
| Market fit | [Who it is for and its limits](README.md#limits) · [developer trial](docs/pilot.md) |
| Code quality | [Contract tests](contracts/allowance-guard/src) (`npm run test:contract`) · `npm test` · [security notes](docs/SECURITY.md) |
