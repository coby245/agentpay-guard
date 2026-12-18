import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as sdk from '@stellar/stellar-sdk';
import {
  ML_DSA_65_PUBLIC_KEY_BYTES,
  ML_DSA_65_SIGNATURE_BYTES,
  PQ_FIPS204_CONTEXT,
  authorizePqOwnerEntry,
  buildPqAuthProofScVal,
  computePqAuthSigningDigest,
  computePqInitPopDigest,
  computePqRotatePopDigest,
  decodePqAuthProofScVal,
  generateMlDsa65Keypair,
  importMlDsa65PublicKey,
  isDegenerateMlDsa65PublicKey,
  sha256Hex,
  signMlDsa65Digest,
  verifyMlDsa65Digest,
} from '../sdk/pq-owner.mjs';
import {
  EXPECTED_VAULT_WASM_SHA256,
  verifyPqEvidenceOffline,
} from '../scripts/verify-pq-owner-testnet.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeContractAddress() {
  return sdk.StrKey.encodeContract(crypto.randomBytes(32));
}

function makeInvocation(contractId, fnName = 'set_paused') {
  return new sdk.xdr.SorobanAuthorizedInvocation({
    function: sdk.xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new sdk.xdr.InvokeContractArgs({
        contractAddress: sdk.Address.fromString(contractId).toScAddress(),
        functionName: fnName,
        args: [sdk.xdr.ScVal.scvBool(true)],
      }),
    ),
    subInvocations: [],
  });
}

test('FIPS 204 ML-DSA-65 keygen, context binding, and degenerate key rejection', () => {
  const kp1 = generateMlDsa65Keypair();
  const kp2 = generateMlDsa65Keypair();
  assert.equal(kp1.rawPublicKey.length, ML_DSA_65_PUBLIC_KEY_BYTES);
  assert.equal(kp1.publicKeyHex.length, ML_DSA_65_PUBLIC_KEY_BYTES * 2);
  assert.equal(isDegenerateMlDsa65PublicKey(kp1.rawPublicKey), false);

  const digest = crypto.randomBytes(32);
  const sig = signMlDsa65Digest(digest, kp1.privateKeyObject);
  assert.equal(sig.length, ML_DSA_65_SIGNATURE_BYTES);
  assert.equal(verifyMlDsa65Digest(digest, sig, kp1.rawPublicKey), true);
  assert.equal(verifyMlDsa65Digest(digest, sig, kp2.rawPublicKey), false);
  assert.equal(
    verifyMlDsa65Digest(digest, sig, kp1.rawPublicKey, Buffer.from('wrong-context', 'utf8')),
    false,
  );

  // Flip 1 bit inside the 3,309-byte FIPS 204 signature
  const corrupted = Buffer.from(sig);
  corrupted[1650] ^= 0x01;
  assert.equal(verifyMlDsa65Digest(digest, corrupted, kp1.rawPublicKey), false);

  // Oversized FIPS 204 context (> 255 bytes) rejected per FIPS 204 Section 5.2
  assert.throws(
    () => signMlDsa65Digest(digest, kp1.privateKeyObject, Buffer.alloc(256, 0x61)),
    RangeError,
  );
  assert.equal(PQ_FIPS204_CONTEXT.length <= 255, true);

  // Degenerate constant-byte 1,952B keys rejected across all entrypoints
  for (const fill of [0x00, 0xaa, 0xff]) {
    const dummy = Buffer.alloc(ML_DSA_65_PUBLIC_KEY_BYTES, fill);
    assert.equal(isDegenerateMlDsa65PublicKey(dummy), true);
    assert.throws(() => importMlDsa65PublicKey(dummy), TypeError);
    assert.throws(
      () => computePqInitPopDigest({
        recoveryRecipient: sdk.Keypair.random().publicKey(),
        publicKey: dummy,
      }),
      TypeError,
    );
  }
});

test('Init PoP, Rotate PoP, and Auth signing digests bind network, contract, and uint64 key_epoch', () => {
  const kp = generateMlDsa65Keypair();
  const pqOwner = makeContractAddress();
  const otherPqOwner = makeContractAddress();
  const recovery = sdk.Keypair.random().publicKey();
  const payload = crypto.randomBytes(32);

  const initTestnet = computePqInitPopDigest({
    networkPassphrase: sdk.Networks.TESTNET,
    recoveryRecipient: recovery,
    publicKey: kp.rawPublicKey,
  });
  const initPubnet = computePqInitPopDigest({
    networkPassphrase: sdk.Networks.PUBLIC,
    recoveryRecipient: recovery,
    publicKey: kp.rawPublicKey,
  });
  assert.notDeepEqual(initTestnet, initPubnet);

  const rot1 = computePqRotatePopDigest({
    networkPassphrase: sdk.Networks.TESTNET,
    pqOwnerContractId: pqOwner,
    nextEpoch: 1n,
    newPublicKey: kp.rawPublicKey,
  });
  const rot2 = computePqRotatePopDigest({
    networkPassphrase: sdk.Networks.TESTNET,
    pqOwnerContractId: pqOwner,
    nextEpoch: 2n,
    newPublicKey: kp.rawPublicKey,
  });
  assert.notDeepEqual(rot1, rot2);

  const authEpoch0 = computePqAuthSigningDigest({
    networkPassphrase: sdk.Networks.TESTNET,
    pqOwnerContractId: pqOwner,
    keyEpoch: 0n,
    authPayloadHash: payload,
  });
  const authEpochMax = computePqAuthSigningDigest({
    networkPassphrase: sdk.Networks.TESTNET,
    pqOwnerContractId: pqOwner,
    keyEpoch: 0xffff_ffff_ffff_ffffn,
    authPayloadHash: payload,
  });
  const authOtherContract = computePqAuthSigningDigest({
    networkPassphrase: sdk.Networks.TESTNET,
    pqOwnerContractId: otherPqOwner,
    keyEpoch: 0n,
    authPayloadHash: payload,
  });
  assert.notDeepEqual(authEpoch0, authEpochMax);
  assert.notDeepEqual(authEpoch0, authOtherContract);

  assert.throws(
    () => computePqAuthSigningDigest({
      pqOwnerContractId: pqOwner,
      keyEpoch: -1n,
      authPayloadHash: payload,
    }),
    RangeError,
  );
  assert.throws(
    () => computePqAuthSigningDigest({
      pqOwnerContractId: pqOwner,
      keyEpoch: 0x1_0000_0000_0000_0000n,
      authPayloadHash: payload,
    }),
    RangeError,
  );
});

test('CAP-71 V1 and V2 SorobanAuthorizationEntry signing and PqAuthProof ScVal codec', () => {
  const kp = generateMlDsa65Keypair();
  const pqOwner = makeContractAddress();
  const vault = makeContractAddress();
  const wrongContract = makeContractAddress();
  const nonce = sdk.xdr.Int64.fromString('987654321');
  const rootInvocation = makeInvocation(vault, 'set_paused');

  // 1. V1 `sorobanCredentialsAddress`
  const v1Entry = new sdk.xdr.SorobanAuthorizationEntry({
    credentials: sdk.xdr.SorobanCredentials.sorobanCredentialsAddress(
      new sdk.xdr.SorobanAddressCredentials({
        address: sdk.Address.fromString(pqOwner).toScAddress(),
        nonce,
        signatureExpirationLedger: 0,
        signature: sdk.xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation,
  });
  const signedV1 = authorizePqOwnerEntry({
    entry: v1Entry,
    pqOwnerContractId: pqOwner,
    keyEpoch: 3n,
    privateKeyObject: kp.privateKeyObject,
    validUntilLedgerSeq: 6_500_000,
    networkPassphrase: sdk.Networks.TESTNET,
  });
  const v1Creds = typeof signedV1.entry.credentials === 'function' ? signedV1.entry.credentials() : signedV1.entry.credentials;
  const v1Addr = typeof v1Creds.address === 'function' ? v1Creds.address() : v1Creds.address;
  const v1Sig = typeof v1Addr.signature === 'function' ? v1Addr.signature() : v1Addr.signature;
  const decodedV1 = decodePqAuthProofScVal(v1Sig);
  assert.equal(decodedV1.keyEpoch, 3n);
  assert.equal(decodedV1.signature.length, ML_DSA_65_SIGNATURE_BYTES);
  assert.equal(
    verifyMlDsa65Digest(
      Buffer.from(signedV1.signingDigestHex, 'hex'),
      decodedV1.signature,
      kp.rawPublicKey,
    ),
    true,
  );

  // 2. Protocol 30 CAP-71 V2 `sorobanCredentialsAddressV2`
  if (typeof sdk.xdr.SorobanCredentials.sorobanCredentialsAddressV2 === 'function') {
    const V2Ctor = sdk.xdr.SorobanAddressCredentialsV2 ?? sdk.xdr.SorobanAddressCredentials;
    const v2Entry = new sdk.xdr.SorobanAuthorizationEntry({
      credentials: sdk.xdr.SorobanCredentials.sorobanCredentialsAddressV2(
        new V2Ctor({
          address: sdk.Address.fromString(pqOwner).toScAddress(),
          nonce,
          signatureExpirationLedger: 0,
          signature: sdk.xdr.ScVal.scvVoid(),
        }),
      ),
      rootInvocation,
    });
    const signedV2 = authorizePqOwnerEntry({
      entry: v2Entry,
      pqOwnerContractId: pqOwner,
      keyEpoch: 7n,
      privateKeyObject: kp.privateKeyObject,
      validUntilLedgerSeq: 6_500_100,
      networkPassphrase: sdk.Networks.TESTNET,
    });
    const v2Creds = typeof signedV2.entry.credentials === 'function' ? signedV2.entry.credentials() : signedV2.entry.credentials;
    const v2Addr = typeof v2Creds.addressV2 === 'function' ? v2Creds.addressV2() : v2Creds.addressV2;
    const v2Sig = typeof v2Addr.signature === 'function' ? v2Addr.signature() : v2Addr.signature;
    const decodedV2 = decodePqAuthProofScVal(v2Sig);
    assert.equal(decodedV2.keyEpoch, 7n);
    assert.equal(
      verifyMlDsa65Digest(
        Buffer.from(signedV2.signingDigestHex, 'hex'),
        decodedV2.signature,
        kp.rawPublicKey,
      ),
      true,
    );
  }

  // 3. Reject mismatched signer contract address & invalid ledger sequence
  assert.throws(
    () => authorizePqOwnerEntry({
      entry: v1Entry,
      pqOwnerContractId: wrongContract,
      keyEpoch: 0n,
      privateKeyObject: kp.privateKeyObject,
      validUntilLedgerSeq: 6_500_000,
    }),
    TypeError,
  );
  assert.throws(
    () => authorizePqOwnerEntry({
      entry: v1Entry,
      pqOwnerContractId: pqOwner,
      keyEpoch: 0n,
      privateKeyObject: kp.privateKeyObject,
      validUntilLedgerSeq: 0,
    }),
    RangeError,
  );

  // 4. Reject malformed PqAuthProof ScVal maps
  const validScVal = buildPqAuthProofScVal({
    keyEpoch: 1n,
    signature: Buffer.alloc(ML_DSA_65_SIGNATURE_BYTES, 0x42),
  });
  assert.equal(decodePqAuthProofScVal(validScVal).keyEpoch, 1n);
  const badLenScVal = sdk.xdr.ScVal.scvMap([
    new sdk.xdr.ScMapEntry({
      key: sdk.xdr.ScVal.scvSymbol('key_epoch'),
      val: sdk.xdr.ScVal.scvU64(sdk.xdr.Uint64.fromString('1')),
    }),
    new sdk.xdr.ScMapEntry({
      key: sdk.xdr.ScVal.scvSymbol('signature'),
      val: sdk.xdr.ScVal.scvBytes(Buffer.alloc(64, 0x42)),
    }),
  ]);
  assert.throws(() => decodePqAuthProofScVal(badLenScVal), TypeError);
});

test('Frozen AllowanceGuard WASM remains byte-for-byte untouched and recorded PQ evidence verifies offline', () => {
  const vaultWasm = fs.readFileSync(path.resolve(REPO_ROOT, 'contracts/allowance-guard.wasm'));
  assert.equal(vaultWasm.length, 28_638);
  assert.equal(sha256Hex(vaultWasm), EXPECTED_VAULT_WASM_SHA256);

  const pqEvidencePath = path.resolve(REPO_ROOT, 'docs/evidence-v66-pq.json');
  if (!fs.existsSync(pqEvidencePath)) return;

  const pqWasm = fs.readFileSync(path.resolve(REPO_ROOT, 'contracts/pq-owner-account.wasm'));
  const doc = JSON.parse(fs.readFileSync(pqEvidencePath, 'utf8'));
  const res = verifyPqEvidenceOffline(doc, { expectedPqWasmSha: sha256Hex(pqWasm) });
  assert.equal(res.ok, true);
  assert.equal(res.verifiedSignatures, 4);
  assert.equal(res.txCount, 14);
  assert.equal(res.redTeamDrillsBlocked, 5);

  // Red-Team tamper checks on recorded evidence
  const leakedSecret = structuredClone(doc);
  leakedSecret.extra = sdk.Keypair.random().secret();
  assert.throws(() => verifyPqEvidenceOffline(leakedSecret), /secret-key/);

  const flippedSig = structuredClone(doc);
  const origSig = Buffer.from(
    flippedSig.recordedFips204Vectors.mandateGovernanceEpoch0.signatureHex,
    'hex',
  );
  origSig[100] ^= 0xff;
  // Tampering envelope XDR or signature breaks verification
  flippedSig.recordedFips204Vectors.mandateGovernanceEpoch0.signatureHex = origSig.toString('hex');
  assert.throws(() => verifyPqEvidenceOffline(flippedSig), /mismatch|failed/i);
});

test('probeBrowserPqOwnerGovernance and judge --offline verify CAP-0087 ML-DSA-65 state', async () => {
  const { PQ_OWNER_PROOF_CONFIG, probeBrowserPqOwnerGovernance } = await import('../live/judge-cockpit.mjs');
  const { spawnSync } = await import('node:child_process');

  // 1. Offline Judge CLI includes `local.pqOwnerFips204` = PASS and `postQuantumOwner` = skipped
  const judgeCli = path.resolve(REPO_ROOT, 'scripts/judge.mjs');
  const run = spawnSync(process.execPath, [judgeCli, '--offline', '--json'], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const report = JSON.parse(run.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.totalChecks, 31);
  assert.equal(report.local.pqOwnerFips204.ok, true);
  assert.equal(report.local.pqOwnerFips204.verifiedSignatures, 4);
  assert.equal(report.local.pqOwnerFips204.redTeamDrillsBlocked, 5);
  assert.equal(report.postQuantumOwner.status, 'skipped');

  // 2. Browser probe helper validates exact WASM hashes, key_epoch=1, bound_vault, and balance
  const makeInstanceEntry = (contractId, wasmHex) => ({
    val: sdk.xdr.LedgerEntryData.contractData(
      new sdk.xdr.ContractDataEntry({
        ext: sdk.xdr.ExtensionPoint.v0(),
        contract: sdk.Address.fromString(contractId).toScAddress(),
        key: sdk.xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: typeof sdk.xdr.ContractDataDurability.persistent === 'function'
          ? sdk.xdr.ContractDataDurability.persistent()
          : sdk.xdr.ContractDataDurability.persistent,
        val: sdk.xdr.ScVal.scvContractInstance(
          new sdk.xdr.ScContractInstance({
            executable: sdk.xdr.ContractExecutable.contractExecutableWasm(Buffer.from(wasmHex, 'hex')),
            storage: null,
          }),
        ),
      }),
    ),
  });

  let callCount = 0;
  const mockSdk = {
    ...sdk,
    rpc: {
      ...sdk.rpc,
      Server: class {
        async getLedgerEntries() {
          return {
            latestLedger: 6_305_600,
            entries: [
              makeInstanceEntry(PQ_OWNER_PROOF_CONFIG.pqOwnerContractId, PQ_OWNER_PROOF_CONFIG.pqWasmSha256),
              makeInstanceEntry(PQ_OWNER_PROOF_CONFIG.vaultContractId, PQ_OWNER_PROOF_CONFIG.vaultWasmSha256),
            ],
          };
        }
        async simulateTransaction() {
          callCount += 1;
          if (callCount === 1) {
            return {
              result: {
                retval: sdk.xdr.ScVal.scvMap([
                  new sdk.xdr.ScMapEntry({
                    key: sdk.xdr.ScVal.scvSymbol('bound_vault'),
                    val: sdk.nativeToScVal(PQ_OWNER_PROOF_CONFIG.vaultContractId, { type: 'address' }),
                  }),
                  new sdk.xdr.ScMapEntry({
                    key: sdk.xdr.ScVal.scvSymbol('key_epoch'),
                    val: sdk.nativeToScVal(1n, { type: 'u64' }),
                  }),
                  new sdk.xdr.ScMapEntry({
                    key: sdk.xdr.ScVal.scvSymbol('public_key_sha256'),
                    val: sdk.xdr.ScVal.scvBytes(Buffer.from(PQ_OWNER_PROOF_CONFIG.rotatedPublicKeySha256, 'hex')),
                  }),
                  new sdk.xdr.ScMapEntry({
                    key: sdk.xdr.ScVal.scvSymbol('recovery_recipient'),
                    val: sdk.nativeToScVal(PQ_OWNER_PROOF_CONFIG.coldTreasury, { type: 'address' }),
                  }),
                ]),
              },
            };
          }
          return {
            result: {
              retval: sdk.xdr.ScVal.scvMap([
                new sdk.xdr.ScMapEntry({
                  key: sdk.xdr.ScVal.scvSymbol('balance'),
                  val: sdk.nativeToScVal(25_000_000n, { type: 'i128' }),
                }),
                new sdk.xdr.ScMapEntry({
                  key: sdk.xdr.ScVal.scvSymbol('invoice_only'),
                  val: sdk.xdr.ScVal.scvBool(true),
                }),
                new sdk.xdr.ScMapEntry({
                  key: sdk.xdr.ScVal.scvSymbol('owner'),
                  val: sdk.nativeToScVal(PQ_OWNER_PROOF_CONFIG.pqOwnerContractId, { type: 'address' }),
                }),
                new sdk.xdr.ScMapEntry({
                  key: sdk.xdr.ScVal.scvSymbol('paused'),
                  val: sdk.xdr.ScVal.scvBool(true),
                }),
              ]),
            },
          };
        }
      },
    },
  };

  const probed = await probeBrowserPqOwnerGovernance(mockSdk);
  assert.equal(probed.ok, true);
  assert.equal(probed.keyEpoch, 1);
  assert.equal(probed.vaultBalanceXLM, '2.50');
  assert.equal(probed.vaultPaused, true);
});
