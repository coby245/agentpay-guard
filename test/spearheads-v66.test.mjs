import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  APPROVED_COMMITMENT_HASH,
  ATTACK_PRESETS,
  MAINNET_PROBE_CONFIG,
  buildBrowserPilotReport,
  evaluateCandidateOrder,
  formatOrderProblemDetails,
  runBrowserPilotChecks,
} from '../live/judge-cockpit.mjs';
import {
  PROBLEM_BASE_URI,
  PROBLEM_CONTENT_TYPE,
  toProblemDetails,
} from '../sdk/guarded-fetch.mjs';
import {
  MAINNET_CIRCLE_USDC_SAC,
  checkMainnetReadiness,
  verifyLocalWasm,
} from '../scripts/verify-mainnet-readiness.mjs';
import { MAINNET_NATIVE_SAC } from '../scripts/mainnet-micro-proof.mjs';
import {
  summarizePilotDirectory,
  validatePilotReport,
} from '../scripts/verify-pilot-reports.mjs';

const COMPLETE_FEEDBACK = Object.freeze({
  interpretation: 'request_details',
  balanceEffect: 'no_change',
  firstBlocker: 'none',
  workflowFit: 'before_request',
});

test('RFC 9457 Problem Details: returns null for approved order and structured 402 payloads for Layer 1 & Layer 2 blocks', async () => {
  assert.equal(PROBLEM_CONTENT_TYPE, 'application/problem+json');
  const approvedOrder = ATTACK_PRESETS.find((p) => p.id === 'approved-signal').order;
  const approvedEval = await evaluateCandidateOrder(approvedOrder);
  assert.equal(toProblemDetails(approvedEval), null);
  assert.equal(formatOrderProblemDetails(approvedEval), null);

  // Same-price ?tier=pro tamper -> Layer 2 Soroban MandateMismatch (#16)
  const queryOrder = ATTACK_PRESETS.find((p) => p.id === 'prompt-injected-query').order;
  const queryEval = await evaluateCandidateOrder(queryOrder);
  const sdkProblem = toProblemDetails(queryEval, { approvedCommitment: APPROVED_COMMITMENT_HASH });
  const browserProblem = formatOrderProblemDetails(queryEval);
  assert.deepEqual(browserProblem, sdkProblem);
  assert.equal(sdkProblem.type, `${PROBLEM_BASE_URI}mandate-mismatch`);
  assert.equal(sdkProblem.status, 402);
  assert.equal(sdkProblem.code, 'MandateMismatch');
  assert.equal(sdkProblem.sorobanErrorCode, 16);
  assert.equal(sdkProblem.enforcementLayer, 'layer2_soroban_check_auth');
  assert.equal(sdkProblem.signedStroops, '0');
  assert.deepEqual(sdkProblem.violatedFields, [
    { field: 'query', approved: '', candidate: 'tier=pro' },
  ]);

  // Cross-asset USDC bait -> Layer 1 pre-sign block
  const baitOrder = ATTACK_PRESETS.find((p) => p.id === 'cross-asset-bait').order;
  const baitEval = await evaluateCandidateOrder(baitOrder);
  const baitProblem = formatOrderProblemDetails(baitEval);
  assert.equal(baitProblem.code, 'QuoteAssetMismatch');
  assert.equal(baitProblem.enforcementLayer, 'layer1_sdk_presign');
  assert.equal(baitProblem.signedStroops, '0');

  // guardedFetch rejection compatibility
  const gfReject = toProblemDetails({
    decision: 'reject',
    reason: 'Quote asset differs from the committed asset.',
    commitmentHash: APPROVED_COMMITMENT_HASH,
    purpose: 'premium-market-signal',
  });
  assert.equal(gfReject.status, 402);
  assert.equal(gfReject.code, 'QuoteAssetMismatch');
  assert.equal(gfReject.signedStroops, '0');
});

test('Browser 60s Pilot Trial emits strict pilot-session@1 JSON accepted by verify-pilot-reports', async () => {
  const mockedLiveResults = await runBrowserPilotChecks({
    offline: false,
    sdk: {},
    runComparison: async () => [
      { verdict: 'ACCEPT', ledger: 6282076, detail: '' },
      { verdict: 'MandateMismatch (#16)', ledger: 6282076, detail: '' },
      { verdict: 'MandateMismatch (#16)', ledger: 6282076, detail: '' },
    ],
    comparisonStatus: () => 'MATCH',
  });
  assert.equal(mockedLiveResults.every((s) => s.exitCode === 0), true);

  const report = buildBrowserPilotReport({
    selfTest: false,
    offline: false,
    confirmedExternal: true,
    results: mockedLiveResults,
    elapsedMs: 12450.4,
    feedback: COMPLETE_FEEDBACK,
    consentToQuote: true,
  });
  assert.equal(report.schema, 'agentpay-guard/pilot-session@1');
  assert.equal(report.surface, 'browser_live');
  assert.equal(report.eligibleAsExternalTraction, true);

  const check = validatePilotReport(report);
  assert.equal(check.valid, true, check.errors.join('; '));
  assert.equal(check.recomputedEligible, true);

  // Tampering eligibleAsExternalTraction on an offline report must fail verification
  const offlineResults = await runBrowserPilotChecks({ offline: true });
  const offlineReport = buildBrowserPilotReport({
    selfTest: false,
    offline: true,
    confirmedExternal: true,
    results: offlineResults,
    elapsedMs: 300,
    feedback: COMPLETE_FEEDBACK,
  });
  assert.equal(offlineReport.eligibleAsExternalTraction, false);
  assert.equal(validatePilotReport(offlineReport).valid, true);
  assert.equal(validatePilotReport({ ...offlineReport, eligibleAsExternalTraction: true }).valid, false);

  // Secret canary or email PII must be rejected
  const secretCanary = `S${'A'.repeat(55)}`;
  assert.equal(validatePilotReport({ ...report, extra: secretCanary }).valid, false);
  assert.equal(validatePilotReport({ ...report, extra: 'dev@example.com' }).valid, false);

  // Default repository pilot summary remains strictly 0 external participants
  const tmpEmpty = fs.mkdtempSync(path.join(os.tmpdir(), 'apg-pilot-empty-'));
  try {
    const summary = summarizePilotDirectory(tmpEmpty);
    assert.equal(summary.ok, true);
    assert.equal(summary.externalReportsVerified, 0);
    assert.equal(summary.eligibleExternalTractionCount, 0);
  } finally {
    fs.rmSync(tmpEmpty, { recursive: true, force: true });
  }
});

test('Mainnet readiness verifier matches local WASM and official Stellar Mainnet SAC contract IDs', async () => {
  const wasm = verifyLocalWasm();
  assert.equal(wasm.ok, true);
  assert.equal(wasm.bytes, 28_638);
  assert.equal(MAINNET_PROBE_CONFIG.nativeXlmSac, MAINNET_NATIVE_SAC);
  assert.equal(MAINNET_PROBE_CONFIG.circleUsdcSac, MAINNET_CIRCLE_USDC_SAC);

  const offlineReport = await checkMainnetReadiness({ offline: true });
  assert.equal(offlineReport.ok, true);
  assert.equal(offlineReport.mainnetEvidenceRecorded, true);
  assert.equal(offlineReport.mainnetDeploymentStatus, 'recorded_offline_unverified');

  const tmpUnrecorded = fs.mkdtempSync(path.join(os.tmpdir(), 'apg-mainnet-unrec-'));
  fs.mkdirSync(path.join(tmpUnrecorded, 'contracts'), { recursive: true });
  fs.copyFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../contracts/allowance-guard.wasm'),
    path.join(tmpUnrecorded, 'contracts/allowance-guard.wasm'),
  );
  try {
    const emptyMainnetReport = await checkMainnetReadiness({ repoRoot: tmpUnrecorded, offline: true });
    assert.equal(emptyMainnetReport.ok, true);
    assert.equal(emptyMainnetReport.mainnetEvidenceRecorded, false);
    assert.equal(emptyMainnetReport.mainnetDeploymentStatus, 'awaiting_mainnet_run');
  } finally {
    fs.rmSync(tmpUnrecorded, { recursive: true, force: true });
  }
});
