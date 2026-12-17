import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { buildPilotReport, runTechnicalChecks } from '../scripts/pilot-session.mjs';

const cli = fileURLToPath(new URL('../scripts/pilot-session.mjs', import.meta.url));
const secretCanary = `S${'A'.repeat(55)}`;
const requestCheck = async (args) => args.length
  ? { exitCode: 1, rejected: true }
  : { exitCode: 0, matched: true };
const completeFeedback = {
  interpretation: 'request_details', balanceEffect: 'no_change',
  firstBlocker: 'none', workflowFit: 'before_request',
};

test('self-test offline CLI emits a timed internal report with the three recorded verdicts', () => {
  const result = spawnSync(process.execPath, [cli, '--self-test', '--offline'], {
    encoding: 'utf8', timeout: 20_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.schema, 'agentpay-guard/pilot-session@1');
  assert.equal(report.version, '6.6');
  assert.equal(report.participantType, 'internal_self_test');
  assert.equal(report.eligibleAsExternalTraction, false);
  assert.equal(report.technicalChecksPassed, true);
  assert.equal(report.consentToQuote, false);
  assert.equal(report.feedback, null);
  assert.equal(report.elapsedMs >= 0, true);
  assert.deepEqual(report.steps.map(({ id }) => id), ['request_check', 'comparison', 'merchant_isolation']);
  assert.ok(report.steps.every(({ elapsedMs, exitCode }) => Number.isFinite(elapsedMs) && exitCode === 0));
  assert.deepEqual(report.steps[0].commandExitCodes, { approved: 0, changedSku: 1 });
  assert.equal(report.steps[1].source, 'recorded_fixture');
  assert.equal(report.steps[1].status, 'MATCH');
  assert.deepEqual(report.steps[1].rows.map(({ verdict }) => verdict),
    ['ACCEPT', 'MandateMismatch (#16)', 'MandateMismatch (#16)']);
  assert.ok(report.steps[1].rows.every(({ ledger }) => Number.isSafeInteger(ledger) && ledger > 0));
});

test('offline checks skip live comparison and continue after an unrelated request CLI failure', async () => {
  const requests = [];
  let liveCalled = false;
  const results = await runTechnicalChecks({
    offline: true,
    requestCheck: async (args) => {
      requests.push(args);
      return args.length ? { exitCode: 1, rejected: false } : requestCheck(args);
    },
    compareLive: async () => { liveCalled = true; },
  });
  assert.equal(liveCalled, false);
  assert.deepEqual(requests, [[], ['?', 'premium-market-signal-pro']]);
  const report = buildPilotReport({ offline: true, results });
  assert.equal(report.technicalChecksPassed, false);
  assert.deepEqual(report.steps.map(({ exitCode }) => exitCode), [1, 0, 0]);
  assert.equal(report.steps[0].diagnostic, 'request_check_failed');
});

test('live RPC exceptions become diagnostics and later steps still run', async () => {
  const results = await runTechnicalChecks({
    requestCheck,
    compareLive: async () => { throw new Error(`RPC timed out with authorization ${secretCanary}`); },
  });
  const report = buildPilotReport({ results });
  assert.equal(report.technicalChecksPassed, false);
  assert.equal(report.steps[1].source, 'live_testnet');
  assert.equal(report.steps[1].status, 'INCONCLUSIVE');
  assert.equal(report.steps[1].diagnostic, 'timeout');
  assert.equal(report.steps[2].exitCode, 0);
  assert.equal(JSON.stringify(report).includes(secretCanary), false);
});

test('self-test metadata stays internal regardless of supplied confirmation or consent', async () => {
  const results = await runTechnicalChecks({ offline: true, requestCheck });
  const report = buildPilotReport({
    results, feedback: completeFeedback, consentToQuote: true, confirmedExternal: true,
  });
  assert.equal(report.technicalChecksPassed, true);
  assert.equal(report.participantType, 'internal_self_test');
  assert.equal(report.eligibleAsExternalTraction, false);
  assert.equal(report.feedback, null);
  assert.equal(report.consentToQuote, false);
});

test('report construction excludes arbitrary feedback, diagnostics, and environment fields', () => {
  const report = buildPilotReport({
    selfTest: false, confirmedExternal: true, elapsedMs: secretCanary,
    feedback: { ...completeFeedback, interpretation: secretCanary, extra: secretCanary },
    results: [{
      id: 'comparison', exitCode: 1, status: 'INCONCLUSIVE', diagnostic: secretCanary,
      env: { OWNER_SECRET: secretCanary },
      rows: [{ name: 'approved', verdict: secretCanary, ledger: secretCanary, detail: secretCanary }],
    }],
  });
  assert.equal(JSON.stringify(report).includes(secretCanary), false);
  assert.equal(report.feedback.interpretation, null);
  assert.equal(report.feedback.balanceEffect, 'no_change');
  assert.equal(report.steps[1].diagnostic, null);
  assert.equal(report.steps[1].rows[0].ledger, null);
  assert.equal(report.eligibleAsExternalTraction, false);
});

test('external eligibility requires live completion and all four answers, independently of quote consent', async () => {
  const results = await runTechnicalChecks({
    requestCheck,
    compareLive: async () => ({ exitCode: 0, status: 'MATCH' }),
  });
  const options = { selfTest: false, confirmedExternal: true, results, feedback: completeFeedback };
  const report = buildPilotReport(options);
  assert.equal(report.participantType, 'external_developer_self_reported');
  assert.equal(report.eligibleAsExternalTraction, true);
  assert.equal(report.consentToQuote, false);
  assert.equal(buildPilotReport({ ...options, offline: true }).eligibleAsExternalTraction, false);
  assert.equal(buildPilotReport({ ...options, confirmedExternal: false }).eligibleAsExternalTraction, false);
  assert.equal(buildPilotReport({ ...options, feedback: {} }).eligibleAsExternalTraction, false);
});

test('interactive CLI captures four menu choices and quote consent without echoing arbitrary input', () => {
  // Scripted input exercises the prompts as an internal QA run.
  const result = spawnSync(process.execPath, [cli, '--offline'], {
    input: ['yes', 'yes', '', '', '', '1', '1', secretCanary, '1', 'yes', ''].join('\n'),
    encoding: 'utf8', timeout: 20_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal((result.stderr + result.stdout).includes(secretCanary), false);
  const report = JSON.parse(result.stdout);
  assert.equal(report.participantType, 'external_developer_self_reported');
  assert.equal(report.eligibleAsExternalTraction, false);
  assert.equal(report.consentToQuote, true);
  assert.deepEqual(report.feedback, { ...completeFeedback, firstBlocker: null });
});

test('interactive CLI exits without a report when private research consent is declined', () => {
  const result = spawnSync(process.execPath, [cli], {
    input: 'no\n', encoding: 'utf8', timeout: 20_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
});
