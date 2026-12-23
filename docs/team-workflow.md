# AgentPay Guard v6.6 team workflow

The 10-agent AI team comprises Antigravity and nine Codex agents. Each agent works on an exclusive file set and hands its evidence to a different reviewer. v6.6 uses the 28,638-byte WASM already deployed on both Testnet vaults, SHA-256 `11843f097042ea78de56fba3d76a2b0386a3bdf4687e67fa37636184c0712aba`. The coordinator owns the contract source and frozen public Testnet evidence. [Flagship evidence](evidence-v64-flagship.json)

| Round | Internal build and review focus |
| --- | --- |
| v6.2 | Isolated Testnet refund proof, receipt recovery, and adversarial review of checkout. |
| v6.3 | Flagship Vault integration, v2 commitment comparison, and sponsored Smart Account transfer. |
| v6.4 | Two-vault deployment proof, hosted HTTP x402, single-invoice cancellation, and browser Testnet wallet. |
| v6.5 | Deep product controls across signing, receipt recovery, refunds and caps, plus 12 chaos models and Node integration checks. |
| v6.6 | Judge Cockpit, Tamper Playground, one-click wallet sandbox, MCP walkthrough, Protocol 30 SDK and native CDP E2E. |

See the [build log](../BUILD_LOG.md) for the evidence recorded in each round.

## Wave 1 · Independent builds

| Agent | Ownership |
| --- | --- |
| Antigravity | Contract and deployment evidence, scope, integration and release decisions |
| Codex 1 | Shared browser and Node Judge Cockpit engine and canonical commitment tests |
| Codex 2 | Live static server, local judge status and MCP preview APIs, route tests |
| Codex 3 | Judge Cockpit UI, Tamper Playground, Chaos Tripwire, wallet Auto-Pilot and MCP walkthrough |
| Codex 4 | Stellar SDK `^17.5.0`, browser bundle, root and x402 audits, Protocol 30 parity tests |
| Codex 5 | Single-file packager, native Chrome/Edge CDP fallback, CI, Pages and proof workflows |
| Codex 6 | One-command Judge CLI and its offline scorecard, MCP `6.6.0`, pilot CLI |
| Codex 7 | Full Orbit competitor matrix and source-link checks |
| Codex 8 | English 80-second demo, subtitles and media validation |
| Codex 9 | 60-second judge path, documentation and relative-link verification |

Handoffs record file sizes and SHA-256 hashes, commands, observed results and remaining checks. Each Codex agent isolates `AGENTPAY_DATA_DIR`, `TEMP` and `TMP` in its assigned `build66_teamN` directory. The v6.4 evidence snapshot remains the reference for both deployments. [Security audit](SECURITY.md) · [Build log](../BUILD_LOG.md)

## Wave 2 · Cross-review and independent scoring

1. A different agent reruns each handoff. Check `npm run judge -- --offline --json`, the browser scorecard online and offline, and `APG_REQUIRE_BROWSER=1 node scripts/e2e-browser.mjs` on a machine with Chrome or Edge. Run `npm run simulate:chaos` and the focused product regressions for quote binding, settlement and refund recovery, locking and UTC rollover. Exercise all five MCP tools (`guarded_fetch`, `check_purchase`, `verify_receipt`, `mandate_status`, `catalog_list`). [Scenario matrix](SECURITY.md#chaos--fault-simulation-matrix) · [MCP guide](../mcp/README.md)
2. The ledger reviewer verifies that both executable hashes match the downloaded WASM bytes, checks transaction status and simulates the current contract state. Reports identify ledgers and distinguish signed settlements, unsigned simulations and RPC failures.
3. An internal reviewer scores working product, innovation, market fit and code quality against reproducible evidence. Owners resolve findings in their assigned files. Antigravity verifies the integrated release, including the offline simulator in `AgentPay-Guard-v6.6.html` and the `AgentPay-Guard-v6.6.mp4` walkthrough. [Video guide](demo-v6.md)

The ten AI agents conduct internal development and QA. **1 external developer** has self-reported a browser trial ([issue 1](https://github.com/coby245/agentpay-guard/issues/1)). It has not been independently verified. Human pilot records use a separate consent protocol and participant type. [Pilot protocol](pilot.md)
