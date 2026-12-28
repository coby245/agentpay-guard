# AgentPay Guard v6.6 demo

This is an archived demo guide. [Watch the current video](https://youtu.be/qe7FnBokUsA).

**80.000 seconds · 1920 × 1080 · 30 fps**

The release includes `AgentPay-Guard-v6.6.mp4` and
`AgentPay-Guard-v6.6.en.srt` in the sibling `outputs` folder. The MP4 includes
English narration synthesized with `en-US-AndrewNeural`, open captions and a
selectable English subtitle track. The edit combines stills captured from the
live browser workflow with illustrated evidence panels. The 4 × 4 frame grid is in
`work/video/cut66/grid66.jpg`.

| Time | On screen | English narration |
| --- | --- | --- |
| 00:00–00:05 | Judge Quick-Verify Cockpit header and one-click action. | One click runs thirty-one judge checks. |
| 00:05–00:10 | Standalone / localhost Web App with zero browser extension required. | No wallet extension is required. |
| 00:10–00:15 | Five verification stages (19 live Testnet checks + 12 local Chaos checks). Offline mode runs the 12 local Chaos checks and reports that the other 19 require Testnet. | Five stages combine live and local checks. |
| 00:15–00:20 | Three unsigned, unsubmitted orders at the same 1.5 XLM price under one buyer mandate. | One mandate. Three orders. Same price. |
| 00:20–00:25 | Interactive Tamper Playground: adding `?tier=pro` recomputes the canonical v2 SHA-256 digest. | Add tier equals pro. The hash changes. |
| 00:25–00:30 | Live Soroban simulation rejects same-price query and SKU tampering with `MandateMismatch (#16)`. | Soroban returns mandate mismatch, code sixteen. |
| 00:30–00:35 | Cross-asset bait preset: swapping XLM for USDC trips Layer 1 SDK/MCP pre-sign check (`0` stroops signed). | Swap XLM for USDC. The SDK stops signing. |
| 00:35–00:40 | Unsigned `register_invoice` XDR envelope ready to copy and inspect. | The XDR is unsigned and ready to inspect. |
| 00:40–00:45 | Interactive Chaos tripwire: injecting a receipt persistence fault triggers `TRIPWIRE CAUGHT FAULT`. | Inject a receipt fault. The tripwire catches it. |
| 00:45–00:50 | Clicking Restore Guard returns the local model to `12 / 12` held with zero unrecovered stroops. | Restore the guard. All twelve scenarios hold. |
| 00:50–00:55 | Rust contract 180-step balance conservation test: `Vault + net merchant + withdrawals = deposits`. | Vault, net merchant, and withdrawals equal deposits. |
| 00:55–01:00 | Interactive 5-Tool MCP walkthrough (`catalog_list` → `mandate_status` → `check_purchase` → `guarded_fetch` → `verify_receipt`). | Five MCP tools take the order from catalog to receipt. |
| 01:00–01:05 | Recorded HTTP 402 → 200 checkout and 0.01 Circle Testnet USDC vault settlement via hosted facilitator. | The merchant returned four oh two, then two hundred. |
| 01:05–01:10 | Five lifecycle checks: single-invoice cancellation (`#26`) and duplicate refund protection (`#23`). | Cancel one invoice. Reject a duplicate refund. |
| 01:10–01:15 | Deployed Flagship XLM Vault (`CAFAXY4K…`) and Circle USDC Vault (`CA7BE5CF…`) pinned to the 28,638-byte WASM. | Two deployed vaults back the Testnet evidence. |
| 01:15–01:20 | Stellar Testnet prototype and pilot disclosure (**0 external human pilot participants**). | Zero external human pilot participants. |

The 31 checks count one vault state read, three same-price outcomes, five
lifecycle checks, ten Soroban drills and twelve local Chaos scenarios. The
17 checks in the standalone on-chain evidence verifier provide corroboration
for the demo. The local Chaos fault injection and MCP walkthrough exercise
models. The Testnet simulations use unsigned envelopes and the historical
settlements use recorded transaction IDs.

## Testnet sources

| Evidence | Record |
| --- | --- |
| Flagship XLM Vault | [Deployed contract](https://stellar.expert/explorer/testnet/contract/CAFAXY4KCV6KXLEMDQ2B7AY62SY4ZGW7ANBHS3NA42HFDYUXL4RI5ZC4) |
| Buyer mandate | [Register transaction](https://stellar.expert/explorer/testnet/tx/af755292729f52dff359b045ac92e5b9452b3b78b71e8c2b9547af6435144f80) |
| Single-invoice cancellation | [Owner cancellation](https://stellar.expert/explorer/testnet/tx/7dd272e6255272cee3f3ef159a53e62211e07384843b013a1b7dc2c1bcd2b9cf) |
| Merchant refund | [Refund transaction](https://stellar.expert/explorer/testnet/tx/49581c63b68438cf5638d52535cd6c3727274016a224411ae7aa0dd821233140) |
| Circle Testnet USDC Vault | [Deployed contract](https://stellar.expert/explorer/testnet/contract/CA7BE5CFSKLIS72TSY4QMGOZCU275Z64BQSERZGJVOY2WQDK722GKZJ5) |
| Hosted x402 settlement | [0.01 USDC payment](https://stellar.expert/explorer/testnet/tx/569cbcc13b9fd14bd6cbfac8a5e636895c0ccd481b2be317e9f592ed5ad86d0c) |

The descriptors, receipt data and transaction IDs come from the versioned
[Testnet evidence fixture](evidence-v64-flagship.json).

## Rebuild and verify v6.6

Run from the repository root with the sibling `work/video/cut66` sources and
`outputs` directory. The pipeline uses Node.js and the installed repository
dependencies, Python with Pillow and `edge_tts`, FFmpeg with libass, and
Chrome or Edge with Playwright for browser stills. Set
`AGENTPAY_DEMO66_PLAYWRIGHT` to a Playwright `index.mjs` file URL if it is
installed elsewhere. Set `AGENTPAY_DEMO66_CHROME` to override the default
Windows Chrome installation. Testnet verification and speech synthesis
require network access.

```powershell
$team = (New-Item -ItemType Directory -Force ..\build66_team8).FullName
$env:AGENTPAY_DEMO66_WORK = $env:AGENTPAY_DATA_DIR = $env:TEMP = $env:TMP = $team
node ..\video\cut66\proof.mjs
node ..\video\cut66\capture.mjs
python -B ..\video\cut66\voice.py
python -B ..\video\cut66\prepare.py
python -B ..\video\cut66\scenes.py
& ..\video\cut66\render.ps1
node --test test/demo66.test.mjs
```

The renderer follows the v6.5 timing and subtitle pipeline. It targets
−16 LUFS integrated and sets a −2 dBTP limiter target before AAC encoding.
The release test measures the decoded file with a −16 LUFS ± 1.5 tolerance
and requires a true peak below −1.0 dBTP.

<details>
<summary>v6.5 release and rebuild record</summary>

### AgentPay Guard v6.5 demo

**80.000 seconds · 16 five-second scenes · 1920 × 1080 at 30 fps**

The release contains `AgentPay-Guard-v6.5.mp4` and
`AgentPay-Guard-v6.5.en.srt`. The MP4 contains English narration by
`en-US-AndrewNeural`, open captions, and an English `mov_text` subtitle track.
Both subtitle formats use the same authoring SRT. The demo uses illustrated
evidence panels and a Browser Test Wallet workflow preview.

## Narration and shot list

| Time | On screen | English narration |
| --- | --- | --- |
| 00:00–00:05 | Buyer, agent, and vault roles. | AgentPay Guard puts a vault between an agent and its funds. |
| 00:05–00:10 | Recorded 20 XLM buyer mandate and expiry ledger. | The buyer sets a mandate. Soroban enforces the terms. |
| 00:10–00:15 | Approved SKU, empty URL query, and canonical v2 digest. | The commitment binds the product SKU and the URL query. |
| 00:15–00:20 | Three 1.5 XLM unsigned `register_invoice` simulations at ledger 6,282,076. The original passes. Query and SKU changes return `MandateMismatch (#16)`. | Change either one, and code 16 blocks the request. |
| 00:20–00:25 | The v6.5 SDK checks a 402 quote’s provided asset, network, and payee against the commitment. | Check the asset, network, and payee before signing. |
| 00:25–00:30 | Agent signer balances were 0 XLM / 0 USDC before and after HTTP checkout. | The agent key holds zero XLM and zero USDC. |
| 00:30–00:35 | XLM Smart Account minimum resource fee of 20,489 stroops under the 50,000-stroop facilitator ceiling. | The XLM resource fee was exactly 20,489 stroops. |
| 00:35–00:40 | HTTP 402 → 200 OK. Vault `CA7BE5CF…` paid 0.01 Circle Testnet USDC through the hosted facilitator. | The vault paid 0.01 USDC. HTTP returned 200. |
| 00:40–00:45 | Owner-signed single-invoice `cancel_invoice` transaction. | The owner can cancel one unpaid invoice after a stall. |
| 00:45–00:50 | Both the simulated charge and signed x402 proof hit `InvoiceCancelled (#26)`. Other invoices remain available. | Code 26 stops the old proof. Other invoices stay open. |
| 00:50–00:55 | The v6.5 recovery flow saves `txHash` before submission and retains it on `InvoiceAlreadyRefunded (#23)`. The transaction shown is the recorded v6.4 refund. | After refund code 23, keep the saved transaction hash. |
| 00:55–01:00 | 10 On-Chain Drills returned 10 expected rejections in Testnet RPC simulations through ledger 6,282,213. | Ten on-chain drills returned the expected rejections. |
| 01:00–01:05 | 12 Full-Stack Chaos Simulations held with 0 stroops lost, 0 lost receipts, and 0 cap overruns in the local model. | Twelve full-stack chaos simulations lost zero stroops. |
| 01:05–01:10 | Browser Test Wallet workflow preview covering sandbox funding, vault deployment, payment, cancellation, and refund. | Try the Browser Test Wallet with no extension. |
| 01:10–01:15 | The 180-step Rust contract invariant test exercises balance conservation. | A 180-step contract invariant test checks balances. |
| 01:15–01:20 | Stellar Testnet prototype and pilot disclosure. | This Testnet prototype has zero external pilot developers. |

## Public Testnet records

The [flagship evidence](evidence-v64-flagship.json) records the Flagship XLM
Vault and the separate Circle Testnet USDC Smart Account Vault that back the
v6.5 demo. The three same-price comparisons are unsigned, unsubmitted
simulations. The 20,489-stroop XLM simulation fee is a separate measurement
from the HTTP USDC settlement. The recorded HTTP replay returned 402.

| Record | Link |
| --- | --- |
| Flagship XLM Vault | [Contract](https://stellar.expert/explorer/testnet/contract/CAFAXY4KCV6KXLEMDQ2B7AY62SY4ZGW7ANBHS3NA42HFDYUXL4RI5ZC4) |
| Buyer mandate | [Register transaction](https://stellar.expert/explorer/testnet/tx/af755292729f52dff359b045ac92e5b9452b3b78b71e8c2b9547af6435144f80) |
| Kept invoice | [1.5 XLM spend](https://stellar.expert/explorer/testnet/tx/af80c61bb80e0ee51b3e8019f8f182cc13c98c7e54e565b963f62f16878ca272) |
| Single-invoice cancellation | [Owner cancellation](https://stellar.expert/explorer/testnet/tx/7dd272e6255272cee3f3ef159a53e62211e07384843b013a1b7dc2c1bcd2b9cf) |
| Merchant refund | [Refund transaction](https://stellar.expert/explorer/testnet/tx/49581c63b68438cf5638d52535cd6c3727274016a224411ae7aa0dd821233140) |
| XLM Smart Account | [Sponsored transfer](https://stellar.expert/explorer/testnet/tx/99b153e7fed7df5deea945f98ecef37e0d74162a51c4873f0692ca8c09790f86) |
| Circle Testnet USDC Vault | [Contract](https://stellar.expert/explorer/testnet/contract/CA7BE5CFSKLIS72TSY4QMGOZCU275Z64BQSERZGJVOY2WQDK722GKZJ5), [SDEX swap](https://stellar.expert/explorer/testnet/tx/382a5b1ce9d6d4eede5e5c6b5cdcbadc8f2e2b5d0b3b4ec8a0dc8c193dccec23), [vault deployment](https://stellar.expert/explorer/testnet/tx/8d3c965bc6b19d7cbfde67cd4768ee8d0ddd9e7f20afef2cf7791d1e84fa11f0) |
| HTTP x402 checkout | [0.01 USDC settlement](https://stellar.expert/explorer/testnet/tx/569cbcc13b9fd14bd6cbfac8a5e636895c0ccd481b2be317e9f592ed5ad86d0c) |

## Rebuild and check the release

Use PowerShell from the repo root with the sibling `work/video/cut65` folder.
The build requires Python with `edge_tts`, Playwright with Chrome, FFmpeg with
libass, and the v6.5 `live/chaos.mjs` module. Voice synthesis connects to the
speech service. The renderer runs the local Chaos model and requires its
12 passing outcomes before capturing the illustrated panels.

```powershell
$team = (New-Item -ItemType Directory -Force ..\build65_team8).FullName
$env:AGENTPAY_DATA_DIR = $team
$env:TEMP = $team
$env:TMP = $team
$env:AGENTPAY_DEMO65_WORK = $team
Push-Location ..\video\cut65
try {
    python -B voice.py
    if ($LASTEXITCODE) { throw 'Voice synthesis failed' }
    python -B prepare.py
    if ($LASTEXITCODE) { throw 'Voice preparation failed' }
    node scene.mjs
    if ($LASTEXITCODE) { throw 'Scene capture failed' }
    .\render.ps1
} finally {
    Pop-Location
}
node --test test/demo65.test.mjs
```

`render.ps1` writes the MP4 and sidecar SRT to `outputs` and the 4 × 4 contact
sheet to `work/video/cut65/grid65.jpg`. Voice clips, draft frames, and the
intermediate render stay in the private build directory.

AgentPay Guard v6.5 is a Testnet prototype. External human developer pilot
participants are **0**. The ten-agent AI team performs internal development
and quality assurance.

</details>
