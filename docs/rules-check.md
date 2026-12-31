# Rules check — Stellar Hacks: Full Orbit

> Notes from December 16, 2026, kept as a record. The deadline has since been extended.
> On December 31, 2026, the [official page](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail) showed `2027/01/02 00:00`,
> and the [rules](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/rules) gave a submission period of December 14, 2026 to January 1, 2027.

## OFFICIAL rules (DoraHacks Details + RULES, re-read directly 2026-12-16)

Correction note: an earlier same-day reading of this page recorded the
rubric backwards (5×20%, video required). The text below is the corrected
reading, cross-checked against the official pages; GPT Pro review caught it.

- **Vietnam is NOT excluded** — eligible to participate.
- **Deadline shown on December 16 (later extended): 29 Dec 2026 20:00 UTC = 30 Dec 2026, 03:00 Vietnam time.**
- **Judging (100 pts): Working product 30 · Innovation 25 · Market fit 25 ·
  Code quality 20.** "What actually runs counts for more than what's claimed,
  and only work done during the hackathon is scored."
- **Demo video is optional** (no length limit stated). We ship one anyway.
- **Submission must include:** public repo with a clear README (what it does,
  who for, how to run); something running on Stellar testnet/mainnet with
  contract IDs or tx hashes for verification; clear run instructions or a
  live link. "No required theme, no required tech" — frontend and
  Soroban/smart wallet are not mandatory (we ship both anyway).
- **Submission status:** Soroban Protocol 30 Smart-Account Vaults deployed and verified byte-for-byte against pinned 28,638-byte WASM (`11843f097042ea78de56fba3d76a2b0386a3bdf4687e67fa37636184c0712aba`) across **Stellar Public Mainnet** ([`CC3PEUCLIYAWQ7P7PPNLCW6ON6HMMWVSNNONALNNGPS76EHH6KYLEBD2`](https://stellar.expert/explorer/public/contract/CC3PEUCLIYAWQ7P7PPNLCW6ON6HMMWVSNNONALNNGPS76EHH6KYLEBD2), 14 live Mainnet transactions, `docs/evidence-v66-mainnet.json`) and **Stellar Testnet** (Flagship XLM Vault `CAFAXY4KCV6KXLEMDQ2B7AY62SY4ZGW7ANBHS3NA42HFDYUXL4RI5ZC4`, Circle USDC Vault `CA7BE5CFSKLIS72TSY4QMGOZCU275Z64BQSERZGJVOY2WQDK722GKZJ5`, MPP Vault `CCXAMQLQKVX3GF4EPEENTDGU47BLP5EZ4YN3K5W7GG3Q27GBTSPHTPO6`, and CAP-0087 `ML-DSA-65` Post-Quantum Owner `CCF3OY3BU2HO6VTRMKUIK3JEBJWQKIRUM77HSVIPFRPKALVYI27ZCUNP` -> Vault `CDKVJTJ6CZ7MQ7J2K3MBV7BMHBM4H56KUJSCGD5MDVK7ATRLE33N3XJF`); see `docs/evidence-v64-flagship.json`, `docs/evidence-v66-pq.json`, `docs/evidence-v66-mainnet.json`, and `BUILD_LOG.md`.

---

## Stellar Hacks (mirror findings, 2026-12-16 morning — superseded above where different): Full Orbit (DoraHacks, sponsored by Stellar Development Foundation)

| Item | Finding | Sources |
|---|---|---|
| Theme | Open theme — anything that runs on Stellar (payments, DeFi, AI agents, ZK, dev tooling). Agent payments (x402/MPP) explicitly named as a direction. | MoonHub mirror, Hack123, Rise In |
| Submissions open | 14 Dec 2026, 16:00 UTC | Lumen Loop, MoonHub |
| **Deadline on December 16 (later extended)** | **29 Dec 2026, 20:00 UTC** (= 30 Dec 03:00 Vietnam time) | Lumen Loop, MoonHub, Hack123 |
| Prize pool | $10,000 paid in XLM to top 10: $3,000 / $2,000 / $1,250 / $1,000 / $750 / $400×5. XLM at market rate on payment day; one prize per project; if fewer than 10 eligible projects, remaining prizes not awarded. | DevGrants Daily, MoonHub |
| Repo requirement | Public open-source repo (GitHub/GitLab/Bitbucket) with full source + clear README (what it does, who for, how to run). Honest WIP preferred over polished mystery. | MoonHub/HackathonRadar mirror of official text |
| Deployment requirement | Something running on Stellar **testnet or mainnet**; include contract IDs or transaction hashes for verification. Clear run instructions — judges clone and run it; env vars listed without secrets. | MoonHub mirror, Lumen Loop |
| Judging | Working product 30 · Innovation 25 · Market fit 25 · Code quality 20 (confirmed on official pages, see top). Only work done during the hackathon is scored. | Official Details/RULES + mirrors |
| Demo video | Optional (official Details + RULES). | Official pages |
| Ownership | Entrants keep their project and choose its licence (we use MIT). | DevGrants Daily |
| Eligibility | ⚠️ Mirrors say "online and worldwide", "individuals and teams aged 18+ and of legal age where they live". No source found excluding Vietnam, but the official excluded-countries list (sanctioned jurisdictions etc.) could not be read directly — **verify on the official rules page before submitting**. | Hack123, DevGrants Daily |
| Winner verification / payout | ⚠️ Per DevGrants Daily's summary of the official rules: the payee passes an ID + selfie check via Didit and sends a W-9 or **W-8BEN** (non-US) tax form within 14 days. Payout in XLM. Verify exact process/deadline on official rules. | DevGrants Daily |
| Support | Telegram group + Stellar Dev Discord linked from official page; team never DMs first asking for keys/seed/payment (scam warning). | MoonHub mirror |

Official pages to re-check in a browser before registering/submitting:
- https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail
- https://dorahacks.io/hackathon/stellar-hacks-full-orbit/rules

Mirror/aggregator sources used:
- https://moonhub.tools/hackathons/stellar-hacks-full-orbit-3e3e1efdf3fc
- https://devgrantsdaily.com/items/2026-12-11-stellar-hacks-full-orbit/
- https://lumenloop.com/events/stellar-hacks-full-orbit
- https://hack123.henryht.sh/en/h/stellar-hacks-full-orbit-2026
- https://www.risein.com/programs/stellar-hacks-full-orbit

## Compliance notes for this project

- All code and Soroban contracts written during the Stellar Hacks: Full Orbit hackathon submission period (started December 16, 2026; the period runs from December 14, 2026 to January 1, 2027).
- MIT open-source license (`LICENSE`).
- External human developer pilot participants: 1, self-reported and not independently verified (`docs/pilot.md`).

## Deployment evidence (2026-12-16)

- Soroban contract `allowance-guard` deployed on Stellar testnet:
  `CAJ4TNUWEYGVUOUNWJBNES4TIYGFD27NDXA5W4LOMHY6DOQVBT6LVF6H`
  (wasm sha256 `e5e6a752d4a68b106f30b07a4312a128f32432f8c30dc076690e91606540b7e8`)
- Deploy txs: upload `37ecb07ca7274cd5d90ea8217b793d63f5ec5fdcc139af64672f526d57ee757d`,
  create `9a070dfc5fa3c7f2d434c4b6f8da61db6e879f7af0d7b4ce526e3a2168cba283`,
  initialize `8ff5c470847277e7cc81841c95a0e9de60fa0c9741b3c90002f4e48ecad1c2c3`,
  add_merchant `eac59083feadf2d31b839b94eed88d16ade8a80547f71b61b8772fa65046e53f`,
  deposit 100 XLM `1eb9b0011b18f8b20fe1604f4cfe884132d4db3d5b81c779e95d2ca22287393e`,
  agent spend 2 XLM `ffbe00f192fd3ac32ef9dadf205aa340acd96058d3a799e81703a262cf8550fb`.
- Live rejections verified via dashboard API: spend 50 XLM → PerTxCapExceeded,
  spend to stranger → MerchantNotAllowed.
