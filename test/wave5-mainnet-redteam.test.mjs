import assert from 'node:assert/strict';
import { computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as sdk from '@stellar/stellar-sdk';

import {
  MAINNET_PROBE_CONFIG,
  probeBrowserMainnetProtocol30,
} from '../live/judge-cockpit.mjs';
import { createCallTool } from '../mcp/server.mjs';
import {
  parseSweepArgs,
  validateUtf8MemoText,
} from '../scripts/mainnet-micro-proof.mjs';
import {
  EXPECTED_WASM_SHA256,
  MIN_MAINNET_TTL_LEDGER,
  verifyMainnetEvidenceOnChain,
} from '../scripts/verify-mainnet-readiness.mjs';
import { createVaultSmartSigner } from '../x402/vault-signer.mjs';
import {
  createVaultX402Client,
  payHttp402FromVault,
} from '../x402/vault-x402.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeSacEntry(sacId) {
  return {
    liveUntilLedgerSeq: 68_200_000,
    val: sdk.xdr.LedgerEntryData.contractData(
      new sdk.xdr.ContractDataEntry({
        ext: sdk.xdr.ExtensionPoint.v0(),
        contract: sdk.Address.fromString(sacId).toScAddress(),
        key: sdk.xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: sdk.xdr.ContractDataDurability.persistent,
        val: sdk.xdr.ScVal.scvContractInstance(
          new sdk.xdr.ScContractInstance({
            executable: sdk.xdr.ContractExecutable.contractExecutableStellarAsset(),
            storage: null,
          }),
        ),
      }),
    ),
  };
}

function makeVaultEntry(contractId, wasmHex = EXPECTED_WASM_SHA256) {
  return {
    liveUntilLedgerSeq: 68_126_892,
    val: sdk.xdr.LedgerEntryData.contractData(
      new sdk.xdr.ContractDataEntry({
        ext: sdk.xdr.ExtensionPoint.v0(),
        contract: sdk.Address.fromString(contractId).toScAddress(),
        key: sdk.xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: sdk.xdr.ContractDataDurability.persistent,
        val: sdk.xdr.ScVal.scvContractInstance(
          new sdk.xdr.ScContractInstance({
            executable: sdk.xdr.ContractExecutable.contractExecutableWasm(Buffer.from(wasmHex, 'hex')),
            storage: null,
          }),
        ),
      }),
    ),
  };
}

test('Wave 5 Codex 2/3/5/6/7/8/9: probeBrowserMainnetProtocol30 verifies Vault address & all 14 Horizon txs before claiming 14/14', async () => {
  const liveHtml = fs.readFileSync(path.join(REPO_ROOT, 'live', 'index.html'), 'utf8');
  const pubHtml = fs.readFileSync(path.join(REPO_ROOT, 'public', 'index.html'), 'utf8');
  assert.equal(liveHtml, pubHtml);
  assert.equal(liveHtml.includes('14 Mainnet Txs Recorded (click to verify live)'), true);
  assert.equal(liveHtml.includes('Testnet CAP-0087 ML-DSA-65 Post-Quantum Owner State'), true);

  // Wrong Vault ContractData address rejected
  const wrongVault = sdk.StrKey.encodeContract(Buffer.alloc(32, 0x44));
  const mockSdkWrongVault = {
    ...sdk,
    rpc: {
      Server: class {
        async getLatestLedger() { return { sequence: 66054000, protocolVersion: 30 }; }
        async getLedgerEntries(...keys) {
          if (keys.length === 2) {
            return {
              entries: [
                makeSacEntry(MAINNET_PROBE_CONFIG.nativeXlmSac),
                makeSacEntry(MAINNET_PROBE_CONFIG.circleUsdcSac),
              ],
              latestLedger: 66054000,
            };
          }
          return { entries: [makeVaultEntry(wrongVault)], latestLedger: 66054000 };
        }
      },
    },
  };
  await assert.rejects(
    () => probeBrowserMainnetProtocol30(mockSdkWrongVault, ['https://mock-mainnet.invalid'], { verifyHorizonTxs: false }),
    /ContractData address mismatch/i,
  );

  // Horizon 14-tx live check rejects if any of the 14 transactions fails or mismatches XDR hash
  const mockSdkGoodRpc = {
    ...sdk,
    rpc: {
      Server: class {
        async getLatestLedger() { return { sequence: 66054000, protocolVersion: 30 }; }
        async getLedgerEntries(...keys) {
          if (keys.length === 2) {
            return {
              entries: [
                makeSacEntry(MAINNET_PROBE_CONFIG.nativeXlmSac),
                makeSacEntry(MAINNET_PROBE_CONFIG.circleUsdcSac),
              ],
              latestLedger: 66054000,
            };
          }
          return { entries: [makeVaultEntry(MAINNET_PROBE_CONFIG.vaultContractId)], latestLedger: 66054000 };
        }
      },
    },
  };

  let fetchedCount = 0;
  await assert.rejects(
    () => probeBrowserMainnetProtocol30(mockSdkGoodRpc, ['https://mock-mainnet.invalid'], {
      verifyHorizonTxs: true,
      fetchImpl: async (url) => {
        fetchedCount++;
        const isLast = String(url).endsWith(MAINNET_PROBE_CONFIG.txs[13][1]);
        return new Response(
          JSON.stringify({ successful: !isLast, ledger: 66053300 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    }),
    /not successful/i,
  );
  assert.equal(fetchedCount, 14);

  let reads = 0;
  const check = (envelope) => probeBrowserMainnetProtocol30({
    ...mockSdkGoodRpc,
    TransactionBuilder: { fromXDR(xdr, network) {
      assert.equal(network, sdk.Networks.PUBLIC);
      reads++;
      return { hash: () => Buffer.from(xdr, 'hex') };
    } },
  }, ['https://mock-mainnet.invalid'], {
    fetchImpl: async url => Response.json({ successful: true, ledger: 66053300, envelope_xdr: envelope(url.split('/').pop()) }),
  });
  await assert.rejects(check(() => undefined), /missing envelope_xdr/);
  assert.equal(reads, 0);
  await assert.rejects(check(() => '00'.repeat(32)), /hash mismatch/);
  reads = 0;
  const verified = await check(hash => hash);
  assert.equal(reads, 14);
  assert.equal(verified.verifiedTxCount, 14);
  assert.equal(verified.horizonTxsVerified, true);
});

test('Wave 5 Codex 1/2/3/8/9: verifyMainnetEvidenceOnChain fails closed across internal JSON & persistent TTL mutations', async () => {
  const realEvidence = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'docs', 'evidence-v66-mainnet.json'), 'utf8'),
  );
  const noopServer = {
    getLedgerEntries: async () => {
      throw new Error('should fail internal consistency check before RPC');
    },
  };

  const mutations = [
    [(d) => { d.vault.finalVaultBalanceStroops = '100'; }, /finalVaultBalanceStroops/i],
    [(d) => { d.vault.finalVaultBalanceXLM = 0.1; }, /finalVaultBalanceXLM/i],
    [(d) => { d.vault.agentEd25519PubHex = '00'.repeat(32); }, /agentEd25519PubHex/i],
    [(d) => { d.mandate.approvedHash = 'ff'.repeat(32); }, /approvedHash/i],
    [(d) => { d.mandate.descriptor.network = 'stellar:testnet'; }, /descriptor/i],
    [(d) => { d.invoices.cancelledB = d.invoices.settledAndRefundedA; }, /distinct 64-hex/i],
    [(d) => { d.comparison.cases[1].verdict = 'ACCEPT'; }, /comparison/i],
    [(d) => { delete d.mandate; }, /missing required mandate/i],
  ];

  for (const [mutate, pattern] of mutations) {
    const clone = structuredClone(realEvidence);
    mutate(clone);
    await assert.rejects(
      () => verifyMainnetEvidenceOnChain(clone, noopServer, { strictFullEvidence: true }),
      pattern,
    );
  }
  assert.equal(MIN_MAINNET_TTL_LEDGER >= 67_500_000, true);
});

test('Wave 5 Codex 4: parseSweepArgs rejects unknown flag typos, duplicate --to, and whitespace memos', () => {
  const dest = sdk.Keypair.random().publicKey();
  // Typo `--memo_id` MUST throw instead of silently falling back to accountMerge with Memo.none!
  assert.throws(
    () => parseSweepArgs(['--to', dest, '--memo_id', '42']),
    /Unknown argument "--memo_id"/i,
  );
  assert.throws(
    () => parseSweepArgs(['--to', dest, '--to', sdk.Keypair.random().publicKey()]),
    /Specify `--to` at most once/i,
  );
  assert.throws(
    () => validateUtf8MemoText('    '),
    /non-whitespace/i,
  );
  const ok = parseSweepArgs(['--sweep', '--to', dest, '--memo-id', '0']);
  assert.equal(ok.memoType, 'id');
  assert.equal(ok.memoValue, '0');
});

test('Wave 5 Codex 6/7: MCP upfront network guard & x402 symmetric network/signer binding', async () => {
  let readMandateCalled = false;
  const callTool = createCallTool({
    loadDeploymentImpl: () => ({
      network: 'testnet',
      contractId: sdk.StrKey.encodeContract(Buffer.alloc(32, 0x11)),
      agent: sdk.Keypair.random().publicKey(),
    }),
    readMandateImpl: async () => {
      readMandateCalled = true;
      throw new Error('must not call readMandateImpl when commitment network mismatches deployment');
    },
    readContractStateImpl: async () => ({}),
  });

  const pubnetCommitment = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'docs', 'evidence-v66-mainnet.json'), 'utf8'),
  ).mandate.descriptor;

  const checkRes = await callTool('check_purchase', {
    url: 'https://coby245.github.io/agentpay-guard/api/merchant/data',
    maxAmount: 0.2,
    mandateId: 'aa'.repeat(32),
    commitment: pubnetCommitment,
  });
  assert.equal(checkRes.eligible, false);
  assert.equal(readMandateCalled, false);
  assert.equal(checkRes.reasons.some((r) => /Stellar Testnet/i.test(r)), true);

  const gfRes = await callTool('guarded_fetch', {
    url: 'https://coby245.github.io/agentpay-guard/api/merchant/data',
    maxAmount: 0.2,
    purpose: 'signal',
    mandateId: 'aa'.repeat(32),
    commitment: pubnetCommitment,
  });
  assert.equal(gfRes.decision, 'reject');
  assert.equal(gfRes.code, 'QuoteNetworkMismatch');
  assert.equal(readMandateCalled, false);

  // Vault signer locks networkPassphrase at initialization
  const kp = sdk.Keypair.random();
  const vaultId = sdk.StrKey.encodeContract(Buffer.alloc(32, 0x22));
  const signer = createVaultSmartSigner({
    vaultContractId: vaultId,
    agentSecret: kp.secret(),
    invoiceId: 'bb'.repeat(32),
    networkPassphrase: sdk.Networks.PUBLIC,
    lockNetwork: true,
  });
  const dummyEntry = new sdk.xdr.SorobanAuthorizationEntry({
    credentials: sdk.xdr.SorobanCredentials.sorobanCredentialsAddress(
      new sdk.xdr.SorobanAddressCredentials({
        address: sdk.Address.fromString(vaultId).toScAddress(),
        nonce: 1n,
        signatureExpirationLedger: 100,
        signature: sdk.xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new sdk.xdr.SorobanAuthorizedInvocation({
      function: sdk.xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new sdk.xdr.InvokeContractArgs({
          contractAddress: sdk.Address.fromString(MAINNET_PROBE_CONFIG.nativeXlmSac).toScAddress(),
          functionName: 'transfer',
          args: [],
        }),
      ),
      subInvocations: [],
    }),
  });
  await assert.rejects(
    () => signer.authorizeEntry(dummyEntry, null, 200, sdk.Networks.TESTNET),
    /conflicts with (?:configured|locked) vault signer/i,
  );

  // Symmetric RPC URL guard on createVaultX402Client & conflicting (expectedNetwork, commitment.network) on payHttp402FromVault
  assert.throws(
    () => createVaultX402Client({
      vaultContractId: vaultId,
      agentSecret: kp.secret(),
      invoiceId: 'bb'.repeat(32),
      networkPassphrase: sdk.Networks.TESTNET,
      rpcUrl: 'https://mainnet.sorobanrpc.com',
    }),
    /Refusing to pair stellar:testnet/i,
  );

  await assert.rejects(
    () => payHttp402FromVault({
      url: 'https://coby245.github.io/agentpay-guard/api/merchant/data',
      vaultContractId: vaultId,
      agentSecret: kp.secret(),
      invoiceId: 'bb'.repeat(32),
      expectedNetwork: 'stellar:testnet',
      commitment: pubnetCommitment,
      approvedCommitmentHash: computePurchaseCommitment(pubnetCommitment),
      fetchImpl: async () => new Response('{}', { status: 402 }),
    }),
    /conflicts with commitment network/i,
  );
});
