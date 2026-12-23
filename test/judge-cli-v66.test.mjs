import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../scripts/judge.mjs', import.meta.url));
const evidence = JSON.parse(readFileSync(new URL('../docs/evidence-v64-flagship.json', import.meta.url), 'utf8'));

function invoke(...args) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 30_000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

test('judge --offline --json verifies local artifacts and counts only the 12 executed Chaos checks', () => {
  const { status, stdout, stderr } = invoke('--offline', '--json');
  assert.equal(status, 0, stderr || stdout);
  assert.equal(stderr, '');
  const report = JSON.parse(stdout);
  assert.equal(report.version, '6.6.0');
  assert.equal(report.ok, true);
  assert.equal(report.mode, 'offline');
  assert.equal(report.totalChecks, 31);
  assert.equal(report.passedChecks, 12);
  assert.equal(report.skippedChecks, 19);
  assert.equal(report.ledger, null);
  assert.ok(Number.isFinite(Date.parse(report.timestampIso)));
  assert.match(report.headline, /12 \/ 12 Offline Chaos Checks Held.*19 Live Testnet Checks Skipped/);
  assert.match(report.pilotDisclosure, /^1 external developer has self-reported a pilot run \(not independently verified\)/);
  assert.equal(report.web.command, 'npm run live');
  for (const [name, total] of Object.entries({ vault: 1, comparison: 3, capabilities: 5, drills: 10 })) {
    const group = report.stages[name];
    assert.equal(group.status, 'skipped', name);
    assert.equal(group.passed, 0, name);
    assert.equal(group.total, total, name);
  }
  assert.equal(report.onChainEvidence.status, 'skipped');
  assert.equal(report.onChainEvidence.total, 17);
  assert.equal(report.onChainEvidence.passed, 0);

  const { status: chaosStatus, details: chaos } = report.stages.chaos;
  assert.equal(chaosStatus, 'pass');
  assert.equal(chaos.scenarios.length, 12);
  assert.equal(new Set(chaos.scenarios.map(({ id }) => id)).size, 12);
  assert.ok(chaos.scenarios.every(({ pass, verdict }) => pass === true && verdict === 'HELD'));
  assert.equal(chaos.unrecoveredLossStroops, '0');
  assert.equal(chaos.lostReceipts, 0);
  assert.equal(chaos.capOverruns, 0);

  const { commitments, pilotFixture, signature } = report.local;
  assert.equal(commitments.ok, true);
  assert.deepEqual(commitments.hashes, evidence.comparison.cases.map(({ hash }) => hash));
  assert.deepEqual(commitments.wasm, { sha256: evidence.wasm.sha256, bytes: evidence.wasm.bytes });
  assert.equal(signature.ok, true);
  assert.equal(signature.algorithm, 'Ed25519');
  assert.equal(signature.txHash, evidence.httpX402UsdcVault.settleTxHash);
  assert.match(signature.signingDigest, /^[0-9a-f]{64}$/);
  assert.equal(pilotFixture.ok, true);
  assert.equal(pilotFixture.version, '6.6');
  assert.equal(pilotFixture.participantType, 'internal_self_test');
  assert.equal(pilotFixture.eligibleAsExternalTraction, false);
  const requestCheck = pilotFixture.steps.find(({ id }) => id === 'request_check');
  assert.equal(requestCheck.source, 'in_process_sdk');
  assert.equal(Object.hasOwn(requestCheck, 'commandExitCodes'), false);
  assert.equal(pilotFixture.steps.find(({ id }) => id === 'comparison').source, 'recorded_fixture');
  assert.doesNotMatch(stdout, /S[A-Z2-7]{55}/);
});

test('judge --help documents both modes and the web entry point', () => {
  const { status, stdout, stderr } = invoke('--help');
  assert.equal(status, 0, stderr);
  assert.match(stdout, /--offline/);
  assert.match(stdout, /--json/);
  assert.match(stdout, /npm run live/);
});

test('judge --json rejects an unknown option with a machine-readable failure', () => {
  const { status, stdout, stderr } = invoke('--json', '--unknown');
  assert.equal(status, 1);
  assert.equal(stderr, '');
  const failure = JSON.parse(stdout);
  assert.equal(failure.ok, false);
  assert.match(failure.detail, /--unknown/);
});
