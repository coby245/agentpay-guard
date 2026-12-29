# AgentPay Guard v6.6 developer pilot

This 15-minute trial is for developers building agents that buy API access,
data, or other digital goods. It measures whether a first-time developer can
run three checks independently, interpret the results, and find a place for
buyer approval in an existing workflow.

**1 external developer** has self-reported a browser trial in
[issue 1](https://github.com/coby245/agentpay-guard/issues/1) (31/31 at ledger 6308368, December 18, 2026).
It has not been independently verified. The 10-agent team develops and tests the project internally.
The v6.6 pilot uses the same deployed WASM on both Testnet vaults, pinned
to SHA-256 `11843f097042ea78de56fba3d76a2b0386a3bdf4687e67fa37636184c0712aba`.
v6.6 gives trial participants a one-click Judge Cockpit and a visual Tamper Ticket.
[Frozen v6.4 ledger evidence](evidence-v64-flagship.json) · [Verification boundaries](SECURITY.md#v66-judge-cockpit-verification-boundaries)

In a separate [Testnet shop pilot](shop-pilot.md), two sellers from outside the team ran shops. Our team placed three orders and a buyer from outside the team placed the fourth. [First seller's comment](https://github.com/coby245/agentpay-guard/issues/2#issuecomment-8180919875)

## Invitation and consent

Give participants this guide before the demo or recorded results. Ask them to
work without hints and record the first point where they need help.
Participation and each feedback answer are optional. The CLI asks for consent
to private research use before it runs any checks. It asks separately about
quoting anonymized responses. Confirm the exact excerpt and publication venue
with the participant before sharing a quote. The participant can withdraw
permission before publication.

## First-time trial

1. Before running the checks, privately predict the results for the approved
   purchase, a changed URL query, and a changed SKU. The merchant and amount
   of 1.5 XLM stay the same for those three cases.
2. From the repository root with Node.js 24.8.0 or newer, run `npm run setup:all` once to install the
   locked dependencies. Start the interactive pilot with internet access:

   ```sh
   npm run pilot:session -- --output pilot-session-result.json
   ```

   In PowerShell, use `npm.cmd` in place of `npm` when passing flags after `--`,
   or run `node ./bin/agentpay-guard.mjs pilot --output pilot-session-result.json`.
   Keep personal or opt-in pilot reports outside Git unless consented, and validate a report file or folder mechanically with:

   ```sh
   npm run pilot:verify -- pilot-session-result.json
   ```
   The CLI asks you to confirm that you are a human developer outside the
   project team. Press Enter when ready for each of the three checks. It runs
   the SDK request check against the approved request and a changed SKU,
   uses the v6.4 flagship fixture (`docs/evidence-v64-flagship.json`) for live simulations, and checks whether a
   second merchant's descriptor matches the first merchant's commitment.
   These checks require no wallet, keys, transaction signing, or submission.
   If the CLI reports `flagship_fixture_unavailable`,
   record the fixture diagnostic and continue via the browser or CLI below.
3. Read the three verdicts and the reported ledger for each case. Save the
   first report, including any RPC error or split ledger, before retrying.
   If the fixture expired or requires restoration, report the fixture
   blocker. For a retry, choose a different output filename.
4. Answer the four short questions about how you interpret the rules, the
   effect on the vault balance, the first blocker or help needed, and where
   approval fits your workflow. Press Enter to skip any question. Answer the
   separate quote-consent prompt. Keep the report private and share it with
   the organizer only if you choose to.

The session records total elapsed time after consent and participant
confirmation. Each step has its own measured elapsed time starting when you
press Enter. The report includes step exit codes, the two request CLI exit
codes, comparison verdicts and ledgers, and diagnostic codes for issues such
as RPC failures or timeouts. Feedback is stored as menu choices. Keep names,
credentials, wallet addresses, internal URLs, and customer details out of any
notes you share. With `--output`, the CLI writes the JSON to the given path.
Without it, the CLI writes JSON to standard output and displays prompts on
standard error.

For the v6.6 browser route, open `AgentPay-Guard-v6.6.html` or the live site in Chrome or Edge and
either use the **60-Second Guided Developer Pilot** card (click **60s Browser Pilot**)
(which runs the three checks in-browser and exports a strict `agentpay-guard/pilot-session@1` JSON report
with zero repository setup) or click **▶ Run 31-Check Live Audit** and then **Edit an order yourself** to use **Approved 1.5 XLM**,
**Query ?tier=pro**, and **SKU Swap** in the Tamper Ticket. Offline, record
the local hash checks and 12 Chaos outcomes as offline observations (`eligibleAsExternalTraction: false`). Build the file with `node scripts/standalone.mjs` if
needed. You can also run `npm run live` and open the local verifier at
`http://127.0.0.1:4021/`. For a CLI scorecard, run `npm run judge`. For the three-order comparison alone, run `npm run compare`. To mechanically validate collected JSON reports in a directory (defaulting to `docs/pilot-results` when no path argument is supplied) or a single JSON file, run `npm run pilot:verify -- <dir-or-file>` and inspect `pathExists`, `totalJsonFiles`, `internalSelfTestsIgnored`, and `uniqueEligibleSelfReportedCount` (`independentlyVerifiedExternalHumanCount` stays `0` until independently verified). When sharing feedback, participants may choose private DM/Discord (**Copy Pilot JSON (Discord / DM)**) or open a prefilled public issue draft (**Submit via GitHub Issue ↗**). GitHub publishes the JSON when the participant submits the issue. Unchecking research consent in the browser immediately clears any generated JSON buffer, fallback textarea, and pre-filled Issue URL.
Record the route, elapsed time, verdicts, ledgers, and first blocker manually
using the current fixture. The recorded baseline is ACCEPT, #16, #16
on ledger 6282076. Compare your live observations with the [v6.4 evidence](evidence-v64-flagship.json).
After saving your observations, see the
[commitment specification](purchase-commitment.md).

## Internal checks and reporting

Run a network-free self-test from the repository root:

```sh
npm run pilot:session -- --self-test --offline
```

For internal product QA, run `npm run simulate:chaos` separately from the
pilot session. These 12 modeled scenarios and their Node integration
checks count as internal testing. The Judge Cockpit and Browser Test Wallet runs by the team also count as internal QA. [Scenario matrix](SECURITY.md#chaos--fault-simulation-matrix)

Without `--offline`, `--self-test` runs live simulations against the v6.4 flagship vault on Stellar Testnet.
Offline mode recomputes the three commitments and checks the recorded v6.4
verdicts and ledger (`6282076`). Its comparison source is `recorded_fixture`.
Self-test reports always use `participantType: "internal_self_test"` and
`eligibleAsExternalTraction: false`. Interactive reports use
`participantType: "external_developer_self_reported"`. The eligibility flag
requires an external self-attestation, successful live checks, and four
answers. Quote consent is recorded independently. The CLI exits successfully
when all three technical checks pass and returns exit code 1 when a check
fails or the session stops at the consent or participant-confirmation prompt.

Aim to recruit three external developers. Track incomplete attempts and RPC
blockers separately from completed sessions. Look for at least two developers
who complete the trial without help and correctly interpret the verdicts and
simulation scope. Assess workflow fit using a concrete, anonymized example
of where purchase approval would occur. Track completed integrations
separately from stated interest.
