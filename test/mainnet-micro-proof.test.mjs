import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as sdk from '@stellar/stellar-sdk';
import { signBrowserVaultX402Entry } from '../live/compare.mjs';
import { computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';
import {
  EXPECTED_WASM_SHA256, MAINNET_NATIVE_SAC, MAINNET_RPC_URLS,
  assertMainnetConfirmed, buildMainnetDescriptor, initMainnetEnv, scrubSecrets,
} from '../scripts/mainnet-micro-proof.mjs';

test('Mainnet safety latch blocks execution unless APG_CONFIRM_MAINNET=YES_SPEND_REAL_XLM', () => {
  assert.throws(() => assertMainnetConfirmed({}), /Mainnet safety latch/);
  assert.throws(() => assertMainnetConfirmed({ APG_CONFIRM_MAINNET: '1' }), /Mainnet safety latch/);
  assert.doesNotThrow(() => assertMainnetConfirmed({ APG_CONFIRM_MAINNET: 'YES_SPEND_REAL_XLM' }));
});

test('initMainnetEnv creates idempotent disposable Mainnet keys and never leaks secrets through scrubSecrets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'apg-mainnet-test-'));
  try {
    const envFile = join(dir, '.env.mainnet');
    const first = initMainnetEnv(envFile);
    assert.equal(first.createdNew, true);
    assert.ok(sdk.StrKey.isValidEd25519PublicKey(first.owner.publicKey()));
    assert.ok(sdk.StrKey.isValidEd25519PublicKey(first.agent.publicKey()));
    assert.ok(sdk.StrKey.isValidEd25519PublicKey(first.merchant.publicKey()));

    const second = initMainnetEnv(envFile);
    assert.equal(second.createdNew, false);
    assert.equal(second.owner.publicKey(), first.owner.publicKey());
    assert.equal(second.agent.publicKey(), first.agent.publicKey());

    assert.throws(() => scrubSecrets({ leak: first.owner.secret() }), /Stellar secret-key pattern/);
    const clean = scrubSecrets({ owner: first.owner.publicKey(), wasm: EXPECTED_WASM_SHA256 });
    assert.ok(clean.includes(first.owner.publicKey()));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Mainnet descriptor binds stellar:pubnet + Mainnet Native XLM SAC and CAP-71 signer works with Networks.PUBLIC', async () => {
  assert.equal(MAINNET_NATIVE_SAC, 'CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA');
  assert.ok(MAINNET_RPC_URLS.includes('https://mainnet.sorobanrpc.com'));
  const merchant = sdk.Keypair.random().publicKey();
  const approved = buildMainnetDescriptor({ merchant, expiryLedger: 66100000 });
  const tamperedQuery = buildMainnetDescriptor({ merchant, expiryLedger: 66100000, query: 'tier=pro' });
  assert.equal(approved.network, 'stellar:pubnet');
  assert.notEqual(computePurchaseCommitment(approved), computePurchaseCommitment(tamperedQuery));

  const vaultId = 'CAFAXY4KCV6KXLEMDQ2B7AY62SY4ZGW7ANBHS3NA42HFDYUXL4RI5ZC4';
  const agent = sdk.Keypair.random();
  const entry = new sdk.xdr.SorobanAuthorizationEntry({
    credentials: sdk.xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new sdk.xdr.SorobanAddressCredentials({
        address: sdk.Address.fromString(vaultId).toScAddress(),
        nonce: sdk.xdr.Int64.fromString('99'),
        signatureExpirationLedger: 66050000,
        signature: sdk.xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new sdk.xdr.SorobanAuthorizedInvocation({
      function: sdk.xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new sdk.xdr.InvokeContractArgs({
          contractAddress: sdk.Address.fromString(MAINNET_NATIVE_SAC).toScAddress(),
          functionName: 'transfer',
          args: [],
        }),
      ),
      subInvocations: [],
    }),
  });
  const signed = await signBrowserVaultX402Entry(sdk, {
    vaultContractId: vaultId,
    agentKeypair: agent,
    invoiceIdHex: 'ab'.repeat(32),
    entry,
    validUntilLedgerSeq: 66050060,
    networkPassphrase: sdk.Networks.PUBLIC,
  });
  assert.equal(signed.credentials.addressV2.signatureExpirationLedger, 66050060);
});

test('GitHub Pilot Issue Form exists and live/public HTML expose #pilotFeedbackLink', () => {
  const issueYaml = readFileSync(
    new URL('../.github/ISSUE_TEMPLATE/developer-pilot-feedback.yml', import.meta.url),
    'utf8',
  );
  assert.match(issueYaml, /External Developer Self-Attestation/);
  assert.match(issueYaml, /Permission to Cite Feedback/);
  const liveHtml = readFileSync(new URL('../live/index.html', import.meta.url), 'utf8');
  assert.match(liveHtml, /id="pilotFeedbackLink"/);
});
