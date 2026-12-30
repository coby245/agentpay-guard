import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import * as sdk from '@stellar/stellar-sdk';
import { verifyPqEvidenceLiveOnChain } from '../scripts/verify-pq-owner-testnet.mjs';

const doc = JSON.parse(readFileSync(new URL('../docs/evidence-v66-pq.json', import.meta.url)));
const { pqOwnerContractId, vaultContractId, tokenSac } = doc.contracts;
const stalled = () => new Promise(() => {});

function instance(address, hash) {
  const executable = hash
    ? { type: 'contractExecutableWasm', wasmHash: Buffer.from(hash, 'hex') }
    : { type: 'contractExecutableStellarAsset' };
  const contract = sdk.Address.fromString(address).toScAddress();
  return { val: { contractData: { contract, val: { instance: { executable } } } } };
}

for (const stage of ['ledger entries', 'simulation', 'Horizon body', 'RPC fallback']) {
  test(`PQ verification stops a stalled ${stage} read and permits a new attempt`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const proto = sdk.rpc.Server.prototype;
    let rpcTimeout;
    const entries = t.mock.method(proto, 'getLedgerEntries', async function () {
      rpcTimeout = this.httpClient.defaults.timeout;
      if (stage === 'ledger entries') return stalled();
      return { entries: [
        instance(pqOwnerContractId, doc.wasm.pqOwnerAccount.sha256),
        instance(vaultContractId, doc.wasm.allowanceGuard.sha256),
        instance(tokenSac),
      ] };
    });
    let views = 0;
    t.mock.method(proto, 'simulateTransaction', async () => {
      if (stage === 'simulation') return stalled();
      const state = views++ === 0 ? {
        key_epoch: doc.pqKeys.finalKeyEpoch,
        public_key_sha256: Buffer.from(doc.pqKeys.rotatedKeyEpoch1.publicKeySha256, 'hex'),
        bound_vault: vaultContractId, recovery_recipient: doc.actors.coldTreasuryRecoveryRecipient,
      } : {
        owner: pqOwnerContractId, agent: doc.actors.rotatedZeroBalanceAgent, token: tokenSac,
        paused: doc.mandateAndSpend.finalVaultPaused, invoice_only: true,
        balance: doc.mandateAndSpend.finalVaultBalanceStroops,
      };
      return { result: { retval: sdk.nativeToScVal(state) } };
    });
    t.mock.method(proto, 'getTransaction', stalled);
    const requests = t.mock.method(globalThis, 'fetch', async () => (
      stage === 'Horizon body' ? { status: 200, json: stalled } : { status: 404 }
    ));

    const reading = verifyPqEvidenceLiveOnChain(doc);
    await setImmediate();
    t.mock.timers.tick(12_000);
    await assert.rejects(Promise.race([reading, setImmediate()]), /timed out/i);
    assert.equal(rpcTimeout, 12_000);
    if (stage === 'Horizon body') {
      assert.equal(requests.mock.calls[0].arguments[1].signal.aborted, true);
    }

    entries.mock.mockImplementation(async () => ({ entries: [] }));
    await assert.rejects(verifyPqEvidenceLiveOnChain(doc), /Failed to fetch live ContractInstance/);
  });
}
