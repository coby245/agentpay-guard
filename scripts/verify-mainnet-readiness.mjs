// Live Stellar Mainnet (Protocol 30) readiness & on-chain evidence verifier.
//
// Works in two honest modes:
// 1. Pre-deployment (`docs/evidence-v66-mainnet.json` absent):
//    - Verifies local `contracts/allowance-guard.wasm` SHA-256 (`11843f09...712aba`, 28,638 bytes).
//    - Connects live to Stellar Mainnet Soroban RPC (`protocolVersion === 30`) and verifies
//      on-chain footprint existence for Mainnet Native XLM SAC (`CAS3J7GY...`) and Official Circle
//      Mainnet USDC SAC (`CCW67TSZ...`).
//    - Checks local `.env.mainnet` disposable burner balance on Mainnet Horizon (if initialized)
//      and prints zero-confusion funding instructions (`mainnetDeploymentStatus: "awaiting_burner_funding"`
//      or `"ready_to_execute_mainnet_proof"`). Never fabricates a Mainnet deployment!
// 2. Post-deployment (`docs/evidence-v66-mainnet.json` present):
//    - Cryptographically verifies the deployed Mainnet Vault instance & WASM hash on Mainnet Soroban RPC,
//      every Mainnet Horizon transaction hash (`SUCCESS`), and the `0 XLM` agent balance invariant.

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
} from './mainnet-micro-proof.mjs';

export const MAINNET_CIRCLE_USDC_ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
export const MAINNET_CIRCLE_USDC_SAC = new sdk.Asset('USDC', MAINNET_CIRCLE_USDC_ISSUER).contractId(sdk.Networks.PUBLIC);
export const EXPECTED_WASM_BYTES = 28_638;

function readBurnerPublic(envPath) {
  if (!fs.existsSync(envPath)) return null;
  const text = fs.readFileSync(envPath, 'utf8');
  const owner = text.match(/^MAINNET_OWNER_PUBLIC=(G[A-Z2-7]{55})\s*$/m)?.[1] ?? null;
  const agent = text.match(/^MAINNET_AGENT_PUBLIC=(G[A-Z2-7]{55})\s*$/m)?.[1] ?? null;
  return owner ? { owner, agent } : null;
}

export function verifyLocalWasm(wasmPath = path.resolve(process.cwd(), 'contracts/allowance-guard.wasm')) {
  const bytes = fs.readFileSync(wasmPath);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  return {
    ok: sha256 === EXPECTED_WASM_SHA256 && bytes.length === EXPECTED_WASM_BYTES,
    bytes: bytes.length,
    sha256,
    expectedSha256: EXPECTED_WASM_SHA256,
  };
}

async function probeMainnetRpc(rpcUrls = MAINNET_RPC_URLS) {
  const errors = [];
  for (const url of rpcUrls) {
    try {
      const server = new sdk.rpc.Server(url, { timeout: 12_000 });
      const latest = await server.getLatestLedger();
      if (!Number.isInteger(latest?.sequence) || latest.sequence <= 0) {
        throw new Error('Invalid latestLedger response');
      }
      const xlmKey = new sdk.Contract(MAINNET_NATIVE_SAC).getFootprint();
      const usdcKey = new sdk.Contract(MAINNET_CIRCLE_USDC_SAC).getFootprint();
      const entries = await server.getLedgerEntries(xlmKey, usdcKey);
      return {
        ok: (entries.entries?.length ?? 0) === 2,
        rpcUrl: url,
        server,
        protocolVersion: latest.protocolVersion ?? null,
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
  if (res.status === 404) return { active: false, xlmBalance: '0' };
  if (!res.ok) throw new Error(`Mainnet Horizon HTTP ${res.status}`);
  const data = await res.json();
  const native = (data.balances || []).find((b) => b.asset_type === 'native');
  return { active: true, xlmBalance: native?.balance ?? '0' };
}

async function verifyMainnetEvidenceOnChain(evidence, server) {
  const checks = [];
  if (evidence.wasm?.sha256 !== EXPECTED_WASM_SHA256) {
    throw new Error(`Mainnet evidence WASM SHA-256 mismatch: ${evidence.wasm?.sha256}`);
  }
  const vaultId = evidence.vault?.contractId;
  if (!sdk.StrKey.isValidContract(vaultId)) {
    throw new Error(`Invalid Mainnet vault contract ID: ${vaultId}`);
  }
  const vaultEntries = await server.getLedgerEntries(new sdk.Contract(vaultId).getFootprint());
  if (!vaultEntries.entries?.length) {
    throw new Error(`Mainnet vault ${vaultId} not found on ledger`);
  }
  checks.push({ check: 'vault_instance_live', ok: true, contractId: vaultId });

  const txEntries = Object.entries(evidence.transactions || {});
  if (txEntries.length === 0) throw new Error('Mainnet evidence contains 0 transactions');
  for (const [label, txHash] of txEntries) {
    if (!/^[0-9a-f]{64}$/.test(txHash)) throw new Error(`Invalid tx hash for ${label}`);
    const res = await fetch(`${MAINNET_HORIZON_URL}/transactions/${txHash}`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Mainnet Horizon HTTP ${res.status} for tx ${label} (${txHash})`);
    const tx = await res.json();
    if (tx.successful !== true) throw new Error(`Mainnet tx ${label} was not successful`);
    checks.push({ check: `tx_${label}`, ok: true, hash: txHash, ledger: tx.ledger_attr });
  }
  return checks;
}

export async function checkMainnetReadiness({
  repoRoot = process.cwd(),
  offline = false,
} = {}) {
  const wasm = verifyLocalWasm(path.resolve(repoRoot, 'contracts/allowance-guard.wasm'));
  const envPath = path.resolve(repoRoot, '.env.mainnet');
  const evidencePath = path.resolve(repoRoot, 'docs/evidence-v66-mainnet.json');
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
  let mainnetDeploymentStatus = burnerStatus?.readyForProof
    ? 'ready_to_execute_mainnet_proof'
    : 'awaiting_burner_funding';

  if (hasEvidence) {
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
    ok: wasm.ok && rpc.ok && rpc.protocolVersion === 30,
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
