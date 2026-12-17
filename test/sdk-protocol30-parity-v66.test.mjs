import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import * as sdk from '@stellar/stellar-sdk';
import { cases, comparisonStatus, contractId, merchant, runComparison } from '../live/compare.mjs';
import { NATIVE_SAC, readContractState, rpc } from '../src/contract.mjs';
import { horizon, payXLM } from '../src/stellar.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const vectors = JSON.parse(read('../testdata/vectors-v64.json'));
const evidence = JSON.parse(read('../docs/evidence-v64-flagship.json'));
const hex = (bytes) => Buffer.from(bytes).toString('hex');
const ledger = 6276148;

test('root, x402 and browser assets use the same locked SDK release', () => {
  const root = JSON.parse(read('../package-lock.json'));
  const x402 = JSON.parse(read('../x402/package-lock.json'));
  const sdkPath = 'node_modules/@stellar/stellar-sdk';
  assert.equal(root.packages[''].dependencies['@stellar/stellar-sdk'], '^17.5.0');
  assert.equal(root.packages[''].dependencies['@stellar/stellar-sdk'], x402.packages[''].dependencies['@stellar/stellar-sdk']);
  assert.equal(root.packages[sdkPath].version, x402.packages[sdkPath].version);
  assert.equal(root.packages[sdkPath].integrity, x402.packages[sdkPath].integrity);

  const installed = new URL('../node_modules/@stellar/stellar-sdk/', import.meta.url);
  assert.equal(JSON.parse(readFileSync(new URL('package.json', installed), 'utf8')).version, root.packages[sdkPath].version);
  const original = readFileSync(new URL('dist/stellar-sdk.min.js', installed), 'utf8').replaceAll('\r\n', '\n');
  const vendored = read('../live/stellar-sdk.min.js').replaceAll('\r\n', '\n');
  assert.equal(vendored, original.replace(/\/\/# sourceMappingURL=[^\n]+\n?$/, ''));
});

test('src/stellar.mjs builds and signs a classic Testnet payment with the upgraded Horizon client', async (t) => {
  const signer = sdk.Keypair.fromRawEd25519Seed(Buffer.alloc(32, 11));
  assert.ok(horizon instanceof sdk.Horizon.Server);
  t.mock.method(horizon, 'loadAccount', async (publicKey) => {
    assert.equal(publicKey, signer.publicKey());
    return new sdk.Account(publicKey, '42');
  });
  let recordedHash;
  t.mock.method(horizon, 'submitTransaction', async (tx) => {
    const decoded = new sdk.Transaction(tx.toXDR(), sdk.Networks.TESTNET);
    assert.equal(decoded.source, signer.publicKey());
    assert.equal(decoded.sequence, '43');
    assert.equal(decoded.operations[0].destination, merchant);
    assert.equal(decoded.operations[0].amount, '1.5000000');
    assert.ok(decoded.operations[0].asset.isNative());
    assert.equal(signer.verify(decoded.hash(), decoded.signatures[0].signature), true);
    assert.equal(hex(decoded.hash()), recordedHash);
    return { hash: recordedHash };
  });
  assert.deepEqual(await payXLM({
    fromKeypair: signer,
    destination: merchant,
    amountXLM: 1.5,
    beforeSubmit(hash) { recordedHash = hash; },
  }), { hash: recordedHash });
});

test('src/contract.mjs builds get_state and decodes its Protocol 30 return value', async (t) => {
  assert.ok(rpc instanceof sdk.rpc.Server);
  assert.equal(NATIVE_SAC, evidence.mandate.descriptor.asset);
  t.mock.method(rpc, 'getAccount', async () => new sdk.Account(merchant, '42'));
  t.mock.method(rpc, 'simulateTransaction', async (tx) => {
    const invoke = new sdk.Transaction(tx.toXDR(), sdk.Networks.TESTNET).operations[0].func.value;
    assert.equal(sdk.Address.fromScAddress(invoke.contractAddress).toString(), contractId);
    assert.equal(String(invoke.functionName), 'get_state');
    assert.deepEqual(tx.signatures, []);
    const retval = sdk.nativeToScVal({
      owner: merchant, agent: merchant, token: NATIVE_SAC,
      per_tx_cap: 30_000_000n, daily_cap: 90_000_000n, spent_today: 15_000_000n,
      remaining_today: 75_000_000n, balance: 100_000_000n, paused: false, invoice_only: true,
    });
    return { latestLedger: ledger, result: { retval } };
  });
  const state = await readContractState(contractId, merchant);
  assert.equal(state.latestLedger, ledger);
  assert.equal(state.balanceXLM, 10);
  assert.equal(state.remainingTodayXLM, 7.5);
  assert.equal(state.invoiceOnly, true);
});

test('live/compare.mjs accepts an SDK 17 ScVal and rejects both altered orders', async () => {
  class FixtureServer extends sdk.rpc.Server {
    async getLatestLedger() { return { sequence: ledger }; }
    async getAccount() { return new sdk.Account(merchant, '42'); }

    async simulateTransaction(tx) {
      const decoded = new sdk.Transaction(tx.toXDR(), sdk.Networks.TESTNET);
      assert.deepEqual(decoded.signatures, []);
      const invoke = decoded.operations[0].func.value;
      assert.equal(String(invoke.functionName), 'register_invoice');
      assert.equal(sdk.scValToNative(invoke.args[1]), 15_000_000n);
      const hash = hex(sdk.scValToNative(invoke.args[2]));
      assert.ok(cases.some((item) => item.hash === hash));
      return hash === cases[0].hash
        ? { latestLedger: ledger, result: { retval: sdk.nativeToScVal(Buffer.alloc(32), { type: 'bytes' }) } }
        : { latestLedger: ledger, error: 'HostError: Error(Contract, #16)' };
    }
  }

  const rows = await runComparison({ ...sdk, rpc: { ...sdk.rpc, Server: FixtureServer } }, undefined, { maxAttempts: 1 });
  assert.deepEqual(rows.map(({ verdict, detail }) => detail ?? verdict), cases.map(({ expected }) => expected));
  assert.equal(comparisonStatus(rows), 'MATCH');
});

const browserGlobal = {
  TextEncoder, TextDecoder, URL, URLSearchParams, Uint8Array,
  Event, EventTarget, fetch, Headers, Request, Response, AbortController,
  setTimeout, clearTimeout, atob, btoa, crypto: globalThis.crypto,
};
browserGlobal.window = browserGlobal;
runInNewContext(read('../live/stellar-sdk.min.js'), browserGlobal);
const { StellarSdk: browserSdk } = browserGlobal.window;

for (const [runtime, runtimeSdk] of [['Node', sdk], ['browser UMD', browserSdk]]) {
  test(`${runtime} decodes a muxed contract address (CAP-84)`, () => {
    const address = runtimeSdk.encodeMuxedContractAddress(contractId, '123');
    assert.equal(runtimeSdk.StrKey.isValidMuxedContract(address), true);
    assert.equal(runtimeSdk.extractBaseAddress(address), contractId);
    assert.equal(runtimeSdk.Address.fromString(address).toString(), address);
    assert.ok(new runtimeSdk.rpc.Server('https://soroban-testnet.stellar.org'));
    const op = new runtimeSdk.Contract(contractId).call('get_state');
    const tx = new runtimeSdk.TransactionBuilder(new runtimeSdk.Account(merchant, '42'), {
      fee: '100', networkPassphrase: runtimeSdk.Networks.TESTNET,
    }).addOperation(op).setTimeout(60).build();
    assert.equal(new runtimeSdk.Transaction(tx.toXDR(), runtimeSdk.Networks.TESTNET).source, merchant);
  });

  test(`${runtime} round-trips CAP-71 authorization and verifies the recorded Ed25519 signature`, () => {
    const fixture = vectors.x402;
    const settlement = evidence.httpX402UsdcVault;
    const tx = new runtimeSdk.FeeBumpTransaction(fixture.envelopeXdr, runtimeSdk.Networks.TESTNET);
    const entry = tx.innerTransaction.operations[0].auth[0];
    const encoded = entry.toXDR('base64');
    const decoded = runtimeSdk.xdr.SorobanAuthorizationEntry.fromXDR(encoded, 'base64');
    assert.equal(decoded.toXDR('base64'), encoded);
    assert.equal(decoded.credentials.type, 'sorobanCredentialsAddressV2');
    const credentials = decoded.credentials.addressV2;
    assert.equal(runtimeSdk.Address.fromScAddress(credentials.address).toString(), settlement.contractId);
    const [{ val: invoice }, { val: signature }] = credentials.signature.map;
    assert.equal(hex(runtimeSdk.scValToNative(invoice)), fixture.invoiceId);

    const preimage = runtimeSdk.buildAuthorizationEntryPreimage(
      decoded, credentials.signatureExpirationLedger, runtimeSdk.Networks.TESTNET,
    ).toXDR();
    assert.equal(hex(preimage), fixture.authPreimageHex);
    const payload = createHash('sha256').update(preimage).digest();
    assert.equal(hex(payload), fixture.authPayloadHash);
    const digest = createHash('sha256').update('agentpay-x402-v1').update(payload)
      .update(Buffer.from(fixture.invoiceId, 'hex')).digest();
    assert.equal(hex(digest), fixture.signingDigest);
    const agent = runtimeSdk.Keypair.fromPublicKey(settlement.zeroBalanceAgentPublicKey);
    assert.equal(agent.verify(digest, runtimeSdk.scValToNative(signature)), true);
    digest[0] ^= 1;
    assert.equal(agent.verify(digest, runtimeSdk.scValToNative(signature)), false);
  });
}
