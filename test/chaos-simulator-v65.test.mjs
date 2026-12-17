import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CHAOS_COMMITMENT, CHAOS_SCENARIOS, hashChaosCommitment, runChaosSuite } from '../live/chaos.mjs';
import { computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';

const expectedIds = [
  'cross-asset-quote', 'cross-network-quote', 'payee-substitution', 'quote-price-jump',
  'split-brain-stream-drop', 'refund-rpc-timeout-recovery', 'thundering-herd-1stroop',
  'utc-midnight-rollover', 'stalled-checkout-cancel-invoice', 'midday-cap-cut-key-rotation',
  'multi-op-envelope-replay', 'unicode-hidden-directive',
];
const modelReport = await runChaosSuite();
const cli = fileURLToPath(new URL('../scripts/simulate-chaos.mjs', import.meta.url));

test('scenario catalog has exactly twelve ordered and unique entries', () => {
  assert.deepEqual(CHAOS_SCENARIOS.map(({ id }) => id), expectedIds);
  assert.deepEqual(CHAOS_SCENARIOS.map(({ number }) => number), expectedIds.map((_, i) => i + 1));
  assert.ok(CHAOS_SCENARIOS.every(({ title, layer }) => title && layer));
});

test('the model report is JSON-safe and records zero loss, lost receipts and cap overruns', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(modelReport)), modelReport);
  assert.equal(modelReport.version, '6.5.0');
  assert.equal(modelReport.ok, true);
  assert.equal(modelReport.passedCount, 12);
  assert.equal(modelReport.totalCount, 12);
  assert.equal(modelReport.unrecoveredLossStroops, '0');
  assert.equal(modelReport.lostReceipts, 0);
  assert.equal(modelReport.capOverruns, 0);
  assert.ok(modelReport.elapsedMs >= 0);
});

for (const [index, id] of expectedIds.entries()) {
  test(`model holds invariants for ${id}`, () => {
    const result = modelReport.scenarios[index];
    assert.equal(result.id, id);
    assert.equal(result.pass, true, result.detail);
    assert.equal(result.verdict, 'HELD');
    assert.ok(result.invariantsChecked >= 6);
  });
}

const faultReasons = [
  /reached signing/, /reached signing/, /reached signing/, /reached signing/,
  /receipt was lost/, /erased the refund hash/, /12 workers won/, /settlement day/,
  /accepted its old proof/, /accepted the old proof/, /envelope released data/, /escaped detection/,
];

for (const [index, id] of expectedIds.entries()) {
  test(`fault injection fails only ${id}`, async () => {
    const report = await runChaosSuite({ injectFault: id });
    assert.equal(report.ok, false);
    assert.equal(report.passedCount, 11);
    assert.deepEqual(report.scenarios.filter(({ pass }) => !pass).map((scenario) => scenario.id), [id]);
    assert.equal(report.scenarios[index].verdict, 'FAILED');
    assert.match(report.scenarios[index].detail, faultReasons[index]);
  });
}

test('fault metrics are calculated from the affected financial state', async () => {
  const [stream, refund, contention] = await Promise.all([
    runChaosSuite({ injectFault: 'split-brain-stream-drop' }),
    runChaosSuite({ injectFault: 'refund-rpc-timeout-recovery' }),
    runChaosSuite({ injectFault: 'thundering-herd-1stroop' }),
  ]);
  assert.equal(stream.unrecoveredLossStroops, '15000000');
  assert.equal(stream.lostReceipts, 1);
  assert.equal(refund.unrecoveredLossStroops, '0');
  assert.equal(refund.lostReceipts, 1);
  assert.equal(contention.capOverruns, 11);
});

test('invalid fault selector fails closed', async () => {
  await assert.rejects(runChaosSuite({ injectFault: 'typo' }), /Unknown chaos scenario/);
});

test('WebCrypto commitment v2 matches the SDK for canonical UTF-8 values', async () => {
  const descriptor = { ...CHAOS_COMMITMENT, sku: 'Tín hiệu 🔎' };
  assert.equal(await hashChaosCommitment(descriptor), computePurchaseCommitment(descriptor));
  assert.equal(await hashChaosCommitment(), 'd146c4eb7fca39a1773b90a4e57e6a86a32bf02cd3cdecdea37525e51e828b96');
  assert.notEqual(await hashChaosCommitment(), await hashChaosCommitment(descriptor));
});

function runCli(t, args, nodeArgs = []) {
  const dir = mkdtempSync(join(tmpdir(), 'agentpay-chaos-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = spawnSync(process.execPath, [...nodeArgs, cli, ...args], {
    encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, AGENTPAY_DATA_DIR: dir, TMP: dir, TEMP: dir, TMPDIR: dir },
  });
  assert.ifError(run.error);
  assert.equal(run.signal, null);
  assert.equal(run.stderr, '');
  assert.deepEqual(readdirSync(dir), [], 'CLI must clean up its isolated data directory');
  return { status: run.status, report: JSON.parse(run.stdout) };
}

test('CLI browser mode exits zero with a standalone model report', (t) => {
  const { status, report } = runCli(t, ['--browser-model-only']);
  assert.equal(status, 0, JSON.stringify(report));
  assert.equal(report.mode, 'browser-model-only');
  assert.equal(report.ok, true);
  assert.equal(report.passedCount, 12);
  assert.equal(report.integration, null);
});

test('CLI full mode exits zero only with the model and the Node integration passing', (t) => {
  const { status, report } = runCli(t, []);
  assert.equal(status, 0, JSON.stringify(report.integration ?? report));
  assert.equal(report.mode, 'full');
  assert.equal(report.ok, true);
  assert.equal(report.passedCount, 12);
  assert.equal(report.integration.ok, true);
  assert.deepEqual(report.integration.checks.map(({ id }) => id), ['commitment-v2-parity', ...expectedIds]);
  assert.ok(report.integration.checks.every(({ pass }) => pass));
});

test('CLI unknown flags exit one with a JSON diagnostic', (t) => {
  const { status, report } = runCli(t, ['--typo']);
  assert.equal(status, 1);
  assert.equal(report.ok, false);
  assert.match(report.error, /Usage:/);
});

test('CLI exits one and retains the scenario report when a model invariant fails', (t) => {
  const preload = new URL('data:text/javascript,' + encodeURIComponent(`
    const subtle = globalThis.crypto.subtle;
    const digest = subtle.digest.bind(subtle);
    let calls = 0;
    subtle.digest = (...args) => {
      if (++calls === 1) throw new Error('Simulated WebCrypto failure');
      return digest(...args);
    };
  `));
  const { status, report } = runCli(t, ['--browser-model-only'], ['--import', preload.href]);
  assert.equal(status, 1);
  assert.equal(report.ok, false);
  assert.equal(report.passedCount, 11);
  assert.equal(report.scenarios[0].pass, false);
  assert.match(report.scenarios[0].detail, /Simulated WebCrypto failure/);
});
