import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { Asset } from '@stellar/stellar-sdk';
import { mandateExpiry, merchant } from '../live/compare.mjs';

function compareWithLedger(sequence) {
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import { Account, rpc } from '@stellar/stellar-sdk';
    rpc.Server.prototype.getLatestLedger = async () => ({ sequence: ${sequence} });
    rpc.Server.prototype.getAccount = async address => new Account(address, '42');
    rpc.Server.prototype.simulateTransaction = async () => ({ latestLedger: ${mandateExpiry} });
    await import('./scripts/compare.mjs');
  `], { cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 10_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /INCONCLUSIVE/);
  return result;
}

test('compare explains demo expiry at startup and during simulation', () => {
  for (const head of [mandateExpiry, mandateExpiry - 1]) {
    const { stderr } = compareWithLedger(head);
    assert.match(stderr, /demo mandate .*expired/i);
    assert.ok(stderr.includes(String(mandateExpiry)));
    assert.match(stderr, /wallet/i);
    assert.match(stderr, /npm run judge -- --offline/);
  }
});

test('compare does not report a bad RPC reading as an expired demo', () => {
  const { stdout, stderr } = compareWithLedger(0);
  assert.match(stdout, /valid latest ledger/);
  assert.doesNotMatch(stderr, /expired|offline/i);
});

test('token deployment logs use the configured asset for both the SAC and deposit', () => {
  // Run only the log expressions. Importing the deployment script would load wallets and submit transactions.
  const source = readFileSync(new URL('../scripts/deploy-token-vault.mjs', import.meta.url), 'utf8');
  const lines = source.split(/\r?\n/).filter(line =>
    line.startsWith('const assetCode =') || line.includes(' SAC (testnet)') || line.startsWith('console.log(`deposit '));
  for (const code of ['APGUSD', 'OTHER']) {
    const logs = [];
    runInNewContext(lines.join('\n'), {
      USDC: new Asset(code, merchant), USDC_SAC: 'sac', depositUSDC: 20, deposit: { txHash: 'tx' },
      console: { log: line => logs.push(line) },
    });
    assert.deepEqual(logs, [`${code} SAC (testnet): sac`, `deposit 20 ${code}: tx`]);
  }
});
