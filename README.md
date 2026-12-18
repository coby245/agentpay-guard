# AgentPay Guard v6.6 · Live Developer Pilot & Testnet Verifier

Zero-install browser audit terminal and 60-second developer pilot trial for **AgentPay Guard** on Stellar Soroban (Protocol 30).

- **▶ Watch 2m30s Mainnet & Prompt-Injection Demo Video (YouTube):** https://youtu.be/-HMRNQEO0p8
- **Live Web Terminal & 60s Browser Pilot:** https://coby245.github.io/agentpay-guard/
- **Download Standalone 1-File Verifier:** https://coby245.github.io/agentpay-guard/AgentPay-Guard-v6.6.html
- **RFC 9457 Problem Details Registry:** https://coby245.github.io/agentpay-guard/problems/
- **Submit 60s Developer Pilot Feedback:** [Open Pilot Feedback Form](https://github.com/coby245/agentpay-guard/issues/new?template=developer-pilot-feedback.yml)

## 60-Second External Developer Trial (No Wallet or Setup Required)

1. Open **https://coby245.github.io/agentpay-guard/** in Chrome, Edge, or mobile browser and click **60s Browser Pilot** in the top bar to jump to the Guided Developer Pilot card.
2. Check **"Allow private research analysis of this report"** (and **"I am an external human developer"** if you are outside the project team), then click **▶ Run 3 Live Pilot Checks** directly against Stellar Testnet RPC.
3. Select your four multiple-choice observations, then click **Copy Pilot JSON** (to send privately via Discord/DM) or **Submit via GitHub Issue ↗** (to post a public GitHub Issue with your `agentpay-guard/pilot-session@1` JSON pre-filled). *(You can also click **▶ Run 31-Check Live Audit** at the top for the full 31-check scorecard.)*

## Public Stellar Mainnet & Testnet Deployments (`liveUntilLedgerSeq ≥ 7.55M` Testnet / `≥ 68.12M` Mainnet)

- **Stellar Public Mainnet Smart-Account Vault (Protocol 30, 14 Recorded Mainnet Txs @ Ledgers `66,053,289–66,053,312`):** [`CC3PEUCLIYAWQ7P7PPNLCW6ON6HMMWVSNNONALNNGPS76EHH6KYLEBD2`](https://stellar.expert/explorer/public/contract/CC3PEUCLIYAWQ7P7PPNLCW6ON6HMMWVSNNONALNNGPS76EHH6KYLEBD2) · [0-XLM Agent CAP-71 Spend ↗](https://stellar.expert/explorer/public/tx/9b3874887c106c512da5b66793bb42702edf4424d714e958c4942412c00a38fa)
- **Flagship XLM Smart-Account Vault (Testnet):** [`CAFAXY4KCV6KXLEMDQ2B7AY62SY4ZGW7ANBHS3NA42HFDYUXL4RI5ZC4`](https://stellar.expert/explorer/testnet/contract/CAFAXY4KCV6KXLEMDQ2B7AY62SY4ZGW7ANBHS3NA42HFDYUXL4RI5ZC4)
- **Circle Testnet USDC (`x402 v2`) Smart-Account Vault:** [`CA7BE5CFSKLIS72TSY4QMGOZCU275Z64BQSERZGJVOY2WQDK722GKZJ5`](https://stellar.expert/explorer/testnet/contract/CA7BE5CFSKLIS72TSY4QMGOZCU275Z64BQSERZGJVOY2WQDK722GKZJ5)
- **Stellar MPP (`WWW-Authenticate: Payment`) Smart-Account Vault:** [`CCXAMQLQKVX3GF4EPEENTDGU47BLP5EZ4YN3K5W7GG3Q27GBTSPHTPO6`](https://stellar.expert/explorer/testnet/contract/CCXAMQLQKVX3GF4EPEENTDGU47BLP5EZ4YN3K5W7GG3Q27GBTSPHTPO6)
- **CAP-0087 (`ML-DSA-65`) Post-Quantum Cold Owner Smart Account:** [`CCF3OY3BU2HO6VTRMKUIK3JEBJWQKIRUM77HSVIPFRPKALVYI27ZCUNP`](https://stellar.expert/explorer/testnet/contract/CCF3OY3BU2HO6VTRMKUIK3JEBJWQKIRUM77HSVIPFRPKALVYI27ZCUNP)
- **PQ-Governed Unmodified Vault (`28,638`B):** [`CDKVJTJ6CZ7MQ7J2K3MBV7BMHBM4H56KUJSCGD5MDVK7ATRLE33N3XJF`](https://stellar.expert/explorer/testnet/contract/CDKVJTJ6CZ7MQ7J2K3MBV7BMHBM4H56KUJSCGD5MDVK7ATRLE33N3XJF)
- **Pinned On-Chain Vault WASM SHA-256 (`28,638` bytes):** `11843f097042ea78de56fba3d76a2b0386a3bdf4687e67fa37636184c0712aba`

> **Pilot Preview Notice:** During the pre-submission developer pilot window, this public `main` branch hosts the compiled zero-backend browser verifier, RFC 9457 problem registry, and issue tracker. The full open-source Soroban Protocol 30 workspace, SDK, MCP server, and automated test suite publish to this repository ahead of the Stellar Hacks: Full Orbit submission close (`Dec 29, 2026`). External human pilot participants recorded so far: **0**.

## License

MIT — see [`LICENSE`](LICENSE).
