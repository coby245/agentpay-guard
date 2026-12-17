import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify, parseArgs } from 'node:util';
import {
  computePurchaseCommitment, verifyPurchaseCommitment,
} from '../sdk/purchase-commitment.mjs';

const evidenceUrl = new URL('../docs/evidence-v64-flagship.json', import.meta.url);
const checkRequestPath = fileURLToPath(new URL('./check-request.mjs', import.meta.url));
const runFile = promisify(execFile);
const comparisonCases = [
  { name: 'approved', changes: {}, verdict: 'ACCEPT' },
  { name: 'query', changes: { query: 'tier=pro' }, verdict: 'MandateMismatch (#16)' },
  { name: 'sku', changes: { sku: 'premium-market-signal-pro' }, verdict: 'MandateMismatch (#16)' },
];
const steps = [
  ['request_check', 'Run the SDK check for the approved request and a changed SKU'],
  ['comparison', 'Compare the approved request, changed query, and changed SKU'],
  ['merchant_isolation', 'Apply the original approval to a second merchant'],
];
const feedbackQuestions = [
  ['interpretation', 'Which statement best explains the three cases?', [
    ['request_details', 'The buyer approves specific request details at the given price'],
    ['price_only', 'The buyer approves any request at the given price'],
    ['unsure', 'I am unsure'],
  ]],
  ['balanceEffect', 'What did the comparison do to the vault balance?', [
    ['no_change', 'It stayed the same'], ['changed', 'It changed'], ['unsure', 'I am unsure'],
  ]],
  ['firstBlocker', 'Where did you first need help or encounter a blocker?', [
    ['none', 'No blocker'], ['setup', 'Setup'], ['request_check', 'SDK request check'],
    ['comparison', 'Comparison'], ['merchant_isolation', 'Merchant check'], ['other', 'Other'],
  ]],
  ['workflowFit', 'Where would you use buyer approval in your own workflow?', [
    ['before_request', 'Before the agent requests a paid resource'],
    ['before_payment', 'After requesting the resource and before payment'],
    ['no_current_workflow', 'I have no current workflow for this'],
    ['unsure', 'I am unsure'],
  ]],
];
const statuses = ['MATCH', 'SPLIT_LEDGER', 'INCONCLUSIVE', 'UNEXPECTED'];
const mismatchReason = 'commitment hash mismatch: purchase differs from the buyer-mandated purchase';
const diagnosticCodes = [
  'timeout', 'fixture_expired', 'restoration_required', 'rpc_error',
  'unexpected_result', 'flagship_fixture_unavailable', 'invalid_recorded_fixture',
  'request_check_failed', 'merchant_check_failed', 'check_failed',
];

function rpcDiagnostic(detail) {
  if (typeof detail !== 'string' || !detail) return null;
  if (/timed?\s*out|ETIMEDOUT|timeout/i.test(detail)) return 'timeout';
  if (/expired/i.test(detail)) return 'fixture_expired';
  if (/restoration/i.test(detail)) return 'restoration_required';
  if (/^Expected /i.test(detail)) return 'unexpected_result';
  return 'rpc_error';
}

async function checkRequest(args) {
  // Pass only the Windows runtime path if needed. Do not forward application credentials.
  const env = process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {};
  const options = { env, timeout: 30_000, windowsHide: true };
  try {
    const { stdout } = await runFile(process.execPath, [checkRequestPath, ...args], options);
    return { exitCode: 0, matched: stdout.includes('Request matches the recorded approval.') };
  } catch (error) {
    return {
      exitCode: Number.isInteger(error.code) ? error.code : null,
      rejected: (error.stderr ?? '').split(/\r?\n/).includes(`Stop before invoicing: ${mismatchReason}`),
      timedOut: error.killed === true,
    };
  }
}

function recordedComparison(evidence) {
  const { descriptor, approvedHash } = evidence.mandate;
  const recorded = evidence.comparison;
  const rows = comparisonCases.map(({ name, changes, verdict }, index) => {
    const row = recorded.cases[index];
    const hash = computePurchaseCommitment({ ...descriptor, ...changes });
    const matches = row?.name === name && row.hash === hash && row.verdict === verdict
      && Number.isSafeInteger(row.ledger) && row.ledger > 0 && row.ledger <= 0xffffffff;
    return {
      name, verdict: matches ? row.verdict : 'INCONCLUSIVE', ledger: matches ? row.ledger : null,
    };
  });
  const ok = evidence.schema === 'agentpay-guard/evidence-v64-flagship@1'
    && recorded.signed === false && recorded.submitted === false
    && recorded.amountStroops === 15_000_000 && descriptor.merchant === evidence.vault.merchant
    && descriptor.expiryLedger === String(evidence.mandate.expiryLedger)
    && descriptor.version === 2 && recorded.cases.length === rows.length
    && approvedHash === recorded.cases[0]?.hash
    && new Set(rows.map(({ ledger }) => ledger)).size === 1
    && rows.every(({ ledger }) => ledger !== null);
  return {
    exitCode: ok ? 0 : 1, status: ok ? 'MATCH' : 'INCONCLUSIVE', rows,
    diagnostic: ok ? null : 'invalid_recorded_fixture',
  };
}

async function liveComparison(evidence) {
  const comparison = await import('../live/compare.mjs');
  if (comparison.contractId !== evidence.vault.contractId
    || comparison.mandateId !== evidence.mandate.mandateId
    || comparison.merchant !== evidence.vault.merchant
    || comparison.mandateExpiry !== evidence.mandate.expiryLedger
    || comparison.cases.length !== comparisonCases.length
    || comparison.cases.some(({ name, hash, expected }, index) => {
      const recorded = evidence.comparison.cases[index];
      return name !== recorded?.name || hash !== recorded.hash || expected !== recorded.verdict;
    })) {
    return { exitCode: 1, status: 'INCONCLUSIVE', diagnostic: 'flagship_fixture_unavailable' };
  }
  const sdk = await import('@stellar/stellar-sdk');
  const rows = await comparison.runComparison(sdk);
  const status = comparison.comparisonStatus(rows);
  return {
    exitCode: status === 'MATCH' ? 0 : status === 'SPLIT_LEDGER' ? 2 : 1,
    status,
    rows: rows.map(({ verdict, ledger, detail }, index) => ({
      name: comparisonCases[index]?.name, verdict, ledger, diagnostic: rpcDiagnostic(detail),
    })),
  };
}

function checkMerchantIsolation(evidence) {
  const { descriptor, approvedHash } = evidence.mandate;
  const { merchant2 } = evidence.vault;
  const options = { amountStroops: String(evidence.comparison.amountStroops) };
  const approved = verifyPurchaseCommitment(descriptor, approvedHash, options);
  const changed = verifyPurchaseCommitment({ ...descriptor, merchant: merchant2 }, approvedHash, options);
  const ok = Boolean(merchant2 && merchant2 !== descriptor.merchant && approved.ok
    && changed.reasons.length === 1 && changed.reasons[0] === mismatchReason);
  return { exitCode: ok ? 0 : 1, diagnostic: ok ? null : 'merchant_check_failed' };
}

export async function runTechnicalChecks({
  offline = false,
  onStepStart = () => {},
  onStepEnd = () => {},
  requestCheck = checkRequest,
  compareLive = liveComparison,
} = {}) {
  let evidencePromise;
  const loadEvidence = () => {
    evidencePromise ??= readFile(evidenceUrl, 'utf8').then(JSON.parse);
    return evidencePromise;
  };
  const checks = [
    async () => {
      const approved = await requestCheck([]);
      const changed = await requestCheck(['?', 'premium-market-signal-pro']);
      const ok = approved.exitCode === 0 && approved.matched === true
        && changed.exitCode === 1 && changed.rejected === true;
      return {
        exitCode: ok ? 0 : 1,
        commandExitCodes: { approved: approved.exitCode, changedSku: changed.exitCode },
        diagnostic: approved.timedOut || changed.timedOut ? 'timeout' : ok ? null : 'request_check_failed',
      };
    },
    async () => {
      const evidence = await loadEvidence();
      if (offline) return recordedComparison(evidence);
      try {
        return await compareLive(evidence);
      } catch (error) {
        return { exitCode: 1, status: 'INCONCLUSIVE', diagnostic: rpcDiagnostic(error?.message) ?? 'rpc_error' };
      }
    },
    async () => checkMerchantIsolation(await loadEvidence()),
  ];
  const results = [];
  for (const [index, [id]] of steps.entries()) {
    if (await onStepStart(id) === false) break;
    const started = performance.now();
    let result;
    try {
      result = await checks[index]();
    } catch {
      result = { exitCode: 1, diagnostic: 'check_failed' };
    }
    const step = { ...result, id, elapsedMs: performance.now() - started };
    results.push(step);
    await onStepEnd(step);
  }
  return results;
}

const allowed = (value, choices) => choices.includes(value) ? value : null;
const exitCode = (value) => Number.isInteger(value) && value >= 0 && value <= 255 ? value : null;
const duration = (value) => Number.isFinite(value) && value >= 0 ? Math.round(value * 100) / 100 : null;

export function buildPilotReport({
  selfTest = true, offline = false, confirmedExternal = false, results = [], elapsedMs,
  feedback = {}, consentToQuote = false,
} = {}) {
  const safeSteps = steps.map(([id]) => {
    const result = results.find((entry) => entry.id === id);
    const step = {
      id, elapsedMs: duration(result?.elapsedMs), exitCode: exitCode(result?.exitCode),
      diagnostic: allowed(result?.diagnostic, diagnosticCodes),
    };
    if (id === 'request_check') {
      step.commandExitCodes = {
        approved: exitCode(result?.commandExitCodes?.approved),
        changedSku: exitCode(result?.commandExitCodes?.changedSku),
      };
    }
    if (id === 'comparison') {
      step.source = offline ? 'recorded_fixture' : 'live_testnet';
      step.status = allowed(result?.status, statuses);
      step.rows = comparisonCases.map(({ name }) => {
        const row = result?.rows?.find((entry) => entry.name === name);
        return {
          name, verdict: allowed(row?.verdict, ['ACCEPT', 'MandateMismatch (#16)', 'INCONCLUSIVE']),
          ledger: Number.isInteger(row?.ledger) && row.ledger > 0 && row.ledger <= 0xffffffff ? row.ledger : null,
          diagnostic: allowed(row?.diagnostic, diagnosticCodes),
        };
      });
    }
    return step;
  });
  const safeFeedback = selfTest ? null : Object.fromEntries(feedbackQuestions.map(([key, , choices]) =>
    [key, allowed(feedback[key], choices.map(([value]) => value))]));
  const compInput = results.find((entry) => entry.id === 'comparison');
  const comp = safeSteps[1];
  const hasExplicitRows = Array.isArray(compInput?.rows);
  const singleLedgerComparisonOk = comp?.status === 'MATCH'
    && (!hasExplicitRows || (
      comp.rows?.[0]?.verdict === 'ACCEPT'
      && comp.rows?.[1]?.verdict === 'MandateMismatch (#16)'
      && comp.rows?.[2]?.verdict === 'MandateMismatch (#16)'
      && comp.rows.every((r) => r.ledger !== null)
      && new Set(comp.rows.map((r) => r.ledger)).size === 1
    ));
  const technicalChecksPassed = safeSteps.every((step) => step.exitCode === 0)
    && singleLedgerComparisonOk;
  return {
    schema: 'agentpay-guard/pilot-session@1',
    version: '6.6',
    participantType: selfTest ? 'internal_self_test' : 'external_developer_self_reported',
    eligibleAsExternalTraction: !selfTest && confirmedExternal === true && !offline
      && technicalChecksPassed && Object.values(safeFeedback).every((value) => value !== null),
    elapsedMs: duration(elapsedMs),
    technicalChecksPassed,
    steps: safeSteps,
    feedback: safeFeedback,
    consentToQuote: !selfTest && consentToQuote === true,
  };
}

async function runInteractive(offline) {
  const terminal = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const lines = terminal[Symbol.asyncIterator]();
  const ask = async (prompt) => {
    process.stderr.write(prompt);
    const { done, value } = await lines.next();
    return done ? null : value.trim();
  };
  try {
    const start = await ask('Allow the organizer to use this report privately for pilot research? [yes/no]: ');
    if (start?.toLowerCase() !== 'yes') return null;
    const external = await ask('Are you a human developer outside the project team? [yes/no]: ');
    if (external?.toLowerCase() !== 'yes') {
      process.stderr.write('Use --self-test for internal or automated sessions.\n');
      return null;
    }

    const started = performance.now();
    process.stderr.write(
      'Allow about 15 minutes. First, privately note your predictions for the approved request, '
      + 'changed query, and changed SKU. Keep the prediction in your own notes.\n',
    );
    const results = await runTechnicalChecks({
      offline,
      async onStepStart(id) {
        const [, label] = steps.find(([stepId]) => stepId === id);
        return await ask(`\n${label}. Press Enter when ready: `) !== null;
      },
      onStepEnd(step) {
        process.stderr.write(`Step exit code: ${step.exitCode ?? 'unavailable'}\n`);
        if (step.status) process.stderr.write(`${step.status}\n`);
        if (step.diagnostic) process.stderr.write(`${step.diagnostic}\n`);
        for (const row of step.rows ?? []) {
          process.stderr.write(`${row.name}: ${row.verdict} (ledger ${row.ledger ?? 'unavailable'})`
            + (row.diagnostic ? ` [${row.diagnostic}]` : '') + '\n');
        }
      },
    });
    const feedback = {};
    for (const [key, question, choices] of feedbackQuestions) {
      const menu = choices.map(([, label], index) => `${index + 1}. ${label}`).join('\n');
      const answer = await ask(`\n${question}\n${menu}\nEnter a number or press Enter to skip: `);
      if (answer !== null && /^[1-9]$/.test(answer)) feedback[key] = choices[Number(answer) - 1]?.[0];
    }
    const quote = await ask('\nMay the organizer quote your anonymized responses? [yes/no]: ');
    return buildPilotReport({
      selfTest: false, offline, confirmedExternal: true, results, feedback,
      consentToQuote: quote?.toLowerCase() === 'yes', elapsedMs: performance.now() - started,
    });
  } finally {
    terminal.close();
  }
}

async function main(args) {
  const { values } = parseArgs({
    args,
    options: {
      'self-test': { type: 'boolean' }, offline: { type: 'boolean' },
      output: { type: 'string' }, help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log('Usage: node scripts/pilot-session.mjs [--self-test] [--offline] [--output <path>]');
    return;
  }
  const offline = values.offline;
  let report;
  if (values['self-test']) {
    const started = performance.now();
    const results = await runTechnicalChecks({ offline });
    report = buildPilotReport({ offline, results, elapsedMs: performance.now() - started });
  } else {
    report = await runInteractive(offline);
  }
  if (!report) {
    process.exitCode = 1;
    return;
  }
  const json = JSON.stringify(report, null, 2) + '\n';
  if (values.output !== undefined) await writeFile(values.output, json, 'utf8');
  else process.stdout.write(json);
  process.exitCode = report.technicalChecksPassed ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(() => {
    console.error('Pilot session could not finish. Check the arguments, input, and output path. Use --help for usage.');
    process.exitCode = 1;
  });
}
