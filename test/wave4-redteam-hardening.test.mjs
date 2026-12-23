import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as sdk from '@stellar/stellar-sdk';

import {
  assertNodeFips204ContextSupport,
  authorizePqOwnerEntry,
  computePqSorobanAuthPayloadHash,
  generateMlDsa65Keypair,
} from '../sdk/pq-owner.mjs';
import {
  PROBLEM_CATALOG,
  classifySorobanContractError,
  toProblemDetails,
} from '../sdk/problem-details.mjs';
import {
  createMppStellarChargeChallenge,
  deserializeMppChallenge,
  serializeMppChallenge,
  toBase64Url,
} from '../sdk/mpp-wire.mjs';
import { guardedFetch } from '../sdk/guarded-fetch.mjs';
import {
  APPROVED_DESCRIPTOR,
  PQ_OWNER_PROOF_CONFIG,
  formatOrderProblemDetails,
  probeBrowserMainnetProtocol30,
  probeBrowserPqOwnerGovernance,
} from '../live/judge-cockpit.mjs';
import { createApp } from '../src/server.mjs';
import {
  createCallTool,
  negotiateMcpProtocolVersion,
} from '../mcp/server.mjs';
import { verifyPqEvidenceOffline } from '../scripts/verify-pq-owner-testnet.mjs';
import {
  EXPECTED_WASM_SHA256,
  REQUIRED_MAINNET_TX_LABELS,
  computeAccountSpendableStroops,
  extractReturnValueScVal,
  lockPrivateFilePermissions,
  parseSweepArgs,
} from '../scripts/mainnet-micro-proof.mjs';
import { verifyMainnetEvidenceOnChain } from '../scripts/verify-mainnet-readiness.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const cjsSdk = require('@stellar/stellar-sdk');

function makeContractAddress() {
  return sdk.StrKey.encodeContract(crypto.randomBytes(32));
}

test('Codex 2: assertNodeFips204ContextSupport blocks Node 24.6-24.7 OpenSSL FIPS 204 context-ignoring bug', () => {
  // Real Node >= 24.8.0 runtime passes self-test
  assert.equal(assertNodeFips204ContextSupport({ force: true }), true);

  // Simulate Node 24.7.0 where crypto.sign / crypto.verify silently drop `{ context }`
  const brokenCryptoImpl = {
    generateKeyPairSync: crypto.generateKeyPairSync.bind(crypto),
    sign(alg, data, keyOrOpts) {
      const key = keyOrOpts?.key ?? keyOrOpts;
      return crypto.sign(alg, data, key);
    },
    verify(alg, data, keyOrOpts, sig) {
      const key = keyOrOpts?.key ?? keyOrOpts;
      return crypto.verify(alg, data, key, sig);
    },
  };

  assert.throws(
    () => assertNodeFips204ContextSupport({ cryptoImpl: brokenCryptoImpl, force: true }),
    /FIPS 204|context|24\.8\.0/i,
  );
});

test('Codex 2: authorizePqOwnerEntry rejects non-empty subInvocations and supports CommonJS SorobanAuthorizationEntry', () => {
  const kp = generateMlDsa65Keypair();
  const pqOwner = makeContractAddress();
  const vault = makeContractAddress();

  const childInv = new sdk.xdr.SorobanAuthorizedInvocation({
    function: sdk.xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new sdk.xdr.InvokeContractArgs({
        contractAddress: sdk.Address.fromString(vault).toScAddress(),
        functionName: 'withdraw',
        args: [],
      }),
    ),
    subInvocations: [],
  });
  const compoundInv = new sdk.xdr.SorobanAuthorizedInvocation({
    function: sdk.xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new sdk.xdr.InvokeContractArgs({
        contractAddress: sdk.Address.fromString(vault).toScAddress(),
        functionName: 'set_paused',
        args: [sdk.xdr.ScVal.scvBool(true)],
      }),
    ),
    subInvocations: [childInv],
  });

  const compoundEntry = new sdk.xdr.SorobanAuthorizationEntry({
    credentials: sdk.xdr.SorobanCredentials.sorobanCredentialsAddress(
      new sdk.xdr.SorobanAddressCredentials({
        address: sdk.Address.fromString(pqOwner).toScAddress(),
        nonce: 0n,
        signatureExpirationLedger: 0,
        signature: sdk.xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: compoundInv,
  });

  assert.throws(
    () => computePqSorobanAuthPayloadHash({
      entry: compoundEntry,
      pqOwnerContractId: pqOwner,
      networkPassphrase: sdk.Networks.TESTNET,
      nonce: 1n,
      validUntilLedgerSeq: 1000,
    }),
    /subInvocations/i,
  );

  // CommonJS @stellar/stellar-sdk XDR instance compatibility
  const cjsInvocation = new cjsSdk.xdr.SorobanAuthorizedInvocation({
    function: cjsSdk.xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new cjsSdk.xdr.InvokeContractArgs({
        contractAddress: cjsSdk.Address.fromString(vault).toScAddress(),
        functionName: 'set_paused',
        args: [cjsSdk.xdr.ScVal.scvBool(true)],
      }),
    ),
    subInvocations: [],
  });
  const cjsEntry = new cjsSdk.xdr.SorobanAuthorizationEntry({
    credentials: cjsSdk.xdr.SorobanCredentials.sorobanCredentialsAddress(
      new cjsSdk.xdr.SorobanAddressCredentials({
        address: cjsSdk.Address.fromString(pqOwner).toScAddress(),
        nonce: 0n,
        signatureExpirationLedger: 0,
        signature: cjsSdk.xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: cjsInvocation,
  });

  const signed = authorizePqOwnerEntry({
    entry: cjsEntry,
    pqOwnerContractId: pqOwner,
    keyEpoch: 0n,
    privateKeyObject: kp.privateKeyObject,
    validUntilLedgerSeq: 6500000,
    nonce: 42n,
    networkPassphrase: sdk.Networks.TESTNET,
  });
  assert.ok(signed.entry instanceof sdk.xdr.SorobanAuthorizationEntry);
  const signedCreds = typeof signed.entry.credentials === 'function' ? signed.entry.credentials() : signed.entry.credentials;
  const signedAddrCreds = typeof signedCreds.address === 'function' ? signedCreds.address() : signedCreds.address;
  const expLedger = typeof signedAddrCreds.signatureExpirationLedger === 'function'
    ? signedAddrCreds.signatureExpirationLedger()
    : signedAddrCreds.signatureExpirationLedger;
  assert.equal(expLedger, 6500000);
});

test('Codex 3: verifyPqEvidenceOffline fails closed on mutated contract IDs, WASM hashes, or stripped drill XDRs', () => {
  const evidence = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'docs', 'evidence-v66-pq.json'), 'utf8'),
  );
  const valid = verifyPqEvidenceOffline(evidence);
  assert.equal(valid.ok, true);

  const badVaultWasm = structuredClone(evidence);
  badVaultWasm.wasm.allowanceGuard.sha256 = '0'.repeat(64);
  assert.throws(() => verifyPqEvidenceOffline(badVaultWasm), /AllowanceGuard WASM/i);

  const missingDrill = structuredClone(evidence);
  delete missingDrill.redTeamDrills.staleEpochReplay;
  assert.throws(() => verifyPqEvidenceOffline(missingDrill), /staleEpochReplay/i);

  const badWithdraw = structuredClone(evidence);
  badWithdraw.recordedFips204Vectors.coldWithdrawGovernanceEpoch1.signatureHex = '00'.repeat(3309);
  assert.throws(() => verifyPqEvidenceOffline(badWithdraw), /signature|FIPS 204|coldWithdraw/i);
});

test('Codex 4: full Soroban error enum mapping, strict RFC 3339 MPP calendar bounds, challenge selection, and commitment URL binding', async () => {
  const cases = [
    ['HostError: Error(Contract, #3)', 'Paused', 'vault-paused', 403, 3],
    ['HostError: Error(Contract, #9)', 'MerchantCapExceeded', 'merchant-cap-exceeded', 402, 9],
    ['HostError: Error(Contract, #10)', 'InvoiceAlreadyUsed', 'invoice-already-used', 409, 10],
    ['HostError: Error(Contract, #24)', 'AgentSignerNotSet', 'agent-signer-not-set', 403, 24],
    ['HostError: Error(Contract, #26)', 'InvoiceCancelled', 'invoice-cancelled', 409, 26],
  ];
  for (const [errText, expectedCode, expectedSlug, expectedStatus, expectedNum] of cases) {
    const classified = classifySorobanContractError(errText);
    assert.equal(classified?.code, expectedCode);
    assert.equal(classified?.sorobanErrorCode, expectedNum);
    assert.equal(PROBLEM_CATALOG[classified.code]?.slug, expectedSlug);

    const problem = toProblemDetails({ decision: 'reject', reason: errText });
    assert.equal(problem.type.endsWith(`/${expectedSlug}`), true);
    assert.equal(problem.status, expectedStatus);
    assert.equal(problem.sorobanErrorCode, expectedNum);

    const cockpitProblem = formatOrderProblemDetails({
      layer1Sdk: { allowed: true, code: 'Allowed', detail: 'ok' },
      layer2Soroban: { expectedAllowed: false, expectedCode, detail: errText },
      diffs: [],
    });
    assert.equal(cockpitProblem.type.endsWith(`/${expectedSlug}`), true);
    assert.equal(cockpitProblem.status, expectedStatus);
    assert.equal(cockpitProblem.sorobanErrorCode, expectedNum);
  }

  // Strict RFC 3339 calendar & clock validation
  const secret = 'test-hmac-secret-wave4';
  const baseChallenge = createMppStellarChargeChallenge({
    realm: 'api.example.com',
    secretKey: secret,
    amountStroops: '15000000',
    currency: makeContractAddress(),
    recipient: sdk.Keypair.random().publicKey(),
    invoiceIdHex: '11'.repeat(32),
    networkPassphrase: sdk.Networks.TESTNET,
    expires: '2027-02-28T23:59:59Z',
  });
  const validHdr = serializeMppChallenge(baseChallenge);
  for (const invalidExpires of ['2025-02-29T12:00:00Z', '2026-04-31T00:00:00Z', '2026-12-18T24:00:00Z']) {
    assert.throws(
      () => createMppStellarChargeChallenge({
        realm: baseChallenge.realm,
        secretKey: secret,
        amountStroops: '15000000',
        currency: baseChallenge.request.currency,
        recipient: baseChallenge.request.recipient,
        expires: invalidExpires,
      }),
      /expires/i,
    );
    assert.throws(() => serializeMppChallenge({ ...baseChallenge, expires: invalidExpires }), /expires/i);
    const tamperedHdr = validHdr.replace(baseChallenge.expires, invalidExpires);
    assert.throws(() => deserializeMppChallenge(tamperedHdr), /expires/i);
  }

  // Multi-challenge selection: skip stellar/subscription to select stellar/charge
  const subReq = toBase64Url(JSON.stringify({ amount: '999', currency: 'XLM' }));
  const combinedHdr = `Payment id="sub-1", realm="api.example.com", method="stellar", intent="subscription", request="${subReq}", ${validHdr}`;
  const selected = deserializeMppChallenge(combinedHdr, {
    preferredMethod: 'stellar',
    preferredIntent: 'charge',
  });
  assert.equal(selected.intent, 'charge');
  assert.equal(selected.id, baseChallenge.id);

  // enforceCommitmentUrl rejects cross-endpoint request/commitment splicing pre-fetch
  let fetchCalled = false;
  const mismatchResult = await guardedFetch('https://evil-other.example.com/api/other', {
    maxAmount: '1.5',
    purpose: 'premium-signal',
    commitment: APPROVED_DESCRIPTOR,
    enforceCommitmentUrl: true,
    fetchImpl: async () => {
      fetchCalled = true;
      return new Response('{}', { status: 200 });
    },
    pay: async () => {
      throw new Error('must not reach pay when commitment URL mismatches');
    },
  });
  assert.equal(fetchCalled, false);
  assert.equal(mismatchResult.decision, 'reject');
  assert.equal(mismatchResult.code, 'MandateMismatch');
  assert.equal(mismatchResult.enforcementLayer, 'layer1_sdk_presign');
});

test('Codex 5: createApp serves Cockpit live ES modules & problem docs without 404, and Mainnet probe verifies SAC ledger keys', async () => {
  // Explicit wallets keep the test offline: null would create and fund real Testnet accounts.
  const { server } = await createApp({
    wallets: {
      ownerPublic: sdk.Keypair.random().publicKey(),
      agent: sdk.Keypair.random(),
      merchant: sdk.Keypair.random(),
      port: 0,
    },
    deployment: { network: 'testnet', vaultContractId: makeContractAddress() },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    for (const route of [
      '/',
      '/stellar-sdk.min.js',
      '/compare.mjs',
      '/chaos.mjs',
      '/judge-cockpit.mjs',
      '/api/judge/status',
      '/problems/vault-paused',
      '/problems/vault-paused.html',
    ]) {
      const res = await fetch(`http://127.0.0.1:${port}${route}`);
      assert.equal(res.status, 200, `expected HTTP 200 for ${route}, got ${res.status}`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // Mainnet browser probe rejects empty or non-SAC ContractData entries
  const mockSdkEmpty = {
    ...sdk,
    rpc: {
      Server: class {
        async getLatestLedger() {
          return { sequence: 66000000, protocolVersion: 30 };
        }
        async getLedgerEntries() {
          return { entries: [], latestLedger: 66000000 };
        }
      },
    },
  };
  await assert.rejects(
    () => probeBrowserMainnetProtocol30(mockSdkEmpty, ['https://mock-mainnet-rpc.invalid']),
    /Expected 2 Mainnet SAC ledger entries/i,
  );
});

test('Codex 6: MCP stdio JSON-RPC compliance, protocolVersion negotiation, strict schema, and readonly verify_receipt', async () => {
  assert.equal(negotiateMcpProtocolVersion('2024-11-05'), '2024-11-05');
  assert.equal(negotiateMcpProtocolVersion('1900-01-01'), '2025-11-25');
  assert.throws(() => negotiateMcpProtocolVersion('invalid-version'), /YYYY-MM-DD/i);

  const lines = [
    '{malformed-json',
    JSON.stringify({ notJsonRpc: true }),
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1900-01-01' } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'nonexistent_tool', arguments: {} } }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'catalog_list', arguments: { unexpectedFlag: true } } }),
  ].join('\n') + '\n';

  const proc = spawnSync(process.execPath, [path.join(REPO_ROOT, 'mcp', 'server.mjs')], {
    input: lines,
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(proc.status, 0);
  const responses = proc.stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));

  assert.equal(responses[0]?.error?.code, -32700);
  assert.equal(responses[1]?.error?.code, -32600);
  assert.equal(responses[2]?.result?.protocolVersion, '2025-11-25');
  assert.equal(responses[3]?.error?.code, -32602);
  assert.equal(responses[4]?.error?.code, -32602);

  // Upfront 64-hex mandateId validation & readonly verify_receipt header
  let observedReadonlyHeader = null;
  const callTool = createCallTool({
    fetchImpl: async (_url, init) => {
      observedReadonlyHeader = init?.headers?.['x-apg-readonly'] ?? init?.headers?.get?.('x-apg-readonly') ?? null;
      return new Response(
        JSON.stringify({ error: 'payment_required', accepts: [] }),
        { status: 402, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  await assert.rejects(
    () => callTool('mandate_status', { mandateId: 'not-64-hex' }),
    /64-hex/i,
  );

  await callTool('verify_receipt', {
    invoiceId: 'inv-readonly-probe-1',
    localReceiptUrl: 'http://127.0.0.1:3402/api/merchant/receipt',
  });
  assert.equal(observedReadonlyHeader, '1');
});

test('Codex 7: Mainnet sweep --memo-id, spendable reserve math, TransactionMeta v4 returnValue, and Windows ACL hardening', () => {
  const textSweep = parseSweepArgs(['--to', 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', '--memo', '123456']);
  assert.equal(textSweep.memoType, 'text');
  assert.equal(textSweep.memoValue, '123456');

  const idSweep = parseSweepArgs(['--to', 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', '--memo-id', '18446744073709551615']);
  assert.equal(idSweep.memoType, 'id');
  assert.equal(idSweep.memoValue, '18446744073709551615');

  assert.throws(
    () => parseSweepArgs(['--to', 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', '--memo', 'abc', '--memo-id', '123']),
    /at most one/i,
  );
  assert.throws(
    () => parseSweepArgs(['--to', 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', '--memo-id', '18446744073709551616']),
    /uint64/i,
  );

  // Spendable balance deducts base reserves (2 + subentries + sponsoring - sponsored) * 0.5 XLM + selling liabilities
  const spendable = computeAccountSpendableStroops({
    exists: true,
    xlmBalance: '10.0000000',
    subentryCount: 1,
    numSponsoring: 3,
    numSponsored: 0,
    sellingLiabilitiesStroops: 5_000_000n, // 0.5 XLM
  });
  // Reserve entries = 2 + 1 + 3 - 0 = 6 entries * 0.5 XLM = 3.0 XLM + 0.5 XLM liability => 6.5 XLM (65,000,000 stroops)
  assert.equal(spendable, 65_000_000n);

  // Protocol 23+ / Protocol 30 TransactionMeta v4 returnValue extraction
  if (typeof sdk.xdr.TransactionMeta.v4 === 'function' && sdk.xdr.TransactionMetaV4 && sdk.xdr.SorobanTransactionMetaV2) {
    const expectedScVal = sdk.xdr.ScVal.scvBool(true);
    const metaV4 = sdk.xdr.TransactionMeta.v4(
      new sdk.xdr.TransactionMetaV4({
        ext: sdk.xdr.ExtensionPoint.v0(),
        txChangesBefore: [],
        operations: [],
        txChangesAfter: [],
        sorobanMeta: new sdk.xdr.SorobanTransactionMetaV2({
          ext: sdk.xdr.SorobanTransactionMetaExt.v0(),
          returnValue: expectedScVal,
        }),
        events: [],
        diagnosticEvents: [],
      }),
    );
    const extracted = extractReturnValueScVal({ resultMetaXdr: metaV4.toXDR('base64') });
    assert.ok(extracted);
    assert.equal(extracted.toXDR('base64'), expectedScVal.toXDR('base64'));
  }

  // Windows ACL hardening strips BUILTIN\Users and Authenticated Users
  if (process.platform === 'win32') {
    const tmpFile = path.join(os.tmpdir(), `apg-acl-test-${process.pid}-${Date.now()}.secret`);
    fs.writeFileSync(tmpFile, 'TEST_SECRET=1\n', 'utf8');
    try {
      lockPrivateFilePermissions(tmpFile);
      const icaclsOut = execFileSync('icacls.exe', [tmpFile], { encoding: 'utf8' });
      assert.equal(/BUILTIN\\Users/i.test(icaclsOut), false, `Unexpected BUILTIN\\Users in ACL: ${icaclsOut}`);
      assert.equal(/Authenticated Users/i.test(icaclsOut), false, `Unexpected Authenticated Users in ACL: ${icaclsOut}`);
    } finally {
      try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
    }
  }
});

test('CAP-0085 / Stellar Advisory #2092: verifiers explicitly reject contractExecutableExternalRef instances', async () => {
  const owner = sdk.Keypair.random().publicKey();
  const merchant = sdk.Keypair.random().publicKey();
  const agent = sdk.Keypair.random().publicKey();
  const vaultId = makeContractAddress();

  const makeExtRefInstanceEntry = (contractAddr) => ({
    val: sdk.xdr.LedgerEntryData.contractData(
      new sdk.xdr.ContractDataEntry({
        ext: sdk.xdr.ExtensionPoint.v0(),
        contract: sdk.Address.fromString(contractAddr).toScAddress(),
        key: sdk.xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: sdk.xdr.ContractDataDurability.persistent,
        val: sdk.xdr.ScVal.scvContractInstance(
          new sdk.xdr.ScContractInstance({
            executable: sdk.xdr.ContractExecutable.contractExecutableExternalRef(
              new sdk.xdr.ContractExecutableExternalRef({
                executableOwner: sdk.Address.fromString(owner).toScAddress(),
                tag: 'cap85-mutable-ref',
              }),
            ),
            storage: null,
          }),
        ),
      }),
    ),
  });

  // 1. Browser PQ Owner Governance probe rejects CAP-0085 external refs
  const mockSdkExtRef = {
    ...sdk,
    rpc: {
      Server: class {
        async getLedgerEntries() {
          return {
            entries: [
              makeExtRefInstanceEntry(PQ_OWNER_PROOF_CONFIG.pqOwnerContractId),
              makeExtRefInstanceEntry(PQ_OWNER_PROOF_CONFIG.vaultContractId),
            ],
            latestLedger: 6306550,
          };
        }
      },
    },
  };
  await assert.rejects(
    () => probeBrowserPqOwnerGovernance(mockSdkExtRef, 'https://mock-testnet.invalid'),
    /CAP-0085|contractExecutableExternalRef|Advisory #2092/i,
  );

  // 2. Mainnet on-chain verifier rejects CAP-0085 external refs even if ContractCode entry is present
  const codeEntry = {
    val: sdk.xdr.LedgerEntryData.contractCode(
      new sdk.xdr.ContractCodeEntry({
        ext: sdk.xdr.ContractCodeEntryExt.v0(),
        hash: Buffer.from(EXPECTED_WASM_SHA256, 'hex'),
        code: Buffer.from([0x00, 0x61, 0x73, 0x6d]),
      }),
    ),
  };
  const evidence = {
    schema: 'agentpay-guard/evidence-v66-mainnet@1',
    network: 'stellar:pubnet',
    networkPassphrase: sdk.Networks.PUBLIC,
    wasm: { sha256: EXPECTED_WASM_SHA256, bytes: 28638 },
    vault: { contractId: vaultId, owner, merchant, zeroBalanceAgent: agent },
    txs: Object.fromEntries(REQUIRED_MAINNET_TX_LABELS.map((l, i) => [l, String(i + 1).padStart(64, 'b')])),
  };
  await assert.rejects(
    () => verifyMainnetEvidenceOnChain(evidence, {
      getLedgerEntries: async () => ({ entries: [makeExtRefInstanceEntry(vaultId), codeEntry] }),
    }),
    /CAP-0085|contractExecutableExternalRef|Advisory #2092/i,
  );
});
