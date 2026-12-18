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
  computeAccountSpendableStroops,
  formatStroopsToXlm,
  inspectMainnetWasmUploadRequirement,
  lockPrivateFilePermissions,
  parseXlmToStroops,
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
  if (!executable) return null;
  const execType = typeof executable?.switch === 'function' ? executable.switch().name : executable?.type;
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

function assertMainnetStepEnvelopeMatchesLabel(label, envelopeXdr, { vaultId, ownerPub, merchantPub }) {
  if (typeof envelopeXdr !== 'string' || !envelopeXdr) {
    throw new Error(`Mainnet tx ${label} missing envelope_xdr on Horizon`);
  }
  const parsed = sdk.TransactionBuilder.fromXDR(envelopeXdr, sdk.Networks.PUBLIC);
  const inner = parsed instanceof sdk.FeeBumpTransaction ? parsed.innerTransaction : parsed;
  if ((inner.operations?.length ?? 0) !== 1) {
    throw new Error(`Mainnet tx ${label} expected 1 operation, got ${inner.operations?.length}`);
  }
  const op = inner.operations[0];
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
  const fnSwitch = typeof hostFn?.switch === 'function' ? hostFn.switch().name : hostFn?.type;
  if (label === 'uploadWasm') {
    if (fnSwitch !== 'hostFunctionTypeUploadContractWasm') {
      throw new Error(`Mainnet tx uploadWasm expected hostFunctionTypeUploadContractWasm, got ${fnSwitch}`);
    }
    return;
  }
  if (label === 'createVault') {
    if (fnSwitch !== 'hostFunctionTypeCreateContractV2' && fnSwitch !== 'hostFunctionTypeCreateContract') {
      throw new Error(`Mainnet tx createVault expected createContract host function, got ${fnSwitch}`);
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
  const args = (xdrField(invoke, 'args') ?? []).map((a) => sdk.scValToNative(a));

  const expectedByLabel = {
    allowMerchant: () => targetContract === vaultId && fnName === 'add_merchant_with_cap' && args[0] === merchantPub,
    setAgentSigner: () => targetContract === vaultId && fnName === 'set_agent_signer',
    depositVault: () => targetContract === vaultId && fnName === 'deposit' && args[0] === ownerPub && BigInt(args[1]) === 5_000_000n,
    registerMandate: () => targetContract === vaultId && fnName === 'register_mandate' && args[0] === merchantPub,
    registerInvoiceA: () => targetContract === vaultId && fnName === 'register_invoice' && args[0] === merchantPub && BigInt(args[1]) === 1_000_000n,
    registerInvoiceB: () => targetContract === vaultId && fnName === 'register_invoice' && args[0] === merchantPub && BigInt(args[1]) === 1_000_000n,
    x402SmartAccountTransfer: () => targetContract === MAINNET_NATIVE_SAC && fnName === 'transfer' && args[0] === vaultId && args[1] === merchantPub && BigInt(args[2]) === 1_000_000n,
    ownerCancelInvoice: () => targetContract === vaultId && fnName === 'cancel_invoice' && args[0] === ownerPub,
    merchantRefundInvoice: () => targetContract === vaultId && fnName === 'refund_invoice',
    ownerWithdrawCapital: () => targetContract === vaultId && fnName === 'withdraw' && args[0] === ownerPub && BigInt(args[1]) === 5_000_000n,
  };
  const checker = expectedByLabel[label];
  if (checker && !checker()) {
    throw new Error(`Mainnet tx ${label} XDR contract/function/args mismatch (${targetContract}.${fnName})`);
  }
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
  if (entriesList.length < 2) {
    throw new Error(`Mainnet vault ${vaultId} or ContractCode WASM ${EXPECTED_WASM_SHA256} missing on ledger (got ${entriesList.length}/2 entries)`);
  }
  const hasCodeEntry = entriesList.some((e) => {
    const kind = typeof e.val?.switch === 'function' ? e.val.switch().name : e.val?.type;
    return kind === 'contractCode';
  });
  if (!hasCodeEntry) {
    throw new Error(`Mainnet ContractCode ledger entry missing for WASM ${EXPECTED_WASM_SHA256}`);
  }
  const instanceEntry = entriesList.find((e) => decodeInstanceWasmHashHex(e.val) !== null);
  const instanceWasmHash = instanceEntry ? decodeInstanceWasmHashHex(instanceEntry.val) : null;
  if (instanceWasmHash !== EXPECTED_WASM_SHA256) {
    throw new Error(`Mainnet vault executable WASM hash (${instanceWasmHash ?? 'missing'}) mismatches expected ${EXPECTED_WASM_SHA256}`);
  }
  checks.push({ check: 'vault_instance_and_wasm_verified', ok: true, contractId: vaultId, wasmSha256: instanceWasmHash });

  // Verify live Mainnet Vault balance === 0 stroops (100% capital recovered)
  if (typeof server.simulateTransaction === 'function') {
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
    checks.push({ check: 'vault_zero_final_balance_verified', ok: true, balanceStroops: '0' });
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
  const requiredHashes = REQUIRED_MAINNET_TX_LABELS.map((l) => txMap[l]);
  if (new Set(requiredHashes).size !== REQUIRED_MAINNET_TX_LABELS.length) {
    throw new Error('Mainnet evidence required transaction steps contain duplicate transaction hashes');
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
    assertMainnetStepEnvelopeMatchesLabel(label, tx.envelope_xdr, { vaultId, ownerPub, merchantPub });
    checks.push({ check: `tx_${label}`, ok: true, hash: txHash, ledger: ledgerSeq });
  }
  return checks;
}

export async function checkMainnetReadiness({
  repoRoot,
  offline = false,
} = {}) {
  const resolvedRoot = repoRoot ? path.resolve(repoRoot) : resolveRepoRoot();
  const wasmPath = path.resolve(resolvedRoot, 'contracts/allowance-guard.wasm');
  const wasm = verifyLocalWasm(wasmPath);
  const wasmRawBytes = fs.readFileSync(wasmPath);
  const cwdEnv = path.resolve(process.cwd(), '.env.mainnet');
  const rootEnv = path.resolve(resolvedRoot, '.env.mainnet');
  const envPath = fs.existsSync(cwdEnv) ? cwdEnv : rootEnv;
  if (fs.existsSync(envPath)) {
    lockPrivateFilePermissions(envPath);
  }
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

  const [rpc, baseReserve] = await Promise.all([
    probeMainnetRpc(),
    fetchMainnetBaseReserveStroops(),
  ]);
  const uploadInfo = await inspectMainnetWasmUploadRequirement(rpc.server, wasmRawBytes);
  const requiredSpendableStroops = uploadInfo.wasmPresentOnMainnet
    ? 40_000_000n
    : uploadInfo.estimatedUploadFeeStroops + 45_000_000n;
  const recommendedFundingXlm = uploadInfo.wasmPresentOnMainnet ? '5' : '42';

  let burnerStatus = null;
  if (burner?.owner) {
    const acc = await fetchHorizonAccount(burner.owner);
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
