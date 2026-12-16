# Rules check — Stellar Hacks: Full Orbit + Race Updates

## OFFICIAL rules (DoraHacks Details + RULES, re-read directly 2026-12-16)

Correction note: an earlier same-day reading of this page recorded the
rubric backwards (5×20%, video required). The text below is the corrected
reading, cross-checked against the official pages; GPT Pro review caught it.

- **Vietnam is NOT excluded** — eligible to participate.
- **Deadline: 29 Dec 2026 20:00 UTC = 30 Dec 2026, 03:00 Vietnam time.**
- **Judging (100 pts): Working product 30 · Innovation 25 · Market fit 25 ·
  Code quality 20.** "What actually runs counts for more than what's claimed,
  and only work done during the hackathon is scored."
- **Demo video is optional** (no length limit stated). We ship one anyway.
- **Submission must include:** public repo with a clear README (what it does,
  who for, how to run); something running on Stellar testnet/mainnet with
  contract IDs or tx hashes for verification; clear run instructions or a
  live link. "No required theme, no required tech" — frontend and
  Soroban/smart wallet are not mandatory (we ship both anyway).
- Account status 16/12: DoraHacks @cobyfarmer registered for Stellar Hacks;
  GitHub coby245 public repo `agentpay-guard` live with Pages verifier;
  nothing submitted yet. Target: submit early ~27 Dec.
- Compliance: Soroban `allowance-guard` v3 on testnet
  (`CAW4O222CUZUNNJNDYOMVD5E5QFUVDGSQIQEBPE4AE4PFPC53X2OCXBH`) + Circle USDC
  vault; see `deployment.json`, `deployment-usdc.json`, `BUILD_LOG.md`.

---

## Stellar Hacks (mirror findings, 2026-12-16 morning — superseded above where different): Full Orbit (DoraHacks, sponsored by Stellar Development Foundation)

| Item | Finding | Sources |
|---|---|---|
| Theme | Open theme — anything that runs on Stellar (payments, DeFi, AI agents, ZK, dev tooling). Agent payments (x402/MPP) explicitly named as a direction. | MoonHub mirror, Hack123, Rise In |
| Submissions open | 14 Dec 2026, 16:00 UTC | Lumen Loop, MoonHub |
| **Deadline** | **29 Dec 2026, 20:00 UTC** (= 30 Dec 03:00 Vietnam time) | Lumen Loop, MoonHub, Hack123 |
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

## Race Updates — Build Station: Winter Challenge (Superteam Vietnam, Superteam Earn)

Source: official Superteam Earn listing text (via search index of
https://superteam.fun/earn/listing/build-station-winter-challenge-race-updates).

- Prize: 1,000 USDC across 15 winners (5×100 + 10×50 USDC). One award per person/team.
- Format: videos ≤2 minutes, Vietnamese or English **with subtitles**, any aspect ratio,
  appearing on camera optional. Unlimited video updates under one Earn entry; all videos judged together.
- Eligibility: must join ≥1 Winter Challenge workshop / live build / mentoring session
  (online or offline) **or** register the product and actively build with Superteam Vietnam support.
  ⚠️ Our build is on Stellar, not Solana — the listing does not state the product must be
  Solana-based for this *content* bounty, but the Winter Challenge program itself is a Solana
  build program. Safest path: attend an online workshop (satisfies the letter of the rule) and
  frame videos around the build journey + what was learned. Confirm with STVN if possible.
- How to enter: post publicly on X/LinkedIn/Facebook with caption, tag @SuperteamVN and
  @solana (on X), hashtags #WinterChallenge #RaceUpdates; submit first video on Earn early,
  list all video links/dates + takeaways + sessions attended in the entry.
- Judging: evidence of progress 30% · useful learning 30% · honest reflection 20% ·
  clear communication 10% · participation bonus up to 10%. **Views/likes/followers do not count.**
- Rules: original experiences, credit collaborators; AI-assisted editing/subtitles/translation
  allowed; fabricated progress not allowed; keep posts accessible through winner announcement.
- Timeline (listing says "proposed dates, pending confirmation"): opens 10 Dec 2026,
  **deadline 19 Jan 2027 23:59 Vietnam time**, winners by 22 Jan 2027.
- ⚠️ Payout KYC may be required (per aggregator); verify on Superteam Earn at submission time.

## Compliance notes for this project

- Testnet only so far; no mainnet funds, no real-money movement.
- All code written during the hackathon window (started 16 Dec 2026, after submissions opened 14 Dec).
- Registered on DoraHacks (@cobyfarmer) 16/12 at Thắng's order; Superteam Earn @cobyfarmer
  pre-existed; Luma workshop 23/12 registered. Nothing submitted yet; no real wallet connected.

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
