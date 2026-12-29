# x402 shop pilot on Stellar Testnet

On December 29, 2026, a tester from outside the project team ran a shop on their own computer.
The shop sold Amazon US product reports over x402. Our team ran the buyer.
We used Stellar Testnet. No real money changed hands.

| Order | Invoice registration | Payment (UTC) | Result |
| --- | --- | --- | --- |
| 1 | [50ea2ae7](https://stellar.expert/explorer/testnet/tx/50ea2ae70f3739e0d6e0bafcde1e285e07aac0eb1756a2dc34126f619f86775a) | [02:18:56](https://stellar.expert/explorer/testnet/tx/de2c6c482cf9e5bd68b190d070d9a8035582dd2b3111280df9bd38da9f331a02) | Report received, according to our team's buyer log |
| 2 | [a433b986](https://stellar.expert/explorer/testnet/tx/a433b986e324e248df823e2c3334e2085fbdf9e70c416878dbe6bd68a72132ae) | [02:43:26](https://stellar.expert/explorer/testnet/tx/1ba36e2b1c4786cffef83bbf000da2021e1c46565934c79b5df81aa9fbecc482) | Report received, according to our team's buyer log |
| 3 | [fe6c14ee](https://stellar.expert/explorer/testnet/tx/fe6c14ee96f6e1ee6d299a5f393e3c9267e71040595a922dc5ed1e8f178050a8) | [02:51:41](https://stellar.expert/explorer/testnet/tx/04ec950b77644e30075f4d6e9e1fd6c2ecd7d58c2498a5936588668ab7f82646) | Simulated HTTP 503, [full refund at 02:51:51](https://stellar.expert/explorer/testnet/tx/65c4746f3ce26f40c83e8082daf916743ff9e9091bc3b34fbaa418cc88a4119a) |

## What this shows

The shop wallet signed three `register_invoice` calls. All three vaults used the same WASM code.
Each vault paid the shop 1.5 XLM.
For order 3, the seller enabled refund mode in advance. The shop simulated an HTTP 503 error after payment.
The shop wallet signed `refund_invoice` and returned the full 1.5 XLM to the same vault.

The seller's log records **11.366 seconds** from the simulated error to refund confirmation.
Neither log is in this repository, so readers cannot verify report delivery or that interval here.

The ledger close times show **10 seconds** from payment to refund (ledgers 6497808 and 6497810).

Run `npm run shop:verify` with Node.js 24.8 or newer to check the [seven transactions](evidence-shop-pilot.json) against Horizon.
No keys or packages are needed. A mismatch exits with code 1. A network error exits with code 2.

## What the seller said

The seller posted [a comment on GitHub](https://github.com/coby245/agentpay-guard/issues/2#issuecomment-8180919875) the same day and listed the shop wallet used in this pilot.
They wrote a small tool to integrate the shop and used the rest of the system as provided.
They said the first order took about 30 minutes, that it takes some time to learn, and that they plan to use it for their own API.
The same account also reported the demo page problems in [issue 2](https://github.com/coby245/agentpay-guard/issues/2).
This is the seller's own account. We have not verified the setup time or their plans.

## What this does not show

The shop did not pay to use AgentPay Guard. The project owner confirmed that the tester is not on the team. The chain cannot prove who controls a wallet or what the buyer received.
Refunds depend on the seller. The concurrent purchase test was inconclusive.
Two buyer windows tried to order, but the shop logged one invoice request.
