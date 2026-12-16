# AgentPay Guard v6.1 developer pilot

This 15-minute trial is for developers building agents that buy API access,
data, or other digital goods. It measures whether a first-time user can run
the comparison independently and explain what the buyer's mandate controls.

## Invitation and consent

Participation and feedback are optional. You can stop at any time. Before
collecting notes, ask for explicit consent to use redacted feedback for
internal product research. Keep responses private by default. Ask separately
for approval of the exact anonymized excerpt and where it would appear before
publishing it. Participants can withdraw that permission before publication.

## First-time trial

Give participants only this guide until they've saved their observations.
Ask them to work without hints and to record the step where they first need
help. Keep the pitch and recorded results out of the invitation.

1. Before opening the verifier or running a command, write your prediction
   for three cases: the approved purchase, only its URL query changed, and
   only its SKU changed. The merchant and the 1.5 XLM amount stay the same.
2. With Node.js 20+ and internet access, choose either route from your v6.1
   checkout root. For the browser, run `npm run live`, open the
   [local verifier](http://127.0.0.1:4021/), and click **Run comparison**.
   The browser uses the bundled SDK. For the CLI, run `npm ci` once to
   install the locked dependencies, then run `npm run compare`.
3. Record each verdict and its reported ledger, when available. Save any
   timeout or RPC error and note which case it affected. This comparison
   simulates invoice registration on Stellar testnet and needs no wallet,
   keys, signing, or submission.
4. In your own words, explain what was held constant, what the comparison
   showed, and whether any balance changed. Then describe one recent
   spending workflow and where a buyer would approve a purchase in it.
   Use fictional details for any example you share. After saving your
   observations, you can read the [commitment specification](purchase-commitment.md).

## Feedback template

Send feedback privately to the person who invited you. Omit names, company
details, credentials, wallet addresses, internal URLs, and customer data.

```text
Participant code [assigned by organizer]
I consent to private use of my redacted feedback for internal research [yes/no]
OS / Node version / checkout commit / browser or CLI / elapsed time
Prediction and reasoning [recorded before running]
Approved purchase [verdict / ledger / error]
Query changed [verdict / ledger / error]
SKU changed [verdict / ledger / error]
First blocker or help needed [include stopped step if incomplete]
What stayed constant? What did the results show? Did any balance change?
Recent workflow / where approval would happen / what would be missing
```

Aim to recruit three external developers. Count incomplete attempts in the
total. A usability signal is at least two completing without help and
correctly interpreting the three verdicts and the simulation scope. Assess
workflow fit from concrete examples of where approval would occur. Record RPC
blockers with the attempted route so they can be distinguished from usability
issues. This is a pilot plan with no participant results yet.
