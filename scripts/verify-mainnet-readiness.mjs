// Live Stellar Mainnet (Protocol 30) readiness & cryptographic on-chain evidence verifier.
//
// Zero local side-effects (`0` ACL mutations, `0` transaction submissions, `0.0000000 XLM` cost):
// 1. Pre-deployment (`docs/evidence-v66-mainnet.json` absent):
//    - Verifies local `contracts/allowance-guard.wasm` SHA-256 (`11843f09...712aba`, 28,638 bytes).
//    - Connects live to Stellar Mainnet Soroban RPC (`protocolVersion === 30`) and verifies
//      on-chain footprint existence for Mainnet Native XLM SAC (`CAS3J7GY...`) and Official Circle
//      Mainnet USDC SAC (`CCW67TSZ...`).
//    - Optionally reads `.env.mainnet` public keys (read-only, skipped when `skipBurnerProbe: true`
//      or `--verify-only` / `--offline`) to report burner funding readiness.
// 2. Post-deployment (`docs/evidence-v66-mainnet.json` present):
//    - Downloads and SHA-256 verifies the 28,638-byte `ContractCode` directly from Mainnet RPC,
//      asserts `ScContractInstance` discriminant `0` (`contractExecutableWasm`, rejecting CAP-0085
//      `contractExecutableExternalRef`), verifies live persistent `Mandate`, `Invoice A`, `Invoice B`,
//      and `Refunded A` storage records + TTLs (`liveUntilLedgerSeq >= 67,500,000`), reads live
//      Native XLM SAC `Balance(vault) == 0` stroops directly from ledger state (no simulation required),
//      recomputes all 14 `TransactionEnvelope` XDR hashes under Stellar Public Mainnet passphrase,
//      chains deterministic `vaultId` -> `mandateId` -> `invoiceA` / `invoiceB` IDs across all 14
//      XDR operations, and cryptographically verifies the CAP-71 (`sorobanCredentialsAddressV2`)
//      64-byte Ed25519 signature of the `0 XLM` agent (`Horizon 404`).

import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as sdk from '@stellar/stellar-sdk';
import { computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';
import { computeX402SigningDigest, decodeX402AuthProofScVal } from '../x402/vault-signer.mjs';
import {
  EXPECTED_WASM_SHA256,
  MAINNET_HORIZON_URL,
  MAINNET_NATIVE_SAC,
  MAINNET_RPC_URLS,
  REQUIRED_MAINNET_TX_LABELS,
  buildMainnetDescriptor,
  computeAccountSpendableStroops,
  formatStroopsToXlm,
  inspectMainnetWasmUploadRequirement,
  parseXlmToStroops,
  resolveRepoRoot,
} from './mainnet-micro-proof.mjs';

const modernSdk = createRequire(new URL('../x402/package.json', import.meta.url))('@stellar/stellar-sdk');

export { EXPECTED_WASM_SHA256 };
export const MAINNET_CIRCLE_USDC_ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
export const MAINNET_CIRCLE_USDC_SAC = new sdk.Asset('USDC', MAINNET_CIRCLE_USDC_ISSUER).contractId(sdk.Networks.PUBLIC);
export const EXPECTED_WASM_BYTES = 28_638;
// Minimum Mainnet TTL floor covering the entire Jan-Feb 2027 Full Orbit judging window
export const MIN_MAINNET_TTL_LEDGER = 67_500_000;

const xdrField = (obj, k) => (typeof obj?.[k] === 'function' ? obj[k]() : obj?.[k]);
const xdrSwitch = (obj) => (typeof obj?.switch === 'function' ? obj.switch().name : obj?.type);
const xdrBytes = (v) => (
  v instanceof Uint8Array
    ? v
    : (v?.value instanceof Uint8Array
      ? v.value
      : (typeof v?.toXDR === 'function' ? v.toXDR() : Buffer.from(v)))
);
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function persistentDurability() {
  return typeof sdk.xdr.ContractDataDurability.persistent === 'function'
    ? sdk.xdr.ContractDataDurability.persistent()
    : sdk.xdr.ContractDataDurability.persistent;
}

function buildTupleDataKey(contractId, variantSymbol, hexId32) {
  return sdk.xdr.LedgerKey.contractData(
    new sdk.xdr.LedgerKeyContractData({
      contract: sdk.Address.fromString(contractId).toScAddress(),
      key: sdk.xdr.ScVal.scvVec([
        sdk.xdr.ScVal.scvSymbol(variantSymbol),
        sdk.xdr.ScVal.scvBytes(Buffer.from(hexId32, 'hex')),
      ]),
      durability: persistentDurability(),
    }),
  );
}

function buildSacBalanceKey(sacId, holderAddress) {
  return sdk.xdr.LedgerKey.contractData(
    new sdk.xdr.LedgerKeyContractData({
      contract: sdk.Address.fromString(sacId).toScAddress(),
      key: sdk.xdr.ScVal.scvVec([
        sdk.xdr.ScVal.scvSymbol('Balance'),
        sdk.Address.fromString(holderAddress).toScVal(),
      ]),
      durability: persistentDurability(),
    }),
  );
}

function readBurnerPublic(envPath) {
  if (!fs.existsSync(envPath)) return null;
  const text = fs.readFileSync(envPath, 'utf8');
  const owner = text.match(/^MAINNET_OWNER_PUBLIC=(G[A-Z2-7]{55})\s*$/m)?.[1] ?? null;
  const agent = text.match(/^MAINNET_AGENT_PUBLIC=(G[A-Z2-7]{55})\s*$/m)?.[1] ?? null;
  return owner ? { owner, agent } : null;
}

export function verifyLocalWasm(wasmPath = path.resolve(resolveRepoRoot(), 'contracts/allowance-guard.wasm')) {
  const bytes = fs.readFileSync(wasmPath);
  const sha256 = sha256Hex(bytes);
  return {
    ok: sha256 === EXPECTED_WASM_SHA256 && bytes.length === EXPECTED_WASM_BYTES,
    bytes: bytes.length,
    sha256,
    expectedSha256: EXPECTED_WASM_SHA256,
  };
}

function decodeInstanceWasmHashHex(entryVal, expectedContractId = null) {
  const data = xdrField(entryVal, 'contractData');
  if (!data) return null;
  const key = xdrField(data, 'key');
  if (xdrSwitch(key) !== 'scvLedgerKeyContractInstance') return null;
  if (expectedContractId) {
    const cAddr = sdk.Address.fromScAddress(xdrField(data, 'contract')).toString();
    if (cAddr !== expectedContractId) {
      throw new Error(`Mainnet ContractInstance address (${cAddr}) mismatches expected ${expectedContractId}`);
    }
  }
  const scVal = xdrField(data, 'val');
  const instance = xdrField(scVal, 'instance');
  const executable = xdrField(instance, 'executable');
  if (!executable) return null;
  const execType = xdrSwitch(executable);
  if (execType !== 'contractExecutableWasm') {
    throw new Error(`Mainnet vault instance must use direct contractExecutableWasm (CAP-0085 external refs rejected per Advisory #2092), got ${execType}`);
  }
  const wasmHash = xdrField(executable, 'wasmHash');
  if (!wasmHash) return null;
  return Buffer.from(xdrBytes(wasmHash)).toString('hex');
}

async function probeMainnetRpc(rpcUrls = MAINNET_RPC_URLS) {
  const custom = process.env.APG_MAINNET_RPC_URL;
  const candidates = custom ? [custom, ...rpcUrls] : [...rpcUrls];
  const errors = [];
  for (const url of candidates) {
    try {
      const server = new sdk.rpc.Server(url, { timeout: 12_000 });
      const [latest, net] = await Promise.all([
        server.getLatestLedger(),
        typeof server.getNetwork === 'function'
          ? server.getNetwork()
          : Promise.resolve({ passphrase: sdk.Networks.PUBLIC }),
      ]);
      if (net?.passphrase && net.passphrase !== sdk.Networks.PUBLIC) {
        throw new Error(`RPC passphrase mismatch (${net.passphrase})`);
      }
      if (!Number.isInteger(latest?.sequence) || latest.sequence <= 0) {
        throw new Error('Invalid latestLedger response');
      }
      const xlmKey = new sdk.Contract(MAINNET_NATIVE_SAC).getFootprint();
      const usdcKey = new sdk.Contract(MAINNET_CIRCLE_USDC_SAC).getFootprint();
      const entries = await server.getLedgerEntries(xlmKey, usdcKey);
      const protocolVersion = latest.protocolVersion ?? net?.protocolVersion ?? null;
      return {
        ok: (entries.entries?.length ?? 0) === 2 && protocolVersion === 30,
        rpcUrl: url,
        server,
        protocolVersion,
        latestLedger: latest.sequence,
        nativeXlmSac: MAINNET_NATIVE_SAC,
        circleUsdcSac: MAINNET_CIRCLE_USDC_SAC,
        sacEntriesVerified: entries.entries?.length ?? 0,
      };
    } catch (err) {
      errors.push(`${url}: ${err.message || err}`);
    }
  }
  throw new Error(`Unable to reach Stellar Mainnet Soroban RPC: ${errors.join(' | ')}`);
}

async function fetchHorizonAccount(publicKey) {
  const res = await fetch(`${MAINNET_HORIZON_URL}/accounts/${publicKey}`, {
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 404) {
    return {
      active: false,
      exists: false,
      xlmBalance: '0',
      horizonStatus: 404,
      subentryCount: 0,
      numSponsoring: 0,
      numSponsored: 0,
      sellingLiabilitiesStroops: 0n,
    };
  }
  if (!res.ok) throw new Error(`Mainnet Horizon HTTP ${res.status}`);
  const data = await res.json();
  const native = (data.balances || []).find((b) => b.asset_type === 'native');
  return {
    active: true,
    exists: true,
    xlmBalance: native?.balance ?? '0',
    horizonStatus: 200,
    subentryCount: Number(data.subentry_count ?? 0),
    numSponsoring: Number(data.num_sponsoring ?? 0),
    numSponsored: Number(data.num_sponsored ?? 0),
    sellingLiabilitiesStroops: parseXlmToStroops(native?.selling_liabilities ?? '0'),
  };
}

async function fetchMainnetBaseReserveStroops() {
  try {
    const res = await fetch(`${MAINNET_HORIZON_URL}/ledgers?order=desc&limit=1`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return 5_000_000n;
    const data = await res.json();
    const raw = data?._embedded?.records?.[0]?.base_reserve_in_stroops;
    return Number.isInteger(raw) && raw > 0 ? BigInt(raw) : 5_000_000n;
  } catch {
    return 5_000_000n;
  }
}

function computeMandateIdFromScVals(ownerPub, vaultId, rawArgs) {
  const [merchantScv, purposeScv, maxAmountScv, expiryScv, nonceScv] = rawArgs;
  const purposeBytes = Buffer.from(sdk.scValToNative(purposeScv));
  const preimage = Buffer.concat([
    Buffer.from('agentpay-mandate', 'utf8'),
    sdk.Address.fromString(ownerPub).toScVal().toXDR(),
    merchantScv.toXDR(),
    purposeBytes,
    maxAmountScv.toXDR(),
    expiryScv.toXDR(),
    nonceScv.toXDR(),
    sdk.Address.fromString(vaultId).toScVal().toXDR(),
  ]);
  return sha256Hex(preimage);
}

function computeInvoiceIdFromScVals(vaultId, rawArgs) {
  const [merchantScv, amountScv, purposeScv, expiryScv, nonceScv, mandateScv] = rawArgs;
  const purposeBytes = Buffer.from(sdk.scValToNative(purposeScv));
  const mandateBytes = Buffer.from(sdk.scValToNative(mandateScv));
  const preimage = Buffer.concat([
    merchantScv.toXDR(),
    amountScv.toXDR(),
    purposeBytes,
    expiryScv.toXDR(),
    nonceScv.toXDR(),
    mandateBytes,
    sdk.Address.fromString(vaultId).toScVal().toXDR(),
  ]);
  return sha256Hex(preimage);
}

function verifyCap71MainnetTransferAuth(envelopeXdr, { vaultId, agentPub, expectedInvoiceIdHex }) {
  const tx = modernSdk.TransactionBuilder.fromXDR(envelopeXdr, modernSdk.Networks.PUBLIC);
  if (tx instanceof modernSdk.FeeBumpTransaction) {
    throw new Error('Mainnet x402SmartAccountTransfer must not wrap an unexpected FeeBumpTransaction');
  }
  const op = tx.operations[0];
  if (!Array.isArray(op?.auth) || op.auth.length !== 1) {
    throw new Error(`Mainnet x402SmartAccountTransfer expected 1 SorobanAuthorizationEntry, got ${op?.auth?.length ?? 0}`);
  }
  const entry = op.auth[0];
  const credType = xdrSwitch(entry.credentials);
  if (credType !== 'sorobanCredentialsAddressV2') {
    throw new Error(`Mainnet x402SmartAccountTransfer expected sorobanCredentialsAddressV2, got ${credType}`);
  }
  const creds = xdrField(entry.credentials, 'addressV2');
  const authAddr = modernSdk.Address.fromScAddress(xdrField(creds, 'address')).toString();
  if (authAddr !== vaultId) {
    throw new Error(`Mainnet CAP-71 auth address (${authAddr}) mismatches Vault (${vaultId})`);
  }
  const networkId = modernSdk.hash(Buffer.from(modernSdk.Networks.PUBLIC, 'utf8'));
  const preimage = modernSdk.xdr.HashIdPreimage.envelopeTypeSorobanAuthorizationWithAddress(
    new modernSdk.xdr.HashIdPreimageSorobanAuthorizationWithAddress({
      networkId,
      nonce: xdrField(creds, 'nonce'),
      invocation: xdrField(entry, 'rootInvocation'),
      address: xdrField(creds, 'address'),
      signatureExpirationLedger: xdrField(creds, 'signatureExpirationLedger'),
    }),
  ).toXDR();
  const payloadHash = modernSdk.hash(preimage);
  const { invoiceIdHex, signatureHex } = decodeX402AuthProofScVal(xdrField(creds, 'signature'));
  if (expectedInvoiceIdHex && invoiceIdHex !== expectedInvoiceIdHex) {
    throw new Error(`Mainnet CAP-71 auth invoice_id (${invoiceIdHex}) mismatches Invoice A (${expectedInvoiceIdHex})`);
  }
  const digest = computeX402SigningDigest(payloadHash, invoiceIdHex);
  const agentKp = modernSdk.Keypair.fromPublicKey(agentPub);
  if (!agentKp.verify(digest, Buffer.from(signatureHex, 'hex'))) {
    throw new Error('Mainnet CAP-71 Ed25519 signature failed verification under Public Mainnet passphrase');
  }
}

function assertMainnetStepEnvelopeMatchesLabel(label, txHash, envelopeXdr, ctx) {
  const {
    vaultId,
    ownerPub,
    merchantPub,
    agentPub,
    expectedSource,
    strictFullEvidence,
    mandate,
    invoices,
  } = ctx;
  if (typeof envelopeXdr !== 'string' || !envelopeXdr) {
    throw new Error(`Mainnet tx ${label} missing envelope_xdr on Horizon`);
  }
  const parsed = sdk.TransactionBuilder.fromXDR(envelopeXdr, sdk.Networks.PUBLIC);
  if (parsed instanceof sdk.FeeBumpTransaction) {
    throw new Error(`Mainnet tx ${label} unexpectedly wrapped in FeeBumpTransaction`);
  }
  const computedHash = Buffer.from(parsed.hash()).toString('hex');
  if (computedHash !== txHash) {
    throw new Error(`Mainnet tx ${label} recomputed Public XDR hash (${computedHash}) mismatches recorded hash (${txHash})`);
  }
  if (parsed.source !== expectedSource) {
    throw new Error(`Mainnet tx ${label} XDR source (${parsed.source}) mismatches expected ${expectedSource}`);
  }
  if ((parsed.operations?.length ?? 0) !== 1) {
    throw new Error(`Mainnet tx ${label} expected 1 operation, got ${parsed.operations?.length}`);
  }
  const op = parsed.operations[0];
  if (label === 'createMerchant') {
    if (op.type !== 'createAccount' || op.destination !== merchantPub) {
      throw new Error(`Mainnet tx createMerchant envelope does not create ${merchantPub}`);
    }
    return;
  }
  if (label === 'mergeMerchantAccount') {
    if (op.type !== 'accountMerge' || op.destination !== ownerPub) {
      throw new Error(`Mainnet tx mergeMerchantAccount envelope does not merge into ${ownerPub}`);
    }
    return;
  }
  if (op.type !== 'invokeHostFunction') {
    throw new Error(`Mainnet tx ${label} expected invokeHostFunction, got ${op.type}`);
  }
  const hostFn = xdrField(op, 'func');
  const fnSwitch = xdrSwitch(hostFn);
  if (label === 'uploadWasm') {
    if (fnSwitch !== 'hostFunctionTypeUploadContractWasm') {
      throw new Error(`Mainnet tx uploadWasm expected hostFunctionTypeUploadContractWasm, got ${fnSwitch}`);
    }
    const wasmUploaded = Buffer.from(xdrBytes(xdrField(hostFn, 'wasm')));
    if (wasmUploaded.length !== EXPECTED_WASM_BYTES || sha256Hex(wasmUploaded) !== EXPECTED_WASM_SHA256) {
      throw new Error('Mainnet uploadWasm XDR payload bytes/SHA-256 mismatch pinned AllowanceGuard WASM');
    }
    return;
  }
  if (label === 'createVault') {
    if (fnSwitch !== 'hostFunctionTypeCreateContractV2' && fnSwitch !== 'hostFunctionTypeCreateContract') {
      throw new Error(`Mainnet tx createVault expected createContract host function, got ${fnSwitch}`);
    }
    const createArgs = xdrField(hostFn, 'createContractV2') ?? xdrField(hostFn, 'createContract');
    if (createArgs) {
      const exec = xdrField(createArgs, 'executable');
      if (xdrSwitch(exec) !== 'contractExecutableWasm') {
        throw new Error(`Mainnet createVault must deploy direct contractExecutableWasm, got ${xdrSwitch(exec)}`);
      }
      const createWasmHex = Buffer.from(xdrBytes(xdrField(exec, 'wasmHash'))).toString('hex');
      if (createWasmHex !== EXPECTED_WASM_SHA256) {
        throw new Error(`Mainnet createVault wasmHash (${createWasmHex}) mismatches ${EXPECTED_WASM_SHA256}`);
      }
      if (strictFullEvidence) {
        const cIdPreimage = xdrField(createArgs, 'contractIdPreimage');
        const fullPreimage = sdk.xdr.HashIdPreimage.envelopeTypeContractId(
          new sdk.xdr.HashIdPreimageContractId({
            networkId: sdk.hash(Buffer.from(sdk.Networks.PUBLIC, 'utf8')),
            contractIdPreimage: cIdPreimage,
          }),
        );
        const derivedId = sdk.StrKey.encodeContract(sdk.hash(fullPreimage.toXDR()));
        if (derivedId !== vaultId) {
          throw new Error(`Mainnet createVault derived contract ID (${derivedId}) mismatches vault.contractId (${vaultId})`);
        }
      }
    }
    return;
  }
  if (fnSwitch !== 'hostFunctionTypeInvokeContract') {
    throw new Error(`Mainnet tx ${label} expected hostFunctionTypeInvokeContract, got ${fnSwitch}`);
  }
  const invoke = xdrField(hostFn, 'invokeContract');
  const targetContract = sdk.Address.fromScAddress(xdrField(invoke, 'contractAddress')).toString();
  const rawFn = xdrField(invoke, 'functionName');
  const fnName = Buffer.isBuffer(rawFn) || rawFn instanceof Uint8Array
    ? Buffer.from(rawFn).toString('utf8')
    : String(rawFn);
  const rawScArgs = xdrField(invoke, 'args') ?? [];
  const args = rawScArgs.map((a) => sdk.scValToNative(a));
  const agentRawHex = Buffer.from(sdk.StrKey.decodeEd25519PublicKey(agentPub)).toString('hex');

  const expectedByLabel = {
    allowMerchant: () => targetContract === vaultId && fnName === 'add_merchant_with_cap' && args[0] === merchantPub,
    setAgentSigner: () => {
      if (targetContract !== vaultId || fnName !== 'set_agent_signer') return false;
      const argHex = Buffer.from(args[0] ?? []).toString('hex');
      return !strictFullEvidence || argHex === agentRawHex;
    },
    depositVault: () => targetContract === vaultId && fnName === 'deposit' && args[0] === ownerPub && BigInt(args[1]) === 5_000_000n,
    registerMandate: () => {
      if (targetContract !== vaultId || fnName !== 'register_mandate' || args[0] !== merchantPub) return false;
      if (mandate && rawScArgs.length === 5) {
        const purposeHex = Buffer.from(args[1]).toString('hex');
        const derivedMandateId = computeMandateIdFromScVals(ownerPub, vaultId, rawScArgs);
        if (purposeHex !== mandate.approvedHash) {
          throw new Error(`Mainnet registerMandate purpose_hash (${purposeHex}) mismatches approvedHash (${mandate.approvedHash})`);
        }
        if (Number(args[3]) !== Number(mandate.expiryLedger)) {
          throw new Error(`Mainnet registerMandate expiry_ledger (${args[3]}) mismatches mandate.expiryLedger (${mandate.expiryLedger})`);
        }
        if (derivedMandateId !== mandate.mandateId) {
          throw new Error(`Mainnet registerMandate derived mandateId (${derivedMandateId}) mismatches mandate.mandateId (${mandate.mandateId})`);
        }
      }
      return true;
    },
    registerInvoiceA: () => {
      if (targetContract !== vaultId || fnName !== 'register_invoice' || args[0] !== merchantPub || BigInt(args[1]) !== 1_000_000n) return false;
      if (mandate && invoices?.settledAndRefundedA && rawScArgs.length === 6) {
        const derivedId = computeInvoiceIdFromScVals(vaultId, rawScArgs);
        if (derivedId !== invoices.settledAndRefundedA) {
          throw new Error(`Mainnet registerInvoiceA derived invoiceId (${derivedId}) mismatches settledAndRefundedA (${invoices.settledAndRefundedA})`);
        }
      }
      return true;
    },
    registerInvoiceB: () => {
      if (targetContract !== vaultId || fnName !== 'register_invoice' || args[0] !== merchantPub || BigInt(args[1]) !== 1_000_000n) return false;
      if (mandate && invoices?.cancelledB && rawScArgs.length === 6) {
        const derivedId = computeInvoiceIdFromScVals(vaultId, rawScArgs);
        if (derivedId !== invoices.cancelledB) {
          throw new Error(`Mainnet registerInvoiceB derived invoiceId (${derivedId}) mismatches cancelledB (${invoices.cancelledB})`);
        }
      }
      return true;
    },
    x402SmartAccountTransfer: () => {
      if (targetContract !== MAINNET_NATIVE_SAC || fnName !== 'transfer' || args[0] !== vaultId || args[1] !== merchantPub || BigInt(args[2]) !== 1_000_000n) {
        return false;
      }
      if (strictFullEvidence || (op.auth?.length ?? 0) > 0) {
        verifyCap71MainnetTransferAuth(envelopeXdr, {
          vaultId,
          agentPub,
          expectedInvoiceIdHex: invoices?.settledAndRefundedA ?? null,
        });
      }
      return true;
    },
    ownerCancelInvoice: () => {
      if (targetContract !== vaultId || fnName !== 'cancel_invoice' || args[0] !== ownerPub) return false;
      if (invoices?.cancelledB && rawScArgs.length >= 2) {
        const cancelledHex = Buffer.from(args[1]).toString('hex');
        if (cancelledHex !== invoices.cancelledB) {
          throw new Error(`Mainnet ownerCancelInvoice invoice_id (${cancelledHex}) mismatches cancelledB (${invoices.cancelledB})`);
        }
      }
      return true;
    },
    merchantRefundInvoice: () => {
      if (targetContract !== vaultId || fnName !== 'refund_invoice') return false;
      if (invoices?.settledAndRefundedA && rawScArgs.length >= 1) {
        const refundedHex = Buffer.from(args[0]).toString('hex');
        if (refundedHex !== invoices.settledAndRefundedA) {
          throw new Error(`Mainnet merchantRefundInvoice invoice_id (${refundedHex}) mismatches settledAndRefundedA (${invoices.settledAndRefundedA})`);
        }
      }
      return true;
    },
    ownerWithdrawCapital: () => targetContract === vaultId && fnName === 'withdraw' && args[0] === ownerPub && BigInt(args[1]) === 5_000_000n,
  };
  const checker = expectedByLabel[label];
  if (checker && !checker()) {
    throw new Error(`Mainnet tx ${label} XDR contract/function/args mismatch (${targetContract}.${fnName})`);
  }
}

export async function verifyMainnetEvidenceOnChain(evidence, server, { strictFullEvidence = false } = {}) {
  const checks = [];
  if (evidence?.schema !== 'agentpay-guard/evidence-v66-mainnet@1') {
    throw new Error(`Unexpected Mainnet evidence schema: ${evidence?.schema}`);
  }
  if (evidence?.network !== 'stellar:pubnet' || evidence?.networkPassphrase !== sdk.Networks.PUBLIC) {
    throw new Error('Mainnet evidence network / networkPassphrase does not match Stellar Public Mainnet');
  }
  if (evidence.wasm?.sha256 !== EXPECTED_WASM_SHA256 || Number(evidence.wasm?.bytes) !== EXPECTED_WASM_BYTES) {
    throw new Error(`Mainnet evidence WASM metadata mismatch: ${evidence.wasm?.sha256} (${evidence.wasm?.bytes} bytes)`);
  }
  const vaultId = evidence.vault?.contractId;
  if (!sdk.StrKey.isValidContract(vaultId)) {
    throw new Error(`Invalid Mainnet vault contract ID: ${vaultId}`);
  }
  const ownerPub = evidence.vault?.owner;
  const merchantPub = evidence.vault?.merchant;
  const agentPub = evidence.vault?.zeroBalanceAgent;
  if (!sdk.StrKey.isValidEd25519PublicKey(ownerPub) || !sdk.StrKey.isValidEd25519PublicKey(merchantPub) || !sdk.StrKey.isValidEd25519PublicKey(agentPub)) {
    throw new Error('Mainnet evidence missing valid owner, merchant, or zeroBalanceAgent public keys');
  }

  if (strictFullEvidence && (!evidence.mandate || !evidence.invoices || !evidence.comparison)) {
    throw new Error('Mainnet evidence missing required mandate, invoices, or comparison blocks');
  }
  if (evidence.vault?.finalVaultBalanceStroops !== undefined && String(evidence.vault.finalVaultBalanceStroops) !== '0') {
    throw new Error(`Mainnet evidence vault.finalVaultBalanceStroops must equal "0", got ${evidence.vault.finalVaultBalanceStroops}`);
  }
  if (evidence.vault?.finalVaultBalanceXLM !== undefined && Number(evidence.vault.finalVaultBalanceXLM) !== 0) {
    throw new Error(`Mainnet evidence vault.finalVaultBalanceXLM must equal 0, got ${evidence.vault.finalVaultBalanceXLM}`);
  }
  if (evidence.vault?.agentEd25519PubHex !== undefined) {
    const expectedAgentHex = Buffer.from(sdk.StrKey.decodeEd25519PublicKey(agentPub)).toString('hex');
    if (evidence.vault.agentEd25519PubHex !== expectedAgentHex) {
      throw new Error('Mainnet evidence vault.agentEd25519PubHex contradicts vault.zeroBalanceAgent');
    }
  }
  if (evidence.mandate) {
    if (!/^[0-9a-f]{64}$/.test(evidence.mandate.mandateId ?? '') || !/^[0-9a-f]{64}$/.test(evidence.mandate.approvedHash ?? '')) {
      throw new Error('Mainnet evidence mandateId / approvedHash must be 64-hex digests');
    }
    const recomputedApproved = computePurchaseCommitment(evidence.mandate.descriptor);
    if (recomputedApproved !== evidence.mandate.approvedHash) {
      throw new Error(`Mainnet evidence mandate.approvedHash (${evidence.mandate.approvedHash}) mismatches descriptor commitment (${recomputedApproved})`);
    }
    if (
      evidence.mandate.descriptor?.network !== 'stellar:pubnet' ||
      evidence.mandate.descriptor?.merchant !== merchantPub ||
      evidence.mandate.descriptor?.asset !== MAINNET_NATIVE_SAC ||
      Number(evidence.mandate.descriptor?.expiryLedger) !== Number(evidence.mandate.expiryLedger)
    ) {
      throw new Error('Mainnet evidence mandate.descriptor fields contradict Mainnet merchant, SAC, or expiryLedger');
    }
  }
  if (evidence.invoices) {
    if (
      !/^[0-9a-f]{64}$/.test(evidence.invoices.settledAndRefundedA ?? '') ||
      !/^[0-9a-f]{64}$/.test(evidence.invoices.cancelledB ?? '') ||
      evidence.invoices.settledAndRefundedA === evidence.invoices.cancelledB
    ) {
      throw new Error('Mainnet evidence invoices.settledAndRefundedA and cancelledB must be distinct 64-hex invoice IDs');
    }
  }
  if (evidence.comparison && evidence.mandate) {
    const expectedCases = [
      ['approved', evidence.mandate.approvedHash, 'ACCEPT'],
      ['query', computePurchaseCommitment(buildMainnetDescriptor({ merchant: merchantPub, expiryLedger: evidence.mandate.expiryLedger, query: 'tier=pro' })), 'MandateMismatch (#16)'],
      ['sku', computePurchaseCommitment(buildMainnetDescriptor({ merchant: merchantPub, expiryLedger: evidence.mandate.expiryLedger, sku: 'premium-market-signal-pro' })), 'MandateMismatch (#16)'],
    ];
    const cases = evidence.comparison.cases ?? [];
    if (cases.length !== 3) throw new Error(`Mainnet comparison must record 3 cases, got ${cases.length}`);
    for (let i = 0; i < 3; i++) {
      const [expName, expHash, expVerdict] = expectedCases[i];
      if (cases[i]?.name !== expName || cases[i]?.hash !== expHash || cases[i]?.verdict !== expVerdict) {
        throw new Error(`Mainnet comparison case[${i}] (${cases[i]?.name}) hash or verdict mismatch`);
      }
    }
  }

  const instanceKey = new sdk.Contract(vaultId).getFootprint();
  const codeKey = sdk.xdr.LedgerKey.contractCode(
    new sdk.xdr.LedgerKeyContractCode({ hash: Buffer.from(EXPECTED_WASM_SHA256, 'hex') }),
  );
  const queryKeys = [instanceKey, codeKey];
  const verifyPersistentRecords = Boolean(strictFullEvidence || (evidence.mandate?.mandateId && evidence.invoices?.settledAndRefundedA && evidence.invoices?.cancelledB));
  let mandateKeyXdr = null;
  let invAKeyXdr = null;
  let invBKeyXdr = null;
  let refAKeyXdr = null;
  let sacBalKeyXdr = null;
  if (verifyPersistentRecords) {
    const mKey = buildTupleDataKey(vaultId, 'Mandate', evidence.mandate.mandateId);
    const aKey = buildTupleDataKey(vaultId, 'Invoice', evidence.invoices.settledAndRefundedA);
    const bKey = buildTupleDataKey(vaultId, 'Invoice', evidence.invoices.cancelledB);
    const rKey = buildTupleDataKey(vaultId, 'Refunded', evidence.invoices.settledAndRefundedA);
    const sKey = buildSacBalanceKey(MAINNET_NATIVE_SAC, vaultId);
    mandateKeyXdr = mKey.toXDR('base64');
    invAKeyXdr = aKey.toXDR('base64');
    invBKeyXdr = bKey.toXDR('base64');
    refAKeyXdr = rKey.toXDR('base64');
    sacBalKeyXdr = sKey.toXDR('base64');
    queryKeys.push(mKey, aKey, bKey, rKey, sKey);
  }

  const vaultEntries = await server.getLedgerEntries(...queryKeys);
  const entriesList = vaultEntries.entries ?? [];
  if (entriesList.length < 2) {
    throw new Error(`Mainnet vault ${vaultId} or ContractCode WASM ${EXPECTED_WASM_SHA256} missing on ledger (got ${entriesList.length} entries)`);
  }
  const codeEntry = entriesList.find((e) => xdrSwitch(e.val) === 'contractCode');
  if (!codeEntry) {
    throw new Error(`Mainnet ContractCode ledger entry missing for WASM ${EXPECTED_WASM_SHA256}`);
  }
  const codeStruct = xdrField(codeEntry.val, 'contractCode');
  const codeBytes = Buffer.from(xdrBytes(xdrField(codeStruct, 'code')));
  if (strictFullEvidence || codeBytes.length === EXPECTED_WASM_BYTES) {
    if (codeBytes.length !== EXPECTED_WASM_BYTES || sha256Hex(codeBytes) !== EXPECTED_WASM_SHA256) {
      throw new Error(`Downloaded Mainnet ContractCode (${codeBytes.length}B) failed SHA-256 verification against ${EXPECTED_WASM_SHA256}`);
    }
  }
  const instanceEntry = entriesList.find((e) => decodeInstanceWasmHashHex(e.val, vaultId) !== null);
  const instanceWasmHash = instanceEntry ? decodeInstanceWasmHashHex(instanceEntry.val, vaultId) : null;
  if (instanceWasmHash !== EXPECTED_WASM_SHA256) {
    throw new Error(`Mainnet vault executable WASM hash (${instanceWasmHash ?? 'missing'}) mismatches expected ${EXPECTED_WASM_SHA256}`);
  }

  let balanceVerifiedViaLedger = false;
  if (verifyPersistentRecords) {
    const byKey = new Map(
      entriesList.map((e) => [typeof e.key?.toXDR === 'function' ? e.key.toXDR('base64') : e.key, e]),
    );
    for (const [label, entry] of [
      ['ContractInstance', instanceEntry],
      ['ContractCode', codeEntry],
      ['Mandate', byKey.get(mandateKeyXdr)],
      ['InvoiceA', byKey.get(invAKeyXdr)],
      ['InvoiceB', byKey.get(invBKeyXdr)],
      ['RefundedA', byKey.get(refAKeyXdr)],
    ]) {
      if (!entry) throw new Error(`Missing live Mainnet persistent ledger entry for ${label}`);
      if (!Number.isInteger(entry.liveUntilLedgerSeq) || entry.liveUntilLedgerSeq < MIN_MAINNET_TTL_LEDGER) {
        throw new Error(`Mainnet ${label} TTL (${entry.liveUntilLedgerSeq}) is below minimum judging floor ${MIN_MAINNET_TTL_LEDGER}`);
      }
    }
    const mandateNative = sdk.scValToNative(xdrField(xdrField(byKey.get(mandateKeyXdr).val, 'contractData'), 'val'));
    if (
      mandateNative?.merchant !== merchantPub ||
      Buffer.from(mandateNative?.purpose_hash ?? []).toString('hex') !== evidence.mandate.approvedHash ||
      Number(mandateNative?.expiry_ledger) !== Number(evidence.mandate.expiryLedger) ||
      mandateNative?.revoked !== false ||
      BigInt(mandateNative?.max_amount ?? 0) !== 10_000_000n ||
      BigInt(mandateNative?.spent ?? 0) !== 1_000_000n
    ) {
      throw new Error('Live Mainnet Mandate persistent record contradicts recorded Mainnet evidence');
    }
    const invANative = sdk.scValToNative(xdrField(xdrField(byKey.get(invAKeyXdr).val, 'contractData'), 'val'));
    if (
      invANative?.used !== true ||
      invANative?.cancelled !== false ||
      BigInt(invANative?.amount ?? 0) !== 1_000_000n ||
      Buffer.from(invANative?.mandate_id ?? []).toString('hex') !== evidence.mandate.mandateId
    ) {
      throw new Error('Live Mainnet Invoice A persistent record contradicts used=true / cancelled=false / 0.1 XLM');
    }
    const refANative = sdk.scValToNative(xdrField(xdrField(byKey.get(refAKeyXdr).val, 'contractData'), 'val'));
    if (refANative !== true) {
      throw new Error('Live Mainnet Refunded(Invoice A) persistent record is not true');
    }
    const invBNative = sdk.scValToNative(xdrField(xdrField(byKey.get(invBKeyXdr).val, 'contractData'), 'val'));
    if (
      invBNative?.cancelled !== true ||
      invBNative?.used !== false ||
      BigInt(invBNative?.amount ?? 0) !== 1_000_000n ||
      Buffer.from(invBNative?.mandate_id ?? []).toString('hex') !== evidence.mandate.mandateId
    ) {
      throw new Error('Live Mainnet Invoice B persistent record contradicts cancelled=true / used=false / 0.1 XLM');
    }
    const sacBalEntry = byKey.get(sacBalKeyXdr);
    const liveSacBal = sacBalEntry
      ? BigInt(sdk.scValToNative(xdrField(xdrField(sacBalEntry.val, 'contractData'), 'val'))?.amount ?? 0)
      : 0n;
    if (liveSacBal !== 0n) {
      throw new Error(`Mainnet vault ${vaultId} SAC Balance entry holds ${liveSacBal} stroops (expected 0)`);
    }
    balanceVerifiedViaLedger = true;
  }

  checks.push({
    check: 'vault_instance_and_wasm_verified',
    ok: true,
    contractId: vaultId,
    wasmSha256: instanceWasmHash,
    persistentEntriesAndTtlVerified: verifyPersistentRecords,
  });

  if (balanceVerifiedViaLedger) {
    checks.push({ check: 'vault_zero_final_balance_verified', ok: true, balanceStroops: '0', source: 'sac_ledger_entry' });
  } else if (typeof server.simulateTransaction === 'function') {
    const dummy = new sdk.Account('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', '0');
    const balTx = new sdk.TransactionBuilder(dummy, {
      fee: '1000',
      networkPassphrase: sdk.Networks.PUBLIC,
    })
      .addOperation(new sdk.Contract(MAINNET_NATIVE_SAC).call('balance', sdk.nativeToScVal(vaultId, { type: 'address' })))
      .setTimeout(30)
      .build();
    const balSim = await server.simulateTransaction(balTx);
    if (sdk.rpc.Api.isSimulationError(balSim) || !balSim.result?.retval) {
      throw new Error(`Unable to verify live Mainnet vault balance via Soroban RPC: ${balSim?.error || 'missing retval'}`);
    }
    const liveVaultBal = BigInt(sdk.scValToNative(balSim.result.retval));
    if (liveVaultBal !== 0n) {
      throw new Error(`Mainnet vault ${vaultId} still holds unrecovered capital (${liveVaultBal} stroops; expected 0)`);
    }
    checks.push({ check: 'vault_zero_final_balance_verified', ok: true, balanceStroops: '0', source: 'rpc_simulation' });
  }

  // Verify zero-balance agent invariant AND temporary merchant accountMerge (404) live on Mainnet Horizon
  const [agentAcc, merchantAcc] = await Promise.all([
    fetchHorizonAccount(agentPub),
    fetchHorizonAccount(merchantPub),
  ]);
  if (agentAcc.active || agentAcc.horizonStatus !== 404) {
    throw new Error(`Zero-balance agent invariant failed: ${agentPub} active on Mainnet Horizon (status=${agentAcc.horizonStatus}, balance=${agentAcc.xlmBalance} XLM)`);
  }
  checks.push({ check: 'zero_balance_agent_unfunded', ok: true, agent: agentPub, horizonStatus: agentAcc.horizonStatus });
  if (merchantAcc.active || merchantAcc.horizonStatus !== 404) {
    throw new Error(`Temporary merchant ${merchantPub} was not merged back to owner (Horizon status=${merchantAcc.horizonStatus})`);
  }
  checks.push({ check: 'temporary_merchant_merged', ok: true, merchant: merchantPub, horizonStatus: merchantAcc.horizonStatus });

  if (evidence.transactions && evidence.txs && JSON.stringify(evidence.transactions) !== JSON.stringify(evidence.txs)) {
    throw new Error('Mainnet evidence `transactions` and `txs` maps disagree');
  }
  const txMap = evidence.transactions ?? evidence.txs ?? {};
  const txEntries = Object.entries(txMap);
  if (txEntries.length === 0) throw new Error('Mainnet evidence contains 0 transactions');

  for (const requiredLabel of REQUIRED_MAINNET_TX_LABELS) {
    if (!txMap[requiredLabel]) {
      throw new Error(`Mainnet evidence missing required transaction step "${requiredLabel}"`);
    }
  }
  const allHashes = Object.values(txMap);
  if (new Set(allHashes).size !== allHashes.length) {
    throw new Error('Mainnet evidence transaction steps contain duplicate transaction hashes');
  }

  const orderedLabels = [
    ...(txMap.uploadWasm ? ['uploadWasm'] : []),
    ...REQUIRED_MAINNET_TX_LABELS,
    ...Object.keys(txMap).filter((k) => k !== 'uploadWasm' && !REQUIRED_MAINNET_TX_LABELS.includes(k)),
  ];
  const merchantSignedLabels = new Set(['registerInvoiceA', 'registerInvoiceB', 'merchantRefundInvoice', 'mergeMerchantAccount']);
  let prevRequiredLedger = 0;
  for (const label of orderedLabels) {
    const txHash = txMap[label];
    if (!/^[0-9a-f]{64}$/.test(txHash)) throw new Error(`Invalid tx hash for ${label}`);
    const res = await fetch(`${MAINNET_HORIZON_URL}/transactions/${txHash}`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Mainnet Horizon HTTP ${res.status} for tx ${label} (${txHash})`);
    const tx = await res.json();
    if (tx.successful !== true) throw new Error(`Mainnet tx ${label} was not successful`);
    const ledgerSeq = tx.ledger ?? tx.ledger_attr ?? null;
    if (!Number.isInteger(ledgerSeq) || ledgerSeq <= 0) {
      throw new Error(`Mainnet Horizon tx ${label} missing valid ledger number`);
    }
    if ((label === 'uploadWasm' || REQUIRED_MAINNET_TX_LABELS.includes(label)) && ledgerSeq < prevRequiredLedger) {
      throw new Error(`Mainnet tx ${label} ledger ${ledgerSeq} precedes earlier lifecycle step ledger ${prevRequiredLedger}`);
    }
    if (label === 'uploadWasm' || REQUIRED_MAINNET_TX_LABELS.includes(label)) {
      prevRequiredLedger = ledgerSeq;
    }
    const expectedSource = merchantSignedLabels.has(label) ? merchantPub : ownerPub;
    if (!tx.source_account || tx.source_account !== expectedSource) {
      throw new Error(`Mainnet tx ${label} source_account (${tx.source_account ?? 'missing'}) mismatches expected ${expectedSource}`);
    }
    assertMainnetStepEnvelopeMatchesLabel(label, txHash, tx.envelope_xdr, {
      vaultId,
      ownerPub,
      merchantPub,
      agentPub,
      expectedSource,
      strictFullEvidence,
      mandate: evidence.mandate ?? null,
      invoices: evidence.invoices ?? null,
    });
    checks.push({ check: `tx_${label}`, ok: true, hash: txHash, ledger: ledgerSeq });
  }
  return checks;
}

export async function checkMainnetReadiness({
  repoRoot,
  offline = false,
  skipBurnerProbe = false,
} = {}) {
  const resolvedRoot = repoRoot ? path.resolve(repoRoot) : resolveRepoRoot();
  const wasmPath = path.resolve(resolvedRoot, 'contracts/allowance-guard.wasm');
  const wasm = verifyLocalWasm(wasmPath);
  const evidencePath = path.resolve(resolvedRoot, 'docs/evidence-v66-mainnet.json');
  const hasEvidence = fs.existsSync(evidencePath);

  if (offline) {
    return {
      ok: wasm.ok,
      mode: 'offline',
      wasm,
      nativeXlmSac: MAINNET_NATIVE_SAC,
      circleUsdcSac: MAINNET_CIRCLE_USDC_SAC,
      mainnetEvidenceRecorded: hasEvidence,
      mainnetDeploymentStatus: hasEvidence ? 'recorded_offline_unverified' : 'awaiting_mainnet_run',
    };
  }

  let burner = null;
  if (!skipBurnerProbe) {
    const cwdEnv = path.resolve(process.cwd(), '.env.mainnet');
    const rootEnv = path.resolve(resolvedRoot, '.env.mainnet');
    const envPath = fs.existsSync(cwdEnv) ? cwdEnv : rootEnv;
    burner = readBurnerPublic(envPath);
  }

  const [rpc, baseReserve] = await Promise.all([
    probeMainnetRpc(),
    burner?.owner ? fetchMainnetBaseReserveStroops() : Promise.resolve(5_000_000n),
  ]);

  let burnerStatus = null;
  if (burner?.owner) {
    const wasmRawBytes = fs.readFileSync(wasmPath);
    const [acc, uploadInfo] = await Promise.all([
      fetchHorizonAccount(burner.owner),
      inspectMainnetWasmUploadRequirement(rpc.server, wasmRawBytes),
    ]);
    const requiredSpendableStroops = uploadInfo.wasmPresentOnMainnet
      ? 40_000_000n
      : uploadInfo.estimatedUploadFeeStroops + 45_000_000n;
    const recommendedFundingXlm = uploadInfo.wasmPresentOnMainnet ? '5' : '42';
    const spendableStroops = computeAccountSpendableStroops(acc, baseReserve);
    burnerStatus = {
      burnerOwnerAddress: burner.owner,
      zeroBalanceAgentAddress: burner.agent,
      activeOnMainnet: acc.active,
      xlmBalance: acc.xlmBalance,
      spendableXlm: formatStroopsToXlm(spendableStroops),
      wasmAlreadyPresentOnMainnet: uploadInfo.wasmPresentOnMainnet,
      estimatedOneTimeWasmUploadRentXlm: uploadInfo.estimatedUploadFeeXLM,
      requiredSpendableXlm: formatStroopsToXlm(requiredSpendableStroops),
      recommendedFundingXlm,
      sep0007PayUri: `web+stellar:pay?destination=${burner.owner}&amount=${recommendedFundingXlm}`,
      readyForProof: acc.active && spendableStroops >= requiredSpendableStroops,
      fundingNote: uploadInfo.wasmPresentOnMainnet
        ? 'AllowanceGuard WASM ContractCode is ALREADY live on Mainnet (0 XLM upload rent). Send ~5 XLM on Stellar (XLM) network to burnerOwnerAddress (G...) with NO MEMO (~4.7 XLM recoverable after proof).'
        : `AllowanceGuard 28,638-byte WASM ContractCode is not yet uploaded on Mainnet: first-time upload requires ~${uploadInfo.estimatedUploadFeeXLM} XLM in Soroban persistent ledger rent. Send ~${recommendedFundingXlm} XLM to burnerOwnerAddress (G...) with NO MEMO (~6+ XLM remaining buffer is recoverable via \`npm run mainnet:sweep\`).`,
    };
  }

  let verifiedMainnetProof = null;
  let mainnetDeploymentStatus = !burnerStatus
    ? 'awaiting_burner_funding'
    : burnerStatus.readyForProof
      ? 'ready_to_execute_mainnet_proof'
      : 'awaiting_burner_funding';

  const networkReady = wasm.ok && rpc.ok && rpc.protocolVersion === 30;
  if (hasEvidence) {
    if (!networkReady) {
      throw new Error(`Refusing post-deployment Mainnet verification: Protocol 30 / WASM check failed (protocol=${rpc.protocolVersion})`);
    }
    const evidence = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
    const checks = await verifyMainnetEvidenceOnChain(evidence, rpc.server, { strictFullEvidence: true });
    mainnetDeploymentStatus = 'verified_on_mainnet';
    verifiedMainnetProof = {
      vaultContractId: evidence.vault?.contractId,
      verifiedChecksCount: checks.length,
      checks,
    };
  }

  return {
    ok: networkReady,
    mode: 'live_mainnet_probe',
    wasm,
    mainnetRpc: {
      url: rpc.rpcUrl,
      protocolVersion: rpc.protocolVersion,
      latestLedger: rpc.latestLedger,
      nativeXlmSac: rpc.nativeXlmSac,
      circleUsdcSac: rpc.circleUsdcSac,
      sacEntriesVerified: rpc.sacEntriesVerified,
    },
    mainnetDeploymentStatus,
    burnerInitialized: Boolean(burnerStatus),
    burnerStatus,
    verifiedMainnetProof,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const offline = process.argv.includes('--offline');
  const skipBurnerProbe = process.argv.includes('--verify-only') || process.argv.includes('--no-burner');
  checkMainnetReadiness({ offline, skipBurnerProbe })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      if (!report.ok) process.exitCode = 1;
    })
    .catch((err) => {
      console.error(`Mainnet readiness check failed: ${err.message || err}`);
      process.exitCode = 1;
    });
}
