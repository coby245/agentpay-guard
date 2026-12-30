import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Address, scValToNative } from '@stellar/stellar-sdk';
import { discoverEvidenceTargets, runExtendTtl } from '../scripts/extend-ttl.mjs';

const targets = discoverEvidenceTargets();
const xlm = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const usdc = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';

test('each tracked vault has a persistent Balance(vault) key on the correct token contract', () => {
  assert.equal(targets.length, 7);
  for (const target of targets) {
    const balances = target.extraKeys.filter((item) => item.label === 'Balance(vault)');
    if (target.label === 'evidence-v66-pq-owner') {
      assert.equal(balances.length, 0);
      continue;
    }
    assert.equal(balances.length, 1, target.label);
    const data = balances[0].key.contractData;
    assert.equal(data.durability.name, 'persistent');
    assert.equal(Address.fromScAddress(data.contract).toString(), target.label.includes('usdc') ? usdc : xlm);
    assert.deepEqual(scValToNative(data.key), ['Balance', target.contractId]);
  }
});

test('dry run reads only ledger entries and skips a missing token balance', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(globalThis, 'fetch', () => assert.fail('Preview must not fund a rent payer'));
  const target = targets.find((item) => item.label === 'evidence-v64-xlm');
  const balance = target.extraKeys.find((item) => item.label === 'Balance(vault)').key.toXDR('base64');
  for (const present of [true, false]) {
    const rpc = {
      async getLedgerEntries(...keys) {
        assert.ok(keys.some((key) => key.toXDR('base64') === balance));
        return {
          latestLedger: 100,
          entries: keys.filter((key) => present || key.toXDR('base64') !== balance)
            .map((key) => ({ key, liveUntilLedgerSeq: 120 })),
        };
      },
    };
    const [plan] = await runExtendTtl(['--dry-run', target.contractId], rpc);
    assert.equal(plan.contractId, target.contractId);
    assert.equal(plan.wouldExtend.includes('Balance(vault)'), present);
    assert.ok(plan.wouldExtend.includes('Mandate(flagship)'));
    assert.equal(plan.before.find((entry) => entry.label === 'Balance(vault)').present, present);
  }
});

test('dry run still rejects missing required contract records', async () => {
  const target = targets.find((item) => item.label === 'evidence-v66-mpp');
  const rpc = { getLedgerEntries: async () => ({ latestLedger: 100, entries: [] }) };
  await assert.rejects(runExtendTtl(['--dry-run', target.contractId], rpc), /missing expected ledger entries.*Invoice\(mpp\)/);
});
