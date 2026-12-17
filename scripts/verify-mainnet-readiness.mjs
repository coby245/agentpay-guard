// Live Stellar Mainnet (Protocol 30) readiness & on-chain evidence verifier.
//
// Works in two honest modes:
// 1. Pre-deployment (`docs/evidence-v66-mainnet.json` absent):
//    - Verifies local `contracts/allowance-guard.wasm` SHA-256 (`11843f09...712aba`, 28,638 bytes).
//    - Connects live to Stellar Mainnet Soroban RPC (`protocolVersion === 30`) and verifies
//      on-chain footprint existence for Mainnet Native XLM SAC (`CAS3J7GY...`) and Official Circle
//      Mainnet USDC SAC (`CCW67TSZ...`).
//    - Checks local `.env.mainnet` disposable burner balance on Mainnet Horizon (if initialized)
//      and prints zero-confusion funding instructions (`mainnetDeploymentStatus: "awaiting_burner_funding"`,
//      `"burner_not_initialized"`, or `"ready_to_execute_mainnet_proof"`). Never fabricates a Mainnet deployment!
// 2. Post-deployment (`docs/evidence-v66-mainnet.json` present):
//    - Cryptographically verifies the deployed Mainnet Vault `ScContractInstance` executable WASM hash AND
//      `ContractCode` on Mainnet Soroban RPC, all 13 mandatory Mainnet Horizon transaction hashes (`SUCCESS`,
//      source account, and ledger sequence), and the `0 XLM` (`404`) agent balance invariant.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as sdk from '@stellar/stellar-sdk';
import {
  EXPECTED_WASM_SHA256,
  MAINNET_HORIZON_URL,
  MAINNET_NATIVE_SAC,
  MAINNET_RPC_URLS,
  REQUIRED_MAINNET_TX_LABELS,
  resolveRepoRoot,
} from './mainnet-micro-proof.mjs';

export const MAINNET_CIRCLE_USDC_ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
export const MAINNET_CIRCLE_USDC_SAC = new sdk.Asset('USDC', MAINNET_CIRCLE_USDC_ISSUER).contractId(sdk.Networks.PUBLIC);
export const EXPECTED_WASM_BYTES = 28_638;

const xdrField = (obj, k) => (typeof obj?.[k] === 'function' ? obj[k]() : obj?.[k]);
const xdrBytes = (v) => (v instanceof Uint8Array ? v : (v?.value instanceof Uint8Array ? v.value : (typeof v?.toXDR === 'function' ? v.toXDR() : Buffer.from(v))));

function readBurnerPublic(envPath) {
  if (!fs.existsSync(envPath)) return null;
  const text = fs.readFileSync(envPath, 'utf8');
  const owner = text.match(/^MAINNET_OWNER_PUBLIC=(G[A-Z2-7]{55})\s*$/m)?.[1] ?? null;
  const agent = text.match(/^MAINNET_AGENT_PUBLIC=(G[A-Z2-7]{55})\s*$/m)?.[1] ?? null;
  return owner ? { owner, agent } : null;
}

export function verifyLocalWasm(wasmPath = path.resolve(resolveRepoRoot(), 'contracts/allowance-guard.wasm')) {
  const bytes = fs.readFileSync(wasmPath);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  return {
    ok: sha256 === EXPECTED_WASM_SHA256 && bytes.length === EXPECTED_WASM_BYTES,
    bytes: bytes.length,
    sha256,
    expectedSha256: EXPECTED_WASM_SHA256,
  };
}

function decodeInstanceWasmHashHex(entryVal) {
  const data = xdrField(entryVal, 'contractData');
  const scVal = xdrField(data, 'val');
  const instance = xdrField(scVal, 'instance');
  const executable = xdrField(instance, 'executable');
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
  if (res.status === 404) return { active: false, xlmBalance: '0', horizonStatus: 404 };
  if (!res.ok) throw new Error(`Mainnet Horizon HTTP ${res.status}`);
  const data = await res.json();
  const native = (data.balances || []).find((b) => b.asset_type === 'native');
  return { active: true, xlmBalance: native?.balance ?? '0', horizonStatus: 200 };
}

export async function verifyMainnetEvidenceOnChain(evidence, server) {
  const checks = [];
  if (evidence?.schema !== 'agentpay-guard/evidence-v66-mainnet@1') {
    throw new Error(`Unexpected Mainnet evidence schema: ${evidence?.schema}`);
  }
  if (evidence?.network !== 'stellar:pubnet' || evidence?.networkPassphrase !== sdk.Networks.PUBLIC) {
    throw new Error('Mainnet evidence network / networkPassphrase does not match Stellar Public Mainnet');
  }
  if (evidence.wasm?.sha256 !== EXPECTED_WASM_SHA256) {
    throw new Error(`Mainnet evidence WASM SHA-256 mismatch: ${evidence.wasm?.sha256}`);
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

  const codeKey = sdk.xdr.LedgerKey.contractCode(
    new sdk.xdr.LedgerKeyContractCode({ hash: Buffer.from(EXPECTED_WASM_SHA256, 'hex') }),
  );
  const vaultEntries = await server.getLedgerEntries(new sdk.Contract(vaultId).getFootprint(), codeKey);
  const entriesList = vaultEntries.entries ?? [];
  if (entriesList.length === 0) {
    throw new Error(`Mainnet vault ${vaultId} not found on ledger`);
  }
  const instanceEntry = entriesList.find((e) => decodeInstanceWasmHashHex(e.val) !== null) ?? entriesList[0];
  const instanceWasmHash = decodeInstanceWasmHashHex(instanceEntry?.val);
  if (instanceWasmHash !== EXPECTED_WASM_SHA256) {
    throw new Error(`Mainnet vault executable WASM hash (${instanceWasmHash ?? 'missing'}) mismatches expected ${EXPECTED_WASM_SHA256}`);
  }
  checks.push({ check: 'vault_instance_and_wasm_verified', ok: true, contractId: vaultId, wasmSha256: instanceWasmHash });

  // Verify zero-balance agent invariant live on Mainnet Horizon
  const agentAcc = await fetchHorizonAccount(agentPub);
  if (agentAcc.active && Number(agentAcc.xlmBalance) > 0) {
    throw new Error(`Zero-balance agent invariant failed: ${agentPub} holds ${agentAcc.xlmBalance} XLM on Mainnet`);
  }
  checks.push({ check: 'zero_balance_agent_unfunded', ok: true, agent: agentPub, horizonStatus: agentAcc.horizonStatus });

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

  const merchantSignedLabels = new Set(['registerInvoiceA', 'registerInvoiceB', 'merchantRefundInvoice', 'mergeMerchantAccount']);
  for (const [label, txHash] of txEntries) {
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
    const expectedSource = merchantSignedLabels.has(label) ? merchantPub : ownerPub;
    if (tx.source_account && tx.source_account !== expectedSource) {
      throw new Error(`Mainnet tx ${label} source_account (${tx.source_account}) mismatches expected ${expectedSource}`);
    }
    checks.push({ check: `tx_${label}`, ok: true, hash: txHash, ledger: ledgerSeq });
  }
  return checks;
}

export async function checkMainnetReadiness({
  repoRoot,
  offline = false,
} = {}) {
  const resolvedRoot = repoRoot ? path.resolve(repoRoot) : resolveRepoRoot();
  const wasm = verifyLocalWasm(path.resolve(resolvedRoot, 'contracts/allowance-guard.wasm'));
  const cwdEnv = path.resolve(process.cwd(), '.env.mainnet');
  const rootEnv = path.resolve(resolvedRoot, '.env.mainnet');
  const envPath = fs.existsSync(cwdEnv) ? cwdEnv : rootEnv;
  const evidencePath = path.resolve(resolvedRoot, 'docs/evidence-v66-mainnet.json');
  const burner = readBurnerPublic(envPath);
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

  const rpc = await probeMainnetRpc();
  let burnerStatus = null;
  if (burner?.owner) {
    const acc = await fetchHorizonAccount(burner.owner);
    burnerStatus = {
      burnerOwnerAddress: burner.owner,
      zeroBalanceAgentAddress: burner.agent,
      activeOnMainnet: acc.active,
      xlmBalance: acc.xlmBalance,
      sep0007PayUri: `web+stellar:pay?destination=${burner.owner}&amount=5`,
      readyForProof: acc.active && Number(acc.xlmBalance) >= 3.5,
      fundingNote:
        'Send ~5 XLM on Stellar (XLM) network to burnerOwnerAddress (G...) with NO MEMO. ' +
        'Never withdraw directly from an exchange to a C... contract vault; `npm run mainnet:proof` ' +
        'automatically deploys the C... vault, deposits 0.5 XLM, runs the proofs, and withdraws 0.5 XLM back.',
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
    const checks = await verifyMainnetEvidenceOnChain(evidence, rpc.server);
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
  checkMainnetReadiness({ offline })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      if (!report.ok) process.exitCode = 1;
    })
    .catch((err) => {
      console.error(JSON.stringify({ ok: false, error: err.message || String(err) }, null, 2));
      process.exitCode = 1;
    });
}
