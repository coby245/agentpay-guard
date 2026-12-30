// Live Stellar Testnet deployment & Red-Team verification for Protocol 30 Dual-Layer Security:
// - Cold Treasury Governance: `PqOwnerAccount` (`CAP-0071` + `CAP-0087` native `ml_dsa_65_verify`, NIST FIPS 204)
// - Hot Autonomous Spend: Unmodified `AllowanceGuard` (`28,638` bytes) + `0 XLM` Ed25519 Agent over Stellar `MPP`
//
// Exports deterministic offline & live on-chain verifiers consumed by `scripts/judge.mjs` and tests.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as sdk from '@stellar/stellar-sdk';
import { READ_TIMEOUT_MS, readWithTimeout } from '../live/judge-cockpit.mjs';
import { computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';
import {
  ML_DSA_65_PUBLIC_KEY_BYTES,
  ML_DSA_65_SIGNATURE_BYTES,
  authorizePqOwnerEntry,
  buildPqAuthProofScVal,
  computePqAuthSigningDigest,
  computePqInitPopDigest,
  computePqRotatePopDigest,
  computePqSorobanAuthPayloadHash,
  decodePqAuthProofScVal,
  generateMlDsa65Keypair,
  sha256Hex,
  signMlDsa65Digest,
  verifyMlDsa65Digest,
} from '../sdk/pq-owner.mjs';
import { payMppFromVault, startLocalMppChargeServer } from '../x402/vault-mpp.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PQ_EVIDENCE_SCHEMA = 'agentpay-guard/evidence-v66-pq-owner@1';
export const EXPECTED_VAULT_WASM_SHA256 = '11843f097042ea78de56fba3d76a2b0386a3bdf4687e67fa37636184c0712aba';
const TESTNET_RPC = 'https://soroban-testnet.stellar.org';
const TESTNET_HORIZON = 'https://horizon-testnet.stellar.org';
const TESTNET_NATIVE_SAC = sdk.Asset.native().contractId(sdk.Networks.TESTNET);
const SECRET_PATTERN = /\bS[A-Z2-7]{55}\b/;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const val = (v, type) => sdk.nativeToScVal(v, { type });
const addr = (a) => val(a, 'address');
const i128 = (n) => val(BigInt(n), 'i128');
const u32 = (n) => val(Number(n), 'u32');
const u64 = (n) => val(BigInt(n), 'u64');
const bytes = (bufOrHex) => val(
  typeof bufOrHex === 'string' ? Buffer.from(bufOrHex, 'hex') : Buffer.from(bufOrHex),
  'bytes',
);

const xdrType = (v) => (typeof v?.switch === 'function' ? v.switch().name : v?.type);
const xdrField = (obj, k) => (typeof obj?.[k] === 'function' ? obj[k]() : obj?.[k]);
const setXdrField = (obj, k, v) => {
  if (typeof obj?.[k] === 'function') obj[k](v);
  else obj[k] = v;
};

function extractDiagnosticSummary(sim) {
  const parts = [String(sim?.error ?? '').trim()];
  const contractCodes = new Set();
  let sawCryptoError = false;

  const inspectScVal = (scv) => {
    if (!scv) return;
    const t = xdrType(scv);
    if (t === 'scvError') {
      const err = xdrField(scv, 'error');
      const et = xdrType(err);
      if (et === 'sceContract') {
        const code = Number(xdrField(err, 'contractCode'));
        contractCodes.add(code);
        parts.push(`Error(Contract, #${code})`);
      } else {
        if (et === 'sceCrypto') sawCryptoError = true;
        parts.push(`Error(${et})`);
      }
    } else if (t === 'scvVec') {
      for (const item of xdrField(scv, 'vec') ?? []) inspectScVal(item);
    } else if (t === 'scvMap') {
      for (const entry of xdrField(scv, 'map') ?? []) {
        inspectScVal(xdrField(entry, 'key'));
        inspectScVal(xdrField(entry, 'val'));
      }
    } else if (t === 'scvString' || t === 'scvSymbol') {
      const s = String(xdrField(scv, 'str') ?? xdrField(scv, 'sym') ?? '');
      if (s) {
        if (/Contract,\s*#(\d+)/.test(s)) {
          contractCodes.add(Number(s.match(/Contract,\s*#(\d+)/)[1]));
        }
        if (/Crypto/i.test(s)) sawCryptoError = true;
        parts.push(s);
      }
    }
  };

  for (const rawEv of sim?.events ?? []) {
    try {
      const diag = typeof rawEv === 'string'
        ? sdk.xdr.DiagnosticEvent.fromXDR(rawEv, 'base64')
        : rawEv;
      const ev = xdrField(diag, 'event');
      const body = xdrField(ev, 'body');
      const v0 = xdrField(body, 'v0');
      for (const topic of xdrField(v0, 'topics') ?? []) inspectScVal(topic);
      inspectScVal(xdrField(v0, 'data'));
    } catch {
      // ignore unparseable diagnostic event
    }
  }

  const fullText = parts.filter(Boolean).join(' | ');
  for (const m of fullText.matchAll(/#(\d+)\b/g)) {
    contractCodes.add(Number(m[1]));
  }
  if (/Error\(Crypto|sceCrypto/i.test(fullText)) sawCryptoError = true;
  return {
    isError: sdk.rpc.Api.isSimulationError(sim),
    primaryError: String(sim?.error ?? '').split('\n', 1)[0].trim(),
    contractCodes: [...contractCodes],
    sawCryptoError,
    summary: fullText.slice(0, 320),
  };
}

function readAgentAccount(horizonUrl, agentPk) {
  return readWithTimeout((signal) => fetch(`${horizonUrl}/accounts/${agentPk}`, { signal }));
}

async function fundFriendbot(publicKey) {
  const res = await fetch(`https://friendbot.stellar.org/?addr=${publicKey}`, {
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Friendbot HTTP ${res.status} for ${publicKey}`);
}

async function submitSoroban(server, feePayerKp, op) {
  const acc = await server.getAccount(feePayerKp.publicKey());
  const tx = new sdk.TransactionBuilder(acc, {
    fee: '200000',
    networkPassphrase: sdk.Networks.TESTNET,
  }).addOperation(op).setTimeout(120).build();
  const sim = await server.simulateTransaction(tx);
  if (sdk.rpc.Api.isSimulationError(sim)) {
    throw new Error(`Simulation failed: ${String(sim.error).split('\n', 1)[0]}`);
  }
  const assembled = sdk.rpc.assembleTransaction(tx, sim).build();
  assembled.sign(feePayerKp);
  return sendAndConfirm(server, assembled);
}

async function sendAndConfirm(server, signedTx) {
  const hash = Buffer.from(signedTx.hash()).toString('hex');
  const sent = await server.sendTransaction(signedTx);
  if (sent.status === 'ERROR') {
    throw new Error(`sendTransaction ERROR for ${hash}: ${JSON.stringify(sent.errorResult ?? '')}`);
  }
  let status = await server.getTransaction(hash);
  for (let i = 0; i < 35 && status.status === 'NOT_FOUND'; i += 1) {
    await sleep(1500);
    status = await server.getTransaction(hash);
  }
  if (status.status !== 'SUCCESS') {
    throw new Error(`Tx ${hash} ended with ${status.status}`);
  }
  return {
    hash,
    ledger: status.ledger,
    returnValue: status.returnValue,
    envelopeXdr: signedTx.toXDR(),
  };
}

async function preparePqAuthorizedOp({
  server,
  feePayerKp,
  op,
  pqOwnerContractId,
  keyEpoch,
  privateKeyObject,
  proofOverride = null,
  ttlOffsetLedgers = 120,
}) {
  const acc = await server.getAccount(feePayerKp.publicKey());
  const rawTx = new sdk.TransactionBuilder(acc, {
    fee: '300000',
    networkPassphrase: sdk.Networks.TESTNET,
  }).addOperation(op).setTimeout(0).build();

  const sim1 = await server.simulateTransaction(rawTx);
  if (sdk.rpc.Api.isSimulationError(sim1)) {
    throw new Error(`Initial PQ auth simulation failed: ${String(sim1.error).split('\n', 1)[0]}`);
  }
  const rawEntries = sim1.result?.auth ?? [];
  if (rawEntries.length !== 1) {
    throw new Error(`Expected exactly 1 Soroban auth entry for PQ owner, got ${rawEntries.length}`);
  }
  const latest = await server.getLatestLedger();
  const validUntilLedgerSeq = latest.sequence + ttlOffsetLedgers;

  let signedMeta;
  let signedEntry;
  if (proofOverride) {
    const computed = computePqSorobanAuthPayloadHash({
      entry: rawEntries[0],
      pqOwnerContractId,
      validUntilLedgerSeq,
      networkPassphrase: sdk.Networks.TESTNET,
    });
    setXdrField(computed.addrCreds, 'signature', proofOverride);
    signedEntry = computed.clone;
    signedMeta = {
      authPayloadHashHex: computed.payloadHash.toString('hex'),
    };
  } else {
    const authorized = authorizePqOwnerEntry({
      entry: rawEntries[0],
      pqOwnerContractId,
      keyEpoch,
      privateKeyObject,
      validUntilLedgerSeq,
      networkPassphrase: sdk.Networks.TESTNET,
    });
    signedEntry = authorized.entry;
    signedMeta = authorized;
  }

  const acc2 = await server.getAccount(feePayerKp.publicKey());
  const rawOp = xdrField(rawTx.operations[0], 'func')
    ? rawTx.operations[0]
    : null;
  const hostFn = rawTx.toXDR();
  const parsed = sdk.TransactionBuilder.fromXDR(hostFn, sdk.Networks.TESTNET);
  const invokeOpXdr = parsed.operations[0];
  const authedOp = sdk.Operation.invokeHostFunction({
    func: invokeOpXdr.func,
    auth: [signedEntry],
  });
  void rawOp;
  const txWithAuth = new sdk.TransactionBuilder(acc2, {
    fee: '300000',
    networkPassphrase: sdk.Networks.TESTNET,
  }).addOperation(authedOp).setTimeout(0).build();

  const sim2 = await server.simulateTransaction(txWithAuth);
  return { txWithAuth, sim2, signedMeta, validUntilLedgerSeq };
}

async function submitPqGovernance({
  server,
  feePayerKp,
  op,
  pqOwnerContractId,
  keyEpoch,
  privateKeyObject,
}) {
  const { txWithAuth, sim2, signedMeta } = await preparePqAuthorizedOp({
    server,
    feePayerKp,
    op,
    pqOwnerContractId,
    keyEpoch,
    privateKeyObject,
  });
  if (sdk.rpc.Api.isSimulationError(sim2)) {
    throw new Error(`PQ signed simulation failed: ${String(sim2.error).split('\n', 1)[0]}`);
  }
  const minResourceFee = Number(sim2.minResourceFee ?? 0);
  const assembled = sdk.rpc.assembleTransaction(txWithAuth, sim2).build();
  assembled.sign(feePayerKp);
  const confirmed = await sendAndConfirm(server, assembled);
  return {
    ...confirmed,
    minResourceFeeStroops: minResourceFee,
    signedMeta,
  };
}

export async function runLivePqOwnerTestnetProof() {
  const vaultWasmPath = path.resolve(REPO_ROOT, 'contracts/allowance-guard.wasm');
  const pqWasmPath = path.resolve(REPO_ROOT, 'contracts/pq-owner-account.wasm');
  const vaultWasm = fs.readFileSync(vaultWasmPath);
  const pqWasm = fs.readFileSync(pqWasmPath);
  const actualVaultSha = sha256Hex(vaultWasm);
  if (actualVaultSha !== EXPECTED_VAULT_WASM_SHA256) {
    throw new Error(`Vault WASM tampered! Expected ${EXPECTED_VAULT_WASM_SHA256}, got ${actualVaultSha}`);
  }
  const pqWasmSha256 = sha256Hex(pqWasm);

  const server = new sdk.rpc.Server(TESTNET_RPC, { timeout: READ_TIMEOUT_MS });
  const feeSponsor = sdk.Keypair.random();
  const funder = sdk.Keypair.random();
  const merchant = sdk.Keypair.random();
  const coldTreasury = sdk.Keypair.random();
  const attacker = sdk.Keypair.random();
  // Zero-balance AI agent hot keys — NEVER funded on Horizon!
  const zeroBalanceAgent = sdk.Keypair.random();
  const rotatedZeroBalanceAgent = sdk.Keypair.random();

  // Two distinct NIST FIPS 204 ML-DSA-65 post-quantum keypairs (initial + rotated)
  const pqKey1 = generateMlDsa65Keypair();
  const pqKey2 = generateMlDsa65Keypair();

  await Promise.all([
    fundFriendbot(feeSponsor.publicKey()),
    fundFriendbot(funder.publicKey()),
    fundFriendbot(merchant.publicKey()),
    fundFriendbot(coldTreasury.publicKey()),
  ]);

  for (const agentPk of [zeroBalanceAgent.publicKey(), rotatedZeroBalanceAgent.publicKey()]) {
    const check404 = await readAgentAccount(TESTNET_HORIZON, agentPk);
    if (check404.status !== 404) {
      throw new Error(`Expected agent ${agentPk} to return Horizon 404 before run`);
    }
  }

  // 1. Upload `pq-owner-account.wasm` to Stellar Testnet
  const uploadPqRes = await submitSoroban(
    server,
    feeSponsor,
    sdk.Operation.uploadContractWasm({ wasm: pqWasm }),
  );
  const uploadedHashHex = Buffer.from(sdk.scValToNative(uploadPqRes.returnValue)).toString('hex');
  if (uploadedHashHex !== pqWasmSha256) {
    throw new Error(`Uploaded PQ WASM hash ${uploadedHashHex} != local ${pqWasmSha256}`);
  }

  // 2. Deploy `PqOwnerAccount` (`C...`) with mandatory FIPS 204 Init Proof-of-Possession
  const initPopDigest = computePqInitPopDigest({
    networkPassphrase: sdk.Networks.TESTNET,
    recoveryRecipient: coldTreasury.publicKey(),
    publicKey: pqKey1.rawPublicKey,
  });
  const initPopSig = signMlDsa65Digest(initPopDigest, pqKey1.privateKeyObject);

  const deployPqRes = await submitSoroban(
    server,
    feeSponsor,
    sdk.Operation.createCustomContract({
      address: sdk.Address.fromString(feeSponsor.publicKey()),
      wasmHash: Buffer.from(pqWasmSha256, 'hex'),
      salt: crypto.randomBytes(32),
      constructorArgs: [
        bytes(pqKey1.rawPublicKey),
        addr(coldTreasury.publicKey()),
        bytes(initPopSig),
      ],
    }),
  );
  const pqOwnerContractId = sdk.scValToNative(deployPqRes.returnValue);
  const pqOwner = new sdk.Contract(pqOwnerContractId);

  // 3. Deploy unmodified `AllowanceGuard` Vault (`C...`) owned by `PqOwnerAccount` (`C...`)
  const deployVaultRes = await submitSoroban(
    server,
    feeSponsor,
    sdk.Operation.createCustomContract({
      address: sdk.Address.fromString(feeSponsor.publicKey()),
      wasmHash: Buffer.from(EXPECTED_VAULT_WASM_SHA256, 'hex'),
      salt: crypto.randomBytes(32),
      constructorArgs: [
        addr(pqOwnerContractId),
        addr(zeroBalanceAgent.publicKey()),
        addr(TESTNET_NATIVE_SAC),
        i128(30_000_000n),
        i128(100_000_000n),
        val(true, 'bool'),
      ],
    }),
  );
  const vaultContractId = sdk.scValToNative(deployVaultRes.returnValue);
  const vault = new sdk.Contract(vaultContractId);

  // 4. Bind `PqOwnerAccount` immutably to `vaultContractId` (CAP-71 + CAP-87 ML-DSA-65 auth)
  const bindRes = await submitPqGovernance({
    server,
    feePayerKp: feeSponsor,
    op: pqOwner.call('bind_vault', addr(vaultContractId)),
    pqOwnerContractId,
    keyEpoch: 0n,
    privateKeyObject: pqKey1.privateKeyObject,
  });

  // 5. PQ Owner configures Vault merchant allowlist & 0-XLM Agent Ed25519 signer; funder deposits 5 XLM
  const allowMerchantRes = await submitPqGovernance({
    server,
    feePayerKp: feeSponsor,
    op: vault.call('add_merchant_with_cap', addr(merchant.publicKey()), i128(50_000_000n)),
    pqOwnerContractId,
    keyEpoch: 0n,
    privateKeyObject: pqKey1.privateKeyObject,
  });
  const setSignerRes = await submitPqGovernance({
    server,
    feePayerKp: feeSponsor,
    op: vault.call('set_agent_signer', bytes(zeroBalanceAgent.rawPublicKey())),
    pqOwnerContractId,
    keyEpoch: 0n,
    privateKeyObject: pqKey1.privateKeyObject,
  });
  const depositRes = await submitSoroban(
    server,
    funder,
    vault.call('deposit', addr(funder.publicKey()), i128(50_000_000n)),
  );

  // 6. Start local Stellar MPP server; PQ Owner registers v2 Buyer Mandate (~58 days TTL -> Feb 2027)
  const latest = await server.getLatestLedger();
  const expiryLedger = latest.sequence + 1_000_000;

  const mppServer = await startLocalMppChargeServer({
    feePayerSecret: feeSponsor.secret(),
    recipient: merchant.publicKey(),
    currency: TESTNET_NATIVE_SAC,
    amountStroops: '15000000', // 1.50 XLM
    network: 'stellar:testnet',
    rpcUrl: TESTNET_RPC,
  });

  let mandateId;
  let invoiceId;
  let descriptor;
  let commitmentHash;
  let registerMandateRes;
  let registerInvoiceRes;
  let mppResult;

  try {
    const parsedUrl = new URL(mppServer.url);
    descriptor = {
      version: 2,
      network: 'stellar:testnet',
      asset: TESTNET_NATIVE_SAC,
      merchant: merchant.publicKey(),
      method: 'GET',
      origin: parsedUrl.origin,
      path: parsedUrl.pathname,
      query: '',
      sku: 'pq-governed-mpp-signal',
      bodyHash: '',
      amountBoundStroops: '30000000',
      expiryLedger: String(expiryLedger),
    };
    commitmentHash = computePurchaseCommitment(descriptor);

    registerMandateRes = await submitPqGovernance({
      server,
      feePayerKp: feeSponsor,
      op: vault.call(
        'register_mandate',
        addr(merchant.publicKey()),
        bytes(commitmentHash),
        i128(40_000_000n),
        u32(expiryLedger),
        u64(20261218),
      ),
      pqOwnerContractId,
      keyEpoch: 0n,
      privateKeyObject: pqKey1.privateKeyObject,
    });
    mandateId = Buffer.from(sdk.scValToNative(registerMandateRes.returnValue)).toString('hex');

    registerInvoiceRes = await submitSoroban(
      server,
      merchant,
      vault.call(
        'register_invoice',
        addr(merchant.publicKey()),
        i128(15_000_000n),
        bytes(commitmentHash),
        u32(expiryLedger),
        u64(1),
        bytes(mandateId),
      ),
    );
    invoiceId = Buffer.from(sdk.scValToNative(registerInvoiceRes.returnValue)).toString('hex');

    // 7. 0-XLM Agent settles 1.50 XLM over Stellar MPP against PQ-governed Vault
    mppResult = await payMppFromVault({
      url: mppServer.url,
      vaultContractId,
      agentSecret: zeroBalanceAgent.secret(),
      invoiceId,
      rpcUrl: TESTNET_RPC,
      commitment: descriptor,
      approvedCommitmentHash: commitmentHash,
    });
    if (mppResult.status !== 200 || mppResult.receipt?.status !== 'success') {
      throw new Error(`Expected PQ-governed MPP HTTP 200 success, got ${mppResult.status}`);
    }
  } finally {
    await mppServer.close();
  }

  // 8. Post-Quantum Key Rotation (`pqKey1 -> pqKey2`, `key_epoch: 0 -> 1`) with FIPS 204 Rotate PoP
  const rotatePopDigest = computePqRotatePopDigest({
    networkPassphrase: sdk.Networks.TESTNET,
    pqOwnerContractId,
    nextEpoch: 1n,
    newPublicKey: pqKey2.rawPublicKey,
  });
  const rotatePopSig = signMlDsa65Digest(rotatePopDigest, pqKey2.privateKeyObject);
  const rotateKeyRes = await submitPqGovernance({
    server,
    feePayerKp: feeSponsor,
    op: pqOwner.call('rotate_key', bytes(pqKey2.rawPublicKey), bytes(rotatePopSig)),
    pqOwnerContractId,
    keyEpoch: 0n,
    privateKeyObject: pqKey1.privateKeyObject,
  });
  const newEpoch = BigInt(sdk.scValToNative(rotateKeyRes.returnValue));
  if (newEpoch !== 1n) throw new Error(`Expected rotated key_epoch=1, got ${newEpoch}`);

  // 9. Red-Team Live RPC Adversarial Drills (must all be rejected on live Soroban Testnet RPC with exact codes!)
  const DRILL_AUTH_TTL_LEDGERS = 1_500_000;
  // Drill A: Stale epoch 0 signature after rotation -> `#6 StaleKeyEpoch`
  const staleSim = await preparePqAuthorizedOp({
    server,
    feePayerKp: feeSponsor,
    op: vault.call('set_paused', val(true, 'bool')),
    pqOwnerContractId,
    keyEpoch: 0n,
    privateKeyObject: pqKey1.privateKeyObject,
    ttlOffsetLedgers: DRILL_AUTH_TTL_LEDGERS,
  });
  const staleDiag = extractDiagnosticSummary(staleSim.sim2);
  if (!staleDiag.isError || !staleDiag.contractCodes.includes(6)) {
    throw new Error(`Expected StaleKeyEpoch (#6) on stale epoch 0 proof, got: ${staleDiag.summary}`);
  }

  // Drill B: Retired key `pqKey1` claiming `key_epoch = 1` -> native CAP-0087 `ml_dsa_65_verify` host trap
  const retiredKeySim = await preparePqAuthorizedOp({
    server,
    feePayerKp: feeSponsor,
    op: vault.call('set_paused', val(true, 'bool')),
    pqOwnerContractId,
    keyEpoch: 1n,
    privateKeyObject: pqKey1.privateKeyObject,
    ttlOffsetLedgers: DRILL_AUTH_TTL_LEDGERS,
  });
  const retiredDiag = extractDiagnosticSummary(retiredKeySim.sim2);
  if (!retiredDiag.isError || !retiredDiag.sawCryptoError) {
    throw new Error(`Expected CAP-0087 sceCrypto failure for retired ML-DSA-65 key, got: ${retiredDiag.summary}`);
  }

  // Drill C: Withdraw to `attacker` even signed with active `pqKey2` -> `#8 WithdrawRecipientMismatch`
  const hijackWithdrawSim = await preparePqAuthorizedOp({
    server,
    feePayerKp: feeSponsor,
    op: vault.call('withdraw', addr(attacker.publicKey()), i128(10_000_000n)),
    pqOwnerContractId,
    keyEpoch: 1n,
    privateKeyObject: pqKey2.privateKeyObject,
    ttlOffsetLedgers: DRILL_AUTH_TTL_LEDGERS,
  });
  const hijackDiag = extractDiagnosticSummary(hijackWithdrawSim.sim2);
  if (!hijackDiag.isError || !hijackDiag.contractCodes.includes(8)) {
    throw new Error(`Expected WithdrawRecipientMismatch (#8), got: ${hijackDiag.summary}`);
  }

  // Drill D: Downgrade `set_invoice_only(false)` signed with active `pqKey2` -> `#9 InvalidAuthArgs`
  const downgradeSim = await preparePqAuthorizedOp({
    server,
    feePayerKp: feeSponsor,
    op: vault.call('set_invoice_only', val(false, 'bool')),
    pqOwnerContractId,
    keyEpoch: 1n,
    privateKeyObject: pqKey2.privateKeyObject,
    ttlOffsetLedgers: DRILL_AUTH_TTL_LEDGERS,
  });
  const downgradeDiag = extractDiagnosticSummary(downgradeSim.sim2);
  if (!downgradeDiag.isError || !downgradeDiag.contractCodes.includes(9)) {
    throw new Error(`Expected InvalidAuthArgs (#9) on set_invoice_only(false), got: ${downgradeDiag.summary}`);
  }

  // Drill E: Direct SAC `transfer` using `PqOwnerAccount` in enforcing auth mode -> `#5 TargetContractNotAllowed`
  // (Constructs explicit SorobanAuthorizationEntry so RPC enforces `PqOwnerAccount::__check_auth` first,
  //  rather than failing in recording-mode `SAC.transfer` due to `PqOwnerAccount`'s 0-stroop balance.)
  const sacContract = new sdk.Contract(TESTNET_NATIVE_SAC);
  const latestForDrillE = await server.getLatestLedger();
  const drillEValidUntil = latestForDrillE.sequence + DRILL_AUTH_TTL_LEDGERS;
  const rawTransferEntry = new sdk.xdr.SorobanAuthorizationEntry({
    credentials: sdk.xdr.SorobanCredentials.sorobanCredentialsAddress(
      new sdk.xdr.SorobanAddressCredentials({
        address: sdk.Address.fromString(pqOwnerContractId).toScAddress(),
        nonce: sdk.xdr.Int64.fromString('2026121899'),
        signatureExpirationLedger: 0,
        signature: sdk.xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new sdk.xdr.SorobanAuthorizedInvocation({
      function: sdk.xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new sdk.xdr.InvokeContractArgs({
          contractAddress: sdk.Address.fromString(TESTNET_NATIVE_SAC).toScAddress(),
          functionName: 'transfer',
          args: [
            addr(pqOwnerContractId),
            addr(attacker.publicKey()),
            i128(1_000_000n),
          ],
        }),
      ),
      subInvocations: [],
    }),
  });
  const signedTransferAuth = authorizePqOwnerEntry({
    entry: rawTransferEntry,
    pqOwnerContractId,
    keyEpoch: 1n,
    privateKeyObject: pqKey2.privateKeyObject,
    validUntilLedgerSeq: drillEValidUntil,
    networkPassphrase: sdk.Networks.TESTNET,
  });
  const rawTransferOp = sacContract.call(
    'transfer',
    addr(pqOwnerContractId),
    addr(attacker.publicKey()),
    i128(1_000_000n),
  );
  const sponsorAccForDrillE = await server.getAccount(feeSponsor.publicKey());
  const parsedTransferTx = sdk.TransactionBuilder.fromXDR(
    new sdk.TransactionBuilder(sponsorAccForDrillE, {
      fee: '300000',
      networkPassphrase: sdk.Networks.TESTNET,
    }).addOperation(rawTransferOp).setTimeout(0).build().toXDR(),
    sdk.Networks.TESTNET,
  );
  const enforcingTransferTx = new sdk.TransactionBuilder(
    await server.getAccount(feeSponsor.publicKey()),
    { fee: '300000', networkPassphrase: sdk.Networks.TESTNET },
  ).addOperation(sdk.Operation.invokeHostFunction({
    func: parsedTransferTx.operations[0].func,
    auth: [signedTransferAuth.entry],
  })).setTimeout(0).build();
  const directTransferSim2 = await server.simulateTransaction(enforcingTransferTx);
  const transferDiag = extractDiagnosticSummary(directTransferSim2);
  if (!transferDiag.isError || !transferDiag.contractCodes.includes(5)) {
    throw new Error(`Expected TargetContractNotAllowed (#5) on direct SAC transfer, got: ${transferDiag.summary}`);
  }

  // 10. Post-Quantum Emergency Incident Response (`pqKey2` at `key_epoch = 1`):
  //     - Rotate compromised agent (`set_agent`, clearing `AgentSigner`)
  //     - Freeze vault (`set_paused(true)`)
  //     - Withdraw `1.00 XLM` to immutable `coldTreasury` (`2.50 XLM` remains in vault)
  const rotateAgentRes = await submitPqGovernance({
    server,
    feePayerKp: feeSponsor,
    op: vault.call('set_agent', addr(rotatedZeroBalanceAgent.publicKey())),
    pqOwnerContractId,
    keyEpoch: 1n,
    privateKeyObject: pqKey2.privateKeyObject,
  });
  const pauseRes = await submitPqGovernance({
    server,
    feePayerKp: feeSponsor,
    op: vault.call('set_paused', val(true, 'bool')),
    pqOwnerContractId,
    keyEpoch: 1n,
    privateKeyObject: pqKey2.privateKeyObject,
  });
  const withdrawRes = await submitPqGovernance({
    server,
    feePayerKp: feeSponsor,
    op: vault.call('withdraw', addr(coldTreasury.publicKey()), i128(10_000_000n)),
    pqOwnerContractId,
    keyEpoch: 1n,
    privateKeyObject: pqKey2.privateKeyObject,
  });

  // Confirm BOTH zero-balance agent keys remain 404 on Horizon after full lifecycle!
  for (const agentPk of [zeroBalanceAgent.publicKey(), rotatedZeroBalanceAgent.publicKey()]) {
    const after404 = await readAgentAccount(TESTNET_HORIZON, agentPk);
    if (after404.status !== 404) {
      throw new Error(`Expected agent ${agentPk} to remain Horizon 404 after run`);
    }
  }

  const evidence = {
    schema: PQ_EVIDENCE_SCHEMA,
    recordedAt: new Date().toISOString(),
    network: sdk.Networks.TESTNET,
    rpcUrl: TESTNET_RPC,
    horizonUrl: TESTNET_HORIZON,
    protocol: {
      sorobanProtocolVersion: 30,
      caps: ['CAP-0071-02 Address-Bound SorobanCredentials', 'CAP-0087 ML-DSA-65 (NIST FIPS 204)'],
      signatureAlgorithm: 'ML-DSA-65',
      publicKeyBytes: ML_DSA_65_PUBLIC_KEY_BYTES,
      signatureBytes: ML_DSA_65_SIGNATURE_BYTES,
      fips204Context: 'agentpay-guard-pq-owner-v1',
    },
    wasm: {
      pqOwnerAccount: {
        sha256: pqWasmSha256,
        bytes: pqWasm.length,
        uploadTxHash: uploadPqRes.hash,
      },
      allowanceGuard: {
        sha256: EXPECTED_VAULT_WASM_SHA256,
        bytes: vaultWasm.length,
        modified: false,
      },
    },
    contracts: {
      pqOwnerContractId,
      vaultContractId,
      tokenSac: TESTNET_NATIVE_SAC,
    },
    actors: {
      coldTreasuryRecoveryRecipient: coldTreasury.publicKey(),
      feeSponsor: feeSponsor.publicKey(),
      funder: funder.publicKey(),
      merchant: merchant.publicKey(),
      initialZeroBalanceAgent: zeroBalanceAgent.publicKey(),
      rotatedZeroBalanceAgent: rotatedZeroBalanceAgent.publicKey(),
      agentsHorizonStatusBeforeAndAfter: 404,
      pqOwnerTokenBalanceStroops: '0',
    },
    pqKeys: {
      initialKeyEpoch0: {
        publicKeySha256: pqKey1.publicKeySha256Hex,
        publicKeyHex: pqKey1.publicKeyHex,
        initPopDigestHex: initPopDigest.toString('hex'),
        initPopSignatureHex: initPopSig.toString('hex'),
      },
      rotatedKeyEpoch1: {
        publicKeySha256: pqKey2.publicKeySha256Hex,
        publicKeyHex: pqKey2.publicKeyHex,
        rotatePopDigestHex: rotatePopDigest.toString('hex'),
        rotatePopSignatureHex: rotatePopSig.toString('hex'),
      },
      finalKeyEpoch: 1,
    },
    mandateAndSpend: {
      mandateId,
      invoiceId,
      mandateExpiryLedger: expiryLedger,
      commitmentHash,
      descriptor,
      depositedStroops: '50000000',
      mppSettledAmountStroops: '15000000',
      mppReceiptTxHash: mppResult.receipt.reference,
      coldTreasuryWithdrawnStroops: '10000000',
      finalVaultBalanceStroops: '25000000',
      finalVaultPaused: true,
    },
    recordedFips204Vectors: {
      mandateGovernanceEpoch0: {
        txHash: registerMandateRes.hash,
        ledger: registerMandateRes.ledger,
        minResourceFeeStroops: registerMandateRes.minResourceFeeStroops,
        envelopeXdr: registerMandateRes.envelopeXdr,
        authPayloadHashHex: registerMandateRes.signedMeta.authPayloadHashHex,
        signingDigestHex: registerMandateRes.signedMeta.signingDigestHex,
        signatureHex: registerMandateRes.signedMeta.signatureHex,
      },
      coldWithdrawGovernanceEpoch1: {
        txHash: withdrawRes.hash,
        ledger: withdrawRes.ledger,
        minResourceFeeStroops: withdrawRes.minResourceFeeStroops,
        envelopeXdr: withdrawRes.envelopeXdr,
        authPayloadHashHex: withdrawRes.signedMeta.authPayloadHashHex,
        signingDigestHex: withdrawRes.signedMeta.signingDigestHex,
        signatureHex: withdrawRes.signedMeta.signatureHex,
      },
    },
    redTeamDrills: {
      staleEpochReplay: {
        blocked: true,
        expectedCode: '#6 StaleKeyEpoch',
        contractCodes: staleDiag.contractCodes,
        rpcError: staleDiag.summary,
        validUntilLedgerSeq: staleSim.validUntilLedgerSeq,
        simulationEnvelopeXdr: staleSim.txWithAuth.toXDR(),
      },
      retiredPqKeyAtEpoch1: {
        blocked: true,
        expectedCode: 'CAP-0087 ml_dsa_65_verify trap',
        sawCryptoError: retiredDiag.sawCryptoError,
        rpcError: retiredDiag.summary,
        validUntilLedgerSeq: retiredKeySim.validUntilLedgerSeq,
        simulationEnvelopeXdr: retiredKeySim.txWithAuth.toXDR(),
      },
      attackerWithdrawHijack: {
        blocked: true,
        expectedCode: '#8 WithdrawRecipientMismatch',
        contractCodes: hijackDiag.contractCodes,
        rpcError: hijackDiag.summary,
        validUntilLedgerSeq: hijackWithdrawSim.validUntilLedgerSeq,
        simulationEnvelopeXdr: hijackWithdrawSim.txWithAuth.toXDR(),
      },
      invoiceOnlyDowngrade: {
        blocked: true,
        expectedCode: '#9 InvalidAuthArgs',
        contractCodes: downgradeDiag.contractCodes,
        rpcError: downgradeDiag.summary,
        validUntilLedgerSeq: downgradeSim.validUntilLedgerSeq,
        simulationEnvelopeXdr: downgradeSim.txWithAuth.toXDR(),
      },
      directTokenTransfer: {
        blocked: true,
        expectedCode: '#5 TargetContractNotAllowed',
        contractCodes: transferDiag.contractCodes,
        rpcError: transferDiag.summary,
        validUntilLedgerSeq: drillEValidUntil,
        simulationEnvelopeXdr: enforcingTransferTx.toXDR(),
      },
    },
    txs: {
      uploadPqWasm: uploadPqRes.hash,
      deployPqOwner: deployPqRes.hash,
      deployVault: deployVaultRes.hash,
      bindVault: bindRes.hash,
      allowMerchant: allowMerchantRes.hash,
      setAgentSigner: setSignerRes.hash,
      depositVault: depositRes.hash,
      registerMandate: registerMandateRes.hash,
      registerInvoice: registerInvoiceRes.hash,
      mppSponsoredSpend: mppResult.receipt.reference,
      rotatePqKey: rotateKeyRes.hash,
      emergencyRotateAgent: rotateAgentRes.hash,
      emergencyPauseVault: pauseRes.hash,
      coldTreasuryWithdraw: withdrawRes.hash,
    },
  };

  if (SECRET_PATTERN.test(JSON.stringify(evidence))) {
    throw new Error('Refusing to write PQ evidence containing secret-key pattern');
  }
  const outPath = path.resolve(REPO_ROOT, 'docs/evidence-v66-pq.json');
  fs.writeFileSync(outPath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  return evidence;
}

export const REQUIRED_PQ_TX_ROLES = Object.freeze([
  'uploadPqWasm',
  'deployPqOwner',
  'deployVault',
  'bindVault',
  'allowMerchant',
  'setAgentSigner',
  'depositVault',
  'registerMandate',
  'registerInvoice',
  'mppSponsoredSpend',
  'rotatePqKey',
  'emergencyRotateAgent',
  'emergencyPauseVault',
  'coldTreasuryWithdraw',
]);

function decodeInvokeContractEnvelope(envelopeXdr, networkPassphrase, label) {
  const parsed = sdk.TransactionBuilder.fromXDR(envelopeXdr, networkPassphrase);
  const inner = parsed instanceof sdk.FeeBumpTransaction ? parsed.innerTransaction : parsed;
  if ((inner.operations?.length ?? 0) !== 1) {
    throw new Error(`${label} expected exactly 1 Soroban operation in envelope XDR`);
  }
  const op = inner.operations[0];
  const hostFn = xdrField(op, 'func');
  const fnType = typeof hostFn?.switch === 'function' ? hostFn.switch().name : hostFn?.type;
  if (fnType !== 'hostFunctionTypeInvokeContract') {
    throw new Error(`${label} expected hostFunctionTypeInvokeContract, got ${fnType}`);
  }
  const invoke = xdrField(hostFn, 'invokeContract');
  const contractId = sdk.Address.fromScAddress(xdrField(invoke, 'contractAddress')).toString();
  const fnSym = xdrField(invoke, 'functionName');
  const functionName = Buffer.isBuffer(fnSym) || fnSym instanceof Uint8Array
    ? Buffer.from(fnSym).toString('utf8')
    : String(fnSym);
  const rawArgs = xdrField(invoke, 'args') ?? [];
  return {
    parsed,
    inner,
    op,
    contractId,
    functionName,
    rawArgs,
    nativeArgs: rawArgs.map((a) => sdk.scValToNative(a)),
  };
}

function parsePositiveStroops(value, label) {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) {
    throw new Error(`Invalid or non-positive ${label} amount (${value})`);
  }
  return BigInt(value);
}

export function verifyPqEvidenceOffline(
  doc,
  {
    expectedVaultWasmSha = EXPECTED_VAULT_WASM_SHA256,
    expectedPqWasmSha,
    expectedPqWasmBytes,
  } = {},
) {
  if (!doc || typeof doc !== 'object') {
    throw new Error('PQ evidence document must be an object');
  }
  if (SECRET_PATTERN.test(JSON.stringify(doc))) {
    throw new Error('PQ evidence contains a Stellar secret-key pattern');
  }
  if (doc.schema !== PQ_EVIDENCE_SCHEMA) {
    throw new Error(`Unexpected PQ evidence schema: ${doc.schema}`);
  }
  if (doc.network !== sdk.Networks.TESTNET) {
    throw new Error('PQ evidence must identify Stellar Testnet');
  }
  if (
    doc.wasm?.allowanceGuard?.sha256 !== expectedVaultWasmSha ||
    doc.wasm?.allowanceGuard?.modified !== false ||
    doc.wasm?.allowanceGuard?.bytes !== 28_638
  ) {
    throw new Error('PQ evidence must preserve unmodified AllowanceGuard WASM (28,638 bytes & SHA-256)');
  }

  const localPqPath = path.resolve(REPO_ROOT, 'contracts/pq-owner-account.wasm');
  const localPqBuf = fs.existsSync(localPqPath) ? fs.readFileSync(localPqPath) : null;
  const pinnedPqSha = expectedPqWasmSha ?? (localPqBuf ? sha256Hex(localPqBuf) : null);
  const pinnedPqBytes = expectedPqWasmBytes ?? (localPqBuf ? localPqBuf.length : null);
  if (!/^[0-9a-f]{64}$/.test(doc.wasm?.pqOwnerAccount?.sha256 ?? '')) {
    throw new Error('PQ evidence pqOwnerAccount.sha256 must be a valid 64-hex digest');
  }
  if (pinnedPqSha && doc.wasm.pqOwnerAccount.sha256 !== pinnedPqSha) {
    throw new Error('PQ evidence pqOwnerAccount.sha256 differs from local pq-owner-account.wasm');
  }
  if (
    !Number.isSafeInteger(doc.wasm?.pqOwnerAccount?.bytes) ||
    doc.wasm.pqOwnerAccount.bytes <= 0 ||
    (pinnedPqBytes !== null && doc.wasm.pqOwnerAccount.bytes !== pinnedPqBytes)
  ) {
    throw new Error(`PQ evidence pqOwnerAccount.bytes (${doc.wasm?.pqOwnerAccount?.bytes}) contradicts WASM artifact bytes (${pinnedPqBytes})`);
  }
  if (!/^[0-9a-f]{64}$/.test(doc.wasm?.pqOwnerAccount?.uploadTxHash ?? '')) {
    throw new Error('PQ evidence wasm.pqOwnerAccount.uploadTxHash must be a 64-hex transaction hash');
  }

  const pqOwnerContractId = doc.contracts?.pqOwnerContractId;
  const vaultContractId = doc.contracts?.vaultContractId;
  const tokenSac = doc.contracts?.tokenSac;
  const coldTreasury = doc.actors?.coldTreasuryRecoveryRecipient;
  if (
    !sdk.StrKey.isValidContract(pqOwnerContractId) ||
    !sdk.StrKey.isValidContract(vaultContractId) ||
    pqOwnerContractId === vaultContractId
  ) {
    throw new Error('Invalid pqOwnerContractId or vaultContractId');
  }
  if (!sdk.StrKey.isValidContract(tokenSac) || tokenSac === pqOwnerContractId || tokenSac === vaultContractId) {
    throw new Error('Invalid or missing contracts.tokenSac SAC address');
  }
  if (!sdk.StrKey.isValidEd25519PublicKey(coldTreasury)) {
    throw new Error('Invalid coldTreasuryRecoveryRecipient');
  }
  for (const [actorField, label] of [
    ['feeSponsor', 'fee sponsor'],
    ['funder', 'funder'],
    ['merchant', 'merchant'],
    ['initialZeroBalanceAgent', 'initial zero-balance agent'],
    ['rotatedZeroBalanceAgent', 'rotated zero-balance agent'],
  ]) {
    if (!sdk.StrKey.isValidEd25519PublicKey(doc.actors?.[actorField])) {
      throw new Error(`Invalid or missing actors.${actorField} (${label})`);
    }
  }
  if (doc.actors.initialZeroBalanceAgent === doc.actors.rotatedZeroBalanceAgent) {
    throw new Error('Initial and rotated zero-balance agent addresses must be distinct across rotation');
  }
  if (doc.actors.agentsHorizonStatusBeforeAndAfter !== 404) {
    throw new Error('actors.agentsHorizonStatusBeforeAndAfter must record Horizon 404 status');
  }

  // 1. Validate mandateAndSpend fields, cross-links, and balance conservation
  const ms = doc.mandateAndSpend;
  if (!ms || typeof ms !== 'object' || !ms.descriptor || typeof ms.descriptor !== 'object') {
    throw new Error('Missing mandateAndSpend or descriptor section');
  }
  if (!/^[0-9a-f]{64}$/.test(ms.mandateId ?? '')) {
    throw new Error('Invalid or missing mandateAndSpend.mandateId');
  }
  if (!/^[0-9a-f]{64}$/.test(ms.invoiceId ?? '') || ms.invoiceId === ms.mandateId) {
    throw new Error('Invalid or missing mandateAndSpend.invoiceId');
  }
  if (!/^[0-9a-f]{64}$/.test(ms.mppReceiptTxHash ?? '')) {
    throw new Error('Invalid or missing mandateAndSpend.mppReceiptTxHash receipt transaction');
  }
  if (!/^[0-9a-f]{64}$/.test(ms.commitmentHash ?? '')) {
    throw new Error('PQ mandate descriptor commitment mismatch (missing commitmentHash)');
  }
  const recomputedCommitment = computePurchaseCommitment(ms.descriptor);
  if (recomputedCommitment !== ms.commitmentHash) {
    throw new Error('PQ mandate descriptor commitment mismatch');
  }
  if (ms.descriptor.asset !== tokenSac) {
    throw new Error('Mandate descriptor asset does not match contracts.tokenSac');
  }
  if (ms.descriptor.merchant !== doc.actors.merchant) {
    throw new Error('actors.merchant mismatch with mandate descriptor merchant');
  }
  if (
    !Number.isSafeInteger(ms.mandateExpiryLedger) ||
    ms.mandateExpiryLedger <= 0 ||
    String(ms.mandateExpiryLedger) !== String(ms.descriptor.expiryLedger)
  ) {
    throw new Error('mandateExpiryLedger mismatch with descriptor.expiryLedger');
  }
  const depositedStroops = parsePositiveStroops(ms.depositedStroops ?? '50000000', 'depositedStroops');
  const settledStroops = parsePositiveStroops(ms.mppSettledAmountStroops, 'mppSettledAmountStroops settlement');
  const withdrawnStroops = parsePositiveStroops(ms.coldTreasuryWithdrawnStroops, 'coldTreasuryWithdrawnStroops');
  const finalBalanceStroops = parsePositiveStroops(ms.finalVaultBalanceStroops, 'finalVaultBalanceStroops balance');
  const descriptorBoundStroops = parsePositiveStroops(ms.descriptor.amountBoundStroops, 'descriptor.amountBoundStroops');
  if (settledStroops > descriptorBoundStroops) {
    throw new Error('mppSettledAmountStroops settlement amount exceeds mandate amountBoundStroops');
  }
  if (depositedStroops - settledStroops - withdrawnStroops !== finalBalanceStroops) {
    throw new Error(
      `Vault balance conservation mismatch: ${depositedStroops} - ${settledStroops} - ${withdrawnStroops} != ${finalBalanceStroops}`,
    );
  }
  if (ms.finalVaultPaused !== true) {
    throw new Error('mandateAndSpend.finalVaultPaused must be true');
  }

  // 2. Cryptographically verify NIST FIPS 204 ML-DSA-65 Init PoP & Rotate PoP signatures offline
  const k0 = doc.pqKeys?.initialKeyEpoch0;
  const k1 = doc.pqKeys?.rotatedKeyEpoch1;
  if (!k0 || !k1) {
    throw new Error('Missing pqKeys.initialKeyEpoch0 or pqKeys.rotatedKeyEpoch1');
  }
  if (doc.pqKeys.finalKeyEpoch !== 1) {
    throw new Error(`Expected pqKeys.finalKeyEpoch=1 after rotation, got ${doc.pqKeys.finalKeyEpoch}`);
  }
  if (sha256Hex(Buffer.from(k0.publicKeyHex ?? '', 'hex')) !== k0.publicKeySha256) {
    throw new Error('Initial ML-DSA-65 public key SHA-256 mismatch');
  }
  if (sha256Hex(Buffer.from(k1.publicKeyHex ?? '', 'hex')) !== k1.publicKeySha256) {
    throw new Error('Rotated ML-DSA-65 public key SHA-256 mismatch');
  }
  if (k0.publicKeySha256 === k1.publicKeySha256) {
    throw new Error('Rotated ML-DSA-65 public key SHA-256 must differ from initial key');
  }

  const initDigest = computePqInitPopDigest({
    networkPassphrase: doc.network,
    recoveryRecipient: coldTreasury,
    publicKey: k0.publicKeyHex,
  });
  if (initDigest.toString('hex') !== k0.initPopDigestHex) {
    throw new Error('Recomputed Init PoP digest mismatch');
  }
  if (!verifyMlDsa65Digest(initDigest, k0.initPopSignatureHex, k0.publicKeyHex)) {
    throw new Error('FIPS 204 ML-DSA-65 Init PoP signature failed offline verification');
  }

  const rotateDigest = computePqRotatePopDigest({
    networkPassphrase: doc.network,
    pqOwnerContractId,
    nextEpoch: 1n,
    newPublicKey: k1.publicKeyHex,
  });
  if (rotateDigest.toString('hex') !== k1.rotatePopDigestHex) {
    throw new Error('Recomputed Rotate PoP digest mismatch');
  }
  if (!verifyMlDsa65Digest(rotateDigest, k1.rotatePopSignatureHex, k1.publicKeyHex)) {
    throw new Error('FIPS 204 ML-DSA-65 Rotate PoP signature failed offline verification');
  }

  // 3. Re-parse both recorded on-chain Soroban transaction envelopes (Epoch 0 Mandate & Epoch 1 Cold Withdraw),
  //    verify target vault contract, function name, and decoded arguments, and verify 3,309-byte ML-DSA-65 signatures!
  const mandateVec = doc.recordedFips204Vectors?.mandateGovernanceEpoch0;
  const withdrawVec = doc.recordedFips204Vectors?.coldWithdrawGovernanceEpoch1;
  for (const [label, vec, expectedEpoch, pubKeyHex, wrongPubKeyHex, expectedFn] of [
    ['mandateGovernanceEpoch0', mandateVec, 0n, k0.publicKeyHex, k1.publicKeyHex, 'register_mandate'],
    ['coldWithdrawGovernanceEpoch1', withdrawVec, 1n, k1.publicKeyHex, k0.publicKeyHex, 'withdraw'],
  ]) {
    if (!vec || typeof vec !== 'object') {
      throw new Error(`Missing recordedFips204Vectors.${label}`);
    }
    if (!Number.isSafeInteger(vec.ledger) || vec.ledger <= 0) {
      throw new Error(`${label} missing valid recorded ledger sequence`);
    }
    const decoded = decodeInvokeContractEnvelope(vec.envelopeXdr, doc.network, label);
    const txHash = Buffer.from(decoded.parsed.hash()).toString('hex');
    if (txHash !== vec.txHash) {
      throw new Error(`${label} envelope XDR hash ${txHash} != recorded ${vec.txHash}`);
    }
    if (decoded.inner.source !== doc.actors.feeSponsor) {
      throw new Error(`${label} envelope source ${decoded.inner.source} != actors.feeSponsor`);
    }
    if (decoded.contractId !== vaultContractId) {
      throw new Error(`${label} XDR target contract ${decoded.contractId} != vaultContractId ${vaultContractId}`);
    }
    if (decoded.functionName !== expectedFn) {
      throw new Error(`${label} XDR function ${decoded.functionName} != expected ${expectedFn}`);
    }
    if (expectedFn === 'register_mandate') {
      const [argMerchant, argPurpose, argMaxAmount, argExpiry] = decoded.nativeArgs;
      if (
        argMerchant !== doc.actors.merchant ||
        Buffer.from(argPurpose).toString('hex') !== ms.commitmentHash ||
        BigInt(argMaxAmount) < descriptorBoundStroops ||
        BigInt(argMaxAmount) < settledStroops ||
        Number(argExpiry) !== ms.mandateExpiryLedger
      ) {
        throw new Error(`${label} decoded register_mandate arguments contradict mandateAndSpend`);
      }
    } else if (expectedFn === 'withdraw') {
      const [argDest, argAmount] = decoded.nativeArgs;
      if (argDest !== coldTreasury || BigInt(argAmount) !== withdrawnStroops) {
        throw new Error(`${label} decoded withdraw arguments contradict coldTreasury / coldTreasuryWithdrawnStroops`);
      }
    }
    const authEntries = decoded.op.auth ?? [];
    if (authEntries.length !== 1) {
      throw new Error(`${label} expected 1 auth entry in XDR`);
    }
    const entry = authEntries[0];
    const creds = xdrField(entry, 'credentials');
    const addrCreds = xdrField(creds, 'address') ?? xdrField(creds, 'addressV2');
    const expLedger = Number(xdrField(addrCreds, 'signatureExpirationLedger'));
    const { payloadHash } = computePqSorobanAuthPayloadHash({
      entry,
      pqOwnerContractId,
      validUntilLedgerSeq: expLedger,
      networkPassphrase: doc.network,
    });
    if (payloadHash.toString('hex') !== vec.authPayloadHashHex) {
      throw new Error(`${label} recomputed Soroban authPayloadHash mismatch`);
    }
    const decodedProof = decodePqAuthProofScVal(xdrField(addrCreds, 'signature'));
    if (decodedProof.keyEpoch !== expectedEpoch || decodedProof.signatureHex !== vec.signatureHex) {
      throw new Error(`${label} decoded PqAuthProof mismatch`);
    }
    const signingDigest = computePqAuthSigningDigest({
      networkPassphrase: doc.network,
      pqOwnerContractId,
      keyEpoch: expectedEpoch,
      authPayloadHash: payloadHash,
    });
    if (signingDigest.toString('hex') !== vec.signingDigestHex) {
      throw new Error(`${label} recomputed PQ signingDigest mismatch`);
    }
    if (!verifyMlDsa65Digest(signingDigest, decodedProof.signature, pubKeyHex)) {
      throw new Error(`${label} FIPS 204 ML-DSA-65 signature failed verification`);
    }
    if (verifyMlDsa65Digest(signingDigest, decodedProof.signature, wrongPubKeyHex)) {
      throw new Error(`${label} ML-DSA-65 signature unexpectedly verified under wrong epoch key!`);
    }
  }
  if (withdrawVec.ledger < mandateVec.ledger) {
    throw new Error('coldWithdrawGovernanceEpoch1 ledger precedes mandateGovernanceEpoch0 ledger');
  }

  // 4. Verify closed set of 14 distinct on-chain transaction roles, cross-references & 5 blocked Red-Team drills
  if (!doc.txs || typeof doc.txs !== 'object' || Array.isArray(doc.txs)) {
    throw new Error('PQ evidence must contain 14 valid 32-byte transaction hashes');
  }
  const txKeys = Object.keys(doc.txs);
  for (const requiredRole of REQUIRED_PQ_TX_ROLES) {
    if (!Object.hasOwn(doc.txs, requiredRole)) {
      throw new Error(`Missing required PQ transaction role: ${requiredRole}`);
    }
  }
  for (const actualKey of txKeys) {
    if (!REQUIRED_PQ_TX_ROLES.includes(actualKey)) {
      throw new Error(`Unexpected extra PQ transaction role: ${actualKey}`);
    }
  }
  const txValues = REQUIRED_PQ_TX_ROLES.map((role) => doc.txs[role]);
  if (txValues.length !== 14 || !txValues.every((h) => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h))) {
    throw new Error('PQ evidence must contain 14 valid 32-byte transaction hashes');
  }
  if (new Set(txValues).size !== 14) {
    throw new Error('PQ evidence transaction hashes must all be distinct');
  }
  if (doc.txs.uploadPqWasm !== doc.wasm.pqOwnerAccount.uploadTxHash) {
    throw new Error('txs.uploadPqWasm does not match wasm.pqOwnerAccount.uploadTxHash');
  }
  if (doc.txs.registerMandate !== mandateVec.txHash) {
    throw new Error('txs.registerMandate transaction hash mismatch with mandateGovernanceEpoch0');
  }
  if (doc.txs.coldTreasuryWithdraw !== withdrawVec.txHash) {
    throw new Error('txs.coldTreasuryWithdraw transaction hash mismatch with coldWithdrawGovernanceEpoch1');
  }
  if (doc.txs.mppSponsoredSpend !== ms.mppReceiptTxHash) {
    throw new Error('txs.mppSponsoredSpend transaction hash mismatch with mandateAndSpend.mppReceiptTxHash');
  }

  const drillExpectations = [
    ['staleEpochReplay', 6],
    ['retiredPqKeyAtEpoch1', 'crypto'],
    ['attackerWithdrawHijack', 8],
    ['invoiceOnlyDowngrade', 9],
    ['directTokenTransfer', 5],
  ];
  for (const [dk, expected] of drillExpectations) {
    const rec = doc.redTeamDrills?.[dk];
    if (rec?.blocked !== true) {
      throw new Error(`PQ Red-Team drill ${dk} must be recorded as blocked`);
    }
    if (typeof rec.rpcError !== 'string' || rec.rpcError.trim().length === 0) {
      throw new Error(`PQ Red-Team drill ${dk} missing recorded rpcError diagnostic`);
    }
    if (expected === 'crypto') {
      if (rec.sawCryptoError !== true) {
        throw new Error(`PQ Red-Team drill ${dk} must record sawCryptoError=true`);
      }
    } else if (!Array.isArray(rec.contractCodes) || !rec.contractCodes.includes(expected)) {
      throw new Error(`PQ Red-Team drill ${dk} must record contract error #${expected}`);
    }
  }

  return {
    ok: true,
    algorithm: 'ML-DSA-65 (NIST FIPS 204 / CAP-0087)',
    pqOwnerContractId,
    vaultContractId,
    verifiedSignatures: 4,
    txCount: 14,
    recordedTxCount: 14,
    redTeamDrillsBlocked: 5,
    recordedHistoricalDrillsCount: 5,
    provenance: {
      signatures: 'offline_fips204_verified',
      transactions: 'recorded_evidence_schema_and_xdr_cross_checked',
      redTeamDrills: 'recorded_historical_simulation_evidence',
    },
  };
}

export async function verifyPqEvidenceLiveOnChain(
  doc,
  {
    rpcUrl = TESTNET_RPC,
    horizonUrl = TESTNET_HORIZON,
    expectedVaultWasmSha = EXPECTED_VAULT_WASM_SHA256,
    expectedPqWasmSha,
    expectedPqWasmBytes,
  } = {},
) {
  const offline = verifyPqEvidenceOffline(doc, {
    expectedVaultWasmSha,
    expectedPqWasmSha,
    expectedPqWasmBytes,
  });
  const server = new sdk.rpc.Server(rpcUrl, { timeout: READ_TIMEOUT_MS });
  const pqOwnerId = doc.contracts.pqOwnerContractId;
  const vaultId = doc.contracts.vaultContractId;
  const tokenSacId = doc.contracts.tokenSac;

  // 1. Verify on-chain ContractInstance WASM hashes for `PqOwnerAccount` & `AllowanceGuard`, plus `tokenSac` SAC type
  const [pqInstanceKey, vaultInstanceKey, sacInstanceKey] = [
    new sdk.Contract(pqOwnerId).getFootprint(),
    new sdk.Contract(vaultId).getFootprint(),
    new sdk.Contract(tokenSacId).getFootprint(),
  ];
  const entriesRes = await readWithTimeout(() => server.getLedgerEntries(pqInstanceKey, vaultInstanceKey, sacInstanceKey));
  if ((entriesRes.entries?.length ?? 0) !== 3) {
    throw new Error('Failed to fetch live ContractInstance entries for PQ Owner, Vault, and token SAC on Soroban RPC');
  }
  const byContract = new Map(entriesRes.entries.map((e) => {
    const cAddr = sdk.Address.fromScAddress(xdrField(xdrField(e.val, 'contractData'), 'contract')).toString();
    return [cAddr, e];
  }));
  const extractExecutable = (entry, label) => {
    if (!entry) throw new Error(`Missing live ContractInstance entry for ${label}`);
    const data = xdrField(entry.val, 'contractData');
    const scv = xdrField(data, 'val');
    const inst = xdrField(scv, 'instance');
    return xdrField(inst, 'executable');
  };
  const extractWasmHex = (entry, label) => {
    const exec = extractExecutable(entry, label);
    const execType = typeof exec?.switch === 'function' ? exec.switch().name : exec?.type;
    if (execType !== 'contractExecutableWasm') {
      throw new Error(`Expected direct contractExecutableWasm on ${label} (CAP-0085 external refs rejected per Advisory #2092), got ${execType}`);
    }
    const raw = xdrField(exec, 'wasmHash');
    const b = raw instanceof Uint8Array ? raw : raw?.value;
    if (!b) throw new Error(`Expected WASM executable on ${label}`);
    return Buffer.from(b).toString('hex');
  };
  const sacExec = extractExecutable(byContract.get(tokenSacId), 'tokenSac');
  const sacExecType = typeof sacExec?.switch === 'function' ? sacExec.switch().name : sacExec?.type;
  if (sacExecType !== 'contractExecutableStellarAsset') {
    throw new Error(`Expected tokenSac ${tokenSacId} executable to be contractExecutableStellarAsset, got ${sacExecType}`);
  }
  const livePqWasm = extractWasmHex(byContract.get(pqOwnerId), 'pqOwnerAccount');
  const liveVaultWasm = extractWasmHex(byContract.get(vaultId), 'vaultContract');
  if (livePqWasm !== doc.wasm.pqOwnerAccount.sha256) {
    throw new Error(`Live PQ Owner WASM ${livePqWasm} != recorded ${doc.wasm.pqOwnerAccount.sha256}`);
  }
  if (liveVaultWasm !== expectedVaultWasmSha) {
    throw new Error(`Live Vault WASM ${liveVaultWasm} != frozen ${expectedVaultWasmSha}`);
  }

  // 2. Read live `PqOwnerAccount::get_state()` & `AllowanceGuard::get_state()` via read-only simulation
  const dummySource = new sdk.Account('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', '0');
  const readContractView = async (contractId, method) => {
    const tx = new sdk.TransactionBuilder(dummySource, {
      fee: '100',
      networkPassphrase: sdk.Networks.TESTNET,
    }).addOperation(new sdk.Contract(contractId).call(method)).setTimeout(30).build();
    const sim = await readWithTimeout(() => server.simulateTransaction(tx));
    if (sdk.rpc.Api.isSimulationError(sim) || !sim.result?.retval) {
      throw new Error(`Live view ${contractId}.${method}() failed: ${sim.error ?? 'no retval'}`);
    }
    return sdk.scValToNative(sim.result.retval);
  };

  const [pqState, vaultState] = await Promise.all([
    readContractView(pqOwnerId, 'get_state'),
    readContractView(vaultId, 'get_state'),
  ]);

  if (BigInt(pqState.key_epoch) !== BigInt(doc.pqKeys.finalKeyEpoch)) {
    throw new Error(`Live PQ Owner key_epoch=${pqState.key_epoch} contradicts recorded finalKeyEpoch=${doc.pqKeys.finalKeyEpoch}`);
  }
  if (Buffer.from(pqState.public_key_sha256).toString('hex') !== doc.pqKeys.rotatedKeyEpoch1.publicKeySha256) {
    throw new Error('Live PQ Owner active ML-DSA-65 public_key_sha256 mismatch');
  }
  if (pqState.bound_vault !== vaultId) {
    throw new Error(`Live PQ Owner bound_vault ${pqState.bound_vault} != ${vaultId}`);
  }
  if (pqState.recovery_recipient !== doc.actors.coldTreasuryRecoveryRecipient) {
    throw new Error('Live PQ Owner recovery_recipient mismatch');
  }
  if (
    vaultState.owner !== pqOwnerId ||
    vaultState.agent !== doc.actors.rotatedZeroBalanceAgent ||
    vaultState.token !== tokenSacId ||
    vaultState.paused !== doc.mandateAndSpend.finalVaultPaused ||
    vaultState.invoice_only !== true ||
    BigInt(vaultState.balance) !== BigInt(doc.mandateAndSpend.finalVaultBalanceStroops)
  ) {
    throw new Error(
      `Live PQ-governed Vault state contradicts recorded evidence (balance=${vaultState.balance}, expected=${doc.mandateAndSpend.finalVaultBalanceStroops})`,
    );
  }

  // 3. Verify ALL 14 historical transactions live on Horizon/RPC, monotonic ledger causality, and XDR action bindings!
  const fetchLiveTx = async (role, txHash) => {
    const { status, body } = await readWithTimeout(async (signal) => {
      const res = await fetch(`${horizonUrl}/transactions/${txHash}`, { signal });
      return { status: res.status, body: res.status === 200 ? await res.json() : null };
    });
    if (status === 200) {
      if (body.successful !== true || body.hash !== txHash) {
        throw new Error(`Live Horizon transaction ${role} (${txHash}) unsuccessful or hash mismatch`);
      }
      return { role, txHash, ledger: Number(body.ledger), envelopeXdr: body.envelope_xdr };
    }
    const rTx = await readWithTimeout(() => server.getTransaction(txHash));
    if (rTx.status !== 'SUCCESS') {
      throw new Error(`Live Soroban RPC transaction ${role} (${txHash}) status=${rTx.status} (Horizon HTTP ${status})`);
    }
    const envXdr = typeof rTx.envelopeXdr?.toXDR === 'function' ? rTx.envelopeXdr.toXDR('base64') : String(rTx.envelopeXdr ?? '');
    return { role, txHash, ledger: Number(rTx.ledger), envelopeXdr: envXdr };
  };

  const liveTxs = await Promise.all(REQUIRED_PQ_TX_ROLES.map((role) => fetchLiveTx(role, doc.txs[role])));
  const liveTxByRole = Object.fromEntries(liveTxs.map((t) => [t.role, t]));
  for (let i = 1; i < REQUIRED_PQ_TX_ROLES.length; i += 1) {
    const prev = liveTxs[i - 1];
    const curr = liveTxs[i];
    if (!Number.isSafeInteger(curr.ledger) || curr.ledger < prev.ledger) {
      throw new Error(`Non-monotonic PQ lifecycle ledger order: ${prev.role}@${prev.ledger} -> ${curr.role}@${curr.ledger}`);
    }
  }
  if (liveTxByRole.registerMandate.ledger !== doc.recordedFips204Vectors.mandateGovernanceEpoch0.ledger) {
    throw new Error('Live registerMandate ledger mismatch with recorded mandateGovernanceEpoch0.ledger');
  }
  if (liveTxByRole.coldTreasuryWithdraw.ledger !== doc.recordedFips204Vectors.coldWithdrawGovernanceEpoch1.ledger) {
    throw new Error('Live coldTreasuryWithdraw ledger mismatch with recorded coldWithdrawGovernanceEpoch1.ledger');
  }

  // Verify live XDR operation payloads on key lifecycle steps (`bindVault`, `setAgentSigner`, `depositVault`, `mppSponsoredSpend`, `rotatePqKey`, `emergencyRotateAgent`, `emergencyPauseVault`, `coldTreasuryWithdraw`)
  const bindDecoded = decodeInvokeContractEnvelope(liveTxByRole.bindVault.envelopeXdr, doc.network, 'live.bindVault');
  if (bindDecoded.contractId !== pqOwnerId || bindDecoded.functionName !== 'bind_vault' || bindDecoded.nativeArgs[0] !== vaultId) {
    throw new Error('Live bindVault transaction XDR does not bind pqOwnerContractId -> vaultContractId');
  }
  const depositDecoded = decodeInvokeContractEnvelope(liveTxByRole.depositVault.envelopeXdr, doc.network, 'live.depositVault');
  if (
    depositDecoded.contractId !== vaultId ||
    depositDecoded.functionName !== 'deposit' ||
    depositDecoded.nativeArgs[0] !== doc.actors.funder ||
    BigInt(depositDecoded.nativeArgs[1]) !== BigInt(doc.mandateAndSpend.depositedStroops ?? '50000000')
  ) {
    throw new Error('Live depositVault transaction XDR contradicts recorded funder / deposited amount');
  }
  const mppDecoded = decodeInvokeContractEnvelope(liveTxByRole.mppSponsoredSpend.envelopeXdr, doc.network, 'live.mppSponsoredSpend');
  if (
    mppDecoded.contractId !== tokenSacId ||
    mppDecoded.functionName !== 'transfer' ||
    mppDecoded.nativeArgs[0] !== vaultId ||
    mppDecoded.nativeArgs[1] !== doc.actors.merchant ||
    BigInt(mppDecoded.nativeArgs[2]) !== BigInt(doc.mandateAndSpend.mppSettledAmountStroops)
  ) {
    throw new Error('Live mppSponsoredSpend transaction XDR contradicts recorded vault/merchant/settlement amount');
  }
  // Verify initialZeroBalanceAgent Ed25519 signature inside live `setAgentSigner` and `mppSponsoredSpend`!
  const setSignerDecoded = decodeInvokeContractEnvelope(liveTxByRole.setAgentSigner.envelopeXdr, doc.network, 'live.setAgentSigner');
  const expectedInitialAgentRaw = Buffer.from(sdk.StrKey.decodeEd25519PublicKey(doc.actors.initialZeroBalanceAgent));
  if (
    setSignerDecoded.contractId !== vaultId ||
    setSignerDecoded.functionName !== 'set_agent_signer' ||
    !Buffer.from(setSignerDecoded.nativeArgs[0]).equals(expectedInitialAgentRaw)
  ) {
    throw new Error('Live setAgentSigner transaction XDR does not match actors.initialZeroBalanceAgent');
  }
  const rotateAgentDecoded = decodeInvokeContractEnvelope(liveTxByRole.emergencyRotateAgent.envelopeXdr, doc.network, 'live.emergencyRotateAgent');
  if (
    rotateAgentDecoded.contractId !== vaultId ||
    rotateAgentDecoded.functionName !== 'set_agent' ||
    rotateAgentDecoded.nativeArgs[0] !== doc.actors.rotatedZeroBalanceAgent
  ) {
    throw new Error('Live emergencyRotateAgent transaction XDR does not rotate to actors.rotatedZeroBalanceAgent');
  }
  const rotatePqDecoded = decodeInvokeContractEnvelope(liveTxByRole.rotatePqKey.envelopeXdr, doc.network, 'live.rotatePqKey');
  if (rotatePqDecoded.contractId !== pqOwnerId || rotatePqDecoded.functionName !== 'rotate_key') {
    throw new Error('Live rotatePqKey transaction XDR does not call pqOwnerContractId.rotate_key');
  }

  // 4. Confirm both initial & rotated zero-balance agent keys currently return HTTP 404 on Horizon
  for (const agentPk of [doc.actors.initialZeroBalanceAgent, doc.actors.rotatedZeroBalanceAgent]) {
    const res = await readAgentAccount(horizonUrl, agentPk);
    if (res.status !== 404) {
      throw new Error(`Expected zero-balance agent ${agentPk} to remain 404 on Horizon (got ${res.status})`);
    }
  }

  // 5. Re-simulate the 5 adversarial Red-Team drill XDRs live against Soroban RPC whenever recorded & unexpired!
  let liveSimulatedRedTeamDrillsCount = 0;
  const drillChecks = [
    ['staleEpochReplay', (diag) => diag.isError && diag.contractCodes.includes(6)],
    ['retiredPqKeyAtEpoch1', (diag) => diag.isError && diag.sawCryptoError],
    ['attackerWithdrawHijack', (diag) => diag.isError && diag.contractCodes.includes(8)],
    ['invoiceOnlyDowngrade', (diag) => diag.isError && diag.contractCodes.includes(9)],
    ['directTokenTransfer', (diag) => diag.isError && diag.contractCodes.includes(5)],
  ];
  for (const [dk, predicate] of drillChecks) {
    const rec = doc.redTeamDrills?.[dk];
    if (
      typeof rec?.simulationEnvelopeXdr === 'string' &&
      Number.isSafeInteger(rec.validUntilLedgerSeq) &&
      entriesRes.latestLedger <= rec.validUntilLedgerSeq
    ) {
      const drillTx = sdk.TransactionBuilder.fromXDR(rec.simulationEnvelopeXdr, doc.network);
      const sim = await readWithTimeout(() => server.simulateTransaction(drillTx));
      const diag = extractDiagnosticSummary(sim);
      if (!predicate(diag)) {
        throw new Error(`Live RPC re-simulation of PQ Red-Team drill ${dk} failed expectation: ${diag.summary}`);
      }
      liveSimulatedRedTeamDrillsCount += 1;
    }
  }

  return {
    ok: true,
    algorithm: offline.algorithm,
    pqOwnerContractId: pqOwnerId,
    vaultContractId: vaultId,
    verifiedSignatures: offline.verifiedSignatures,
    liveVerified: true,
    latestLedger: entriesRes.latestLedger,
    keyEpoch: Number(pqState.key_epoch),
    vaultBalanceStroops: BigInt(vaultState.balance).toString(),
    vaultPaused: vaultState.paused,
    liveVerifiedTxCount: liveTxs.length,
    txLedgers: Object.fromEntries(liveTxs.map((t) => [t.role, t.ledger])),
    liveSimulatedRedTeamDrillsCount,
    recordedHistoricalDrillsCount: offline.recordedHistoricalDrillsCount,
    provenance: {
      signatures: 'offline_fips204_verified',
      contractInstancesAndWasm: 'live_soroban_rpc_ledger_entries',
      contractState: 'live_soroban_rpc_simulation',
      transactions: 'live_horizon_tx_history_and_xdr_verified',
      zeroBalanceAgents: 'live_horizon_current_404_verified',
      redTeamDrills: liveSimulatedRedTeamDrillsCount === 5
        ? 'live_soroban_rpc_resimulated_and_recorded_evidence'
        : 'recorded_historical_simulation_evidence_only',
    },
  };
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const verifyOnly = process.argv.includes('--verify');
  if (verifyOnly) {
    const doc = JSON.parse(fs.readFileSync(path.resolve(REPO_ROOT, 'docs/evidence-v66-pq.json'), 'utf8'));
    const pqWasm = fs.readFileSync(path.resolve(REPO_ROOT, 'contracts/pq-owner-account.wasm'));
    verifyPqEvidenceOffline(doc, { expectedPqWasmSha: sha256Hex(pqWasm) });
    const live = await verifyPqEvidenceLiveOnChain(doc);
    console.log(JSON.stringify(live, null, 2));
  } else {
    const evidence = await runLivePqOwnerTestnetProof();
    console.log(JSON.stringify({
      ok: true,
      pqOwnerContractId: evidence.contracts.pqOwnerContractId,
      vaultContractId: evidence.contracts.vaultContractId,
      pqWasmSha256: evidence.wasm.pqOwnerAccount.sha256,
      pqWasmBytes: evidence.wasm.pqOwnerAccount.bytes,
      txCount: Object.keys(evidence.txs).length,
      txs: evidence.txs,
    }, null, 2));
  }
}
