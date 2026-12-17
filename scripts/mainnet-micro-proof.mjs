// Isolated, safety-gated, self-recovering Stellar Mainnet (Protocol 30) micro-proof runner.
//
// Design guarantees:
// 1. Completely isolated from Testnet modules (`src/stellar.mjs`, `src/contract.mjs`):
//    automated test suites can NEVER trigger Mainnet calls.
// 2. Zero personal private-key exposure: `--init` generates a disposable `.env.mainnet`
//    (gitignored, mode 0600) burner wallet (`G_OWNER`) plus an unfunded `0 XLM` `G_AGENT`
//    Ed25519 signer and a temporary `G_MERCHANT` sub-account. You fund `G_OWNER` with ~5 XLM.
// 3. Explicit confirmation latch: `--run` and `--sweep` refuse to submit any transaction unless
//    `APG_CONFIRM_MAINNET=YES_SPEND_REAL_XLM` is set in the environment.
// 4. Crash-safe resume & capital recovery: every Classic & Soroban transaction hash and XDR is
//    atomically checkpointed to `.mainnet-state.json` (gitignored, mode 0600) BEFORE submission.
//    At the end of `--run`, `vault.withdraw` recovers 100% of the 0.5 XLM vault deposit back to
//    `G_OWNER` and `Operation.accountMerge` returns `G_MERCHANT`'s base reserve back to `G_OWNER`.
// 5. Public evidence output (`docs/evidence-v66-mainnet.json`) is mechanically scanned to reject
//    any Stellar secret key (`S[A-Z2-7]{55}`) before writing, and matches `verify-mainnet-readiness.mjs`.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as sdk from '@stellar/stellar-sdk';
import { computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';
import { signBrowserVaultX402Entry } from '../live/compare.mjs';

export const EXPECTED_WASM_SHA256 = '11843f097042ea78de56fba3d76a2b0386a3bdf4687e67fa37636184c0712aba';
export const MAINNET_HORIZON_URL = 'https://horizon.stellar.org';
export const MAINNET_EXPLORER_TX = 'https://stellar.expert/explorer/public/tx/';
export const MAINNET_EXPLORER_CONTRACT = 'https://stellar.expert/explorer/public/contract/';
export const MAINNET_RPC_URLS = Object.freeze([
  'https://mainnet.sorobanrpc.com',
  'https://rpc.lightsail.network',
  'https://soroban-rpc.mainnet.stellar.gateway.fm',
]);
export const MAINNET_NATIVE_SAC = sdk.Asset.native().contractId(sdk.Networks.PUBLIC);
export const REQUIRED_MAINNET_TX_LABELS = Object.freeze([
  'createMerchant',
  'createVault',
  'allowMerchant',
  'setAgentSigner',
  'depositVault',
  'registerMandate',
  'registerInvoiceA',
  'registerInvoiceB',
  'x402SmartAccountTransfer',
  'ownerCancelInvoice',
  'merchantRefundInvoice',
  'ownerWithdrawCapital',
  'mergeMerchantAccount',
]);

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STROOPS = 10_000_000n;
const DEFAULT_BASE_RESERVE_STROOPS = 5_000_000n;
const DEPOSIT_STROOPS = 5_000_000n;       // 0.5 XLM deposited into vault, 100% withdrawn at step 10
const MANDATE_MAX_STROOPS = 10_000_000n;  // 1.0 XLM cumulative mandate ceiling
const BOUND_STROOPS = 2_000_000n;         // 0.2 XLM per-order commitment ceiling
const INVOICE_STROOPS = 1_000_000n;       // 0.1 XLM invoice A (settled + refunded) & invoice B (cancelled)
const PER_TX_CAP_STROOPS = 10_000_000n;   // 1.0 XLM
const DAILY_CAP_STROOPS = 20_000_000n;    // 2.0 XLM
const MERCHANT_SUBCAP_STROOPS = 10_000_000n;
const MAX_STEP_FEE_STROOPS = 5_000_000n;  // 0.5 XLM hard per-tx fee ceiling (1.5 XLM for WASM upload)
const MAX_UPLOAD_FEE_STROOPS = 15_000_000n;
const SECRET_RE = /S[A-Z2-7]{55}/;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hexBytes = (h) => Uint8Array.from(h.match(/../g), (b) => parseInt(b, 16));
const toHex = (buf) => Buffer.from(buf).toString('hex');
const val = (v, type) => sdk.nativeToScVal(v, { type });
const addrVal = (a) => val(a, 'address');
const bytesVal = (hex) => val(hexBytes(hex), 'bytes');
const i128Val = (n) => val(BigInt(n), 'i128');
const u32Val = (n) => val(Number(n), 'u32');
const u64Val = (n) => val(BigInt(n), 'u64');

export function resolveRepoRoot(cwd = process.cwd()) {
  if (fs.existsSync(path.resolve(cwd, 'contracts/allowance-guard.wasm'))) return cwd;
  return DEFAULT_REPO_ROOT;
}

export function parseXlmToStroops(xlmStr) {
  const clean = String(xlmStr ?? '0').trim();
  const m = /^(\d+)(?:\.(\d{1,7}))?$/.exec(clean);
  if (!m) throw new Error(`Invalid XLM decimal balance "${xlmStr}"`);
  return BigInt(m[1]) * STROOPS + BigInt((m[2] ?? '').padEnd(7, '0'));
}

export function formatStroopsToXlm(stroops) {
  const v = BigInt(stroops);
  const sign = v < 0n ? '-' : '';
  const abs = v < 0n ? -v : v;
  return `${sign}${abs / STROOPS}.${String(abs % STROOPS).padStart(7, '0')}`;
}

export function validateUtf8MemoText(memoText) {
  if (typeof memoText !== 'string' || memoText.length === 0) {
    throw new Error('`--memo` requires a non-empty text value (at most 28 UTF-8 bytes)');
  }
  const byteLen = Buffer.byteLength(memoText, 'utf8');
  if (byteLen > 28) {
    throw new Error(`Memo "${memoText}" is ${byteLen} UTF-8 bytes; Stellar Memo.text allows at most 28 bytes (refusing to truncate exchange memo).`);
  }
  return memoText;
}

export function assertMainnetConfirmed(env = process.env) {
  if (env.APG_CONFIRM_MAINNET !== 'YES_SPEND_REAL_XLM') {
    throw new Error(
      'Mainnet safety latch: set APG_CONFIRM_MAINNET=YES_SPEND_REAL_XLM before running --run or --sweep.',
    );
  }
}

export function scrubSecrets(doc) {
  const serialized = JSON.stringify(doc, null, 2);
  if (SECRET_RE.test(serialized)) {
    throw new Error('Refusing to write output: detected a Stellar secret-key pattern (S...).');
  }
  return serialized;
}

export function buildMainnetDescriptor({
  merchant,
  expiryLedger,
  query = '',
  sku = 'premium-market-signal',
  amountBoundStroops = String(BOUND_STROOPS),
}) {
  return {
    version: 2,
    network: 'stellar:pubnet',
    asset: MAINNET_NATIVE_SAC,
    merchant,
    method: 'GET',
    origin: 'https://coby245.github.io',
    path: '/agentpay-guard/api/merchant/data',
    query,
    sku,
    bodyHash: '',
    amountBoundStroops: String(amountBoundStroops),
    expiryLedger: String(expiryLedger),
  };
}

function parseEnvText(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

function atomicWritePrivateJson(filePath, data) {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(tmpPath, 0o600); } catch { /* Windows ACL */ }
  fs.renameSync(tmpPath, filePath);
  try { fs.chmodSync(filePath, 0o600); } catch { /* Windows ACL */ }
}

function loadState(statePath) {
  if (!fs.existsSync(statePath)) {
    return { version: 1, network: 'stellar:pubnet', wasmSha256: EXPECTED_WASM_SHA256, txs: {}, pending: null, pendingClassic: null };
  }
  const raw = fs.readFileSync(statePath, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Corrupt .mainnet-state.json at ${statePath} (${err.message}); inspect or restore before continuing so locked funds are not orphaned.`);
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.txs !== 'object' || parsed.txs === null) {
    throw new Error(`Invalid .mainnet-state.json structure at ${statePath}`);
  }
  return {
    version: 1,
    network: 'stellar:pubnet',
    wasmSha256: EXPECTED_WASM_SHA256,
    pending: null,
    pendingClassic: null,
    ...parsed,
  };
}

function saveState(statePath, state) {
  atomicWritePrivateJson(statePath, state);
}

export function initMainnetEnv(envPath = path.resolve(process.cwd(), '.env.mainnet'), { requireCompleteIfStateActive = false, activeState = null } = {}) {
  const existing = fs.existsSync(envPath) ? parseEnvText(fs.readFileSync(envPath, 'utf8')) : {};
  const hasAny = Boolean(existing.MAINNET_OWNER_SECRET || existing.MAINNET_AGENT_SECRET || existing.MAINNET_MERCHANT_SECRET);
  const hasAll = Boolean(existing.MAINNET_OWNER_SECRET && existing.MAINNET_AGENT_SECRET && existing.MAINNET_MERCHANT_SECRET);
  if (requireCompleteIfStateActive && activeState && Object.keys(activeState.txs || {}).length > 0 && !hasAll) {
    throw new Error('Refusing to regenerate missing keys in .env.mainnet while .mainnet-state.json has an active run in progress.');
  }
  const owner = existing.MAINNET_OWNER_SECRET
    ? sdk.Keypair.fromSecret(existing.MAINNET_OWNER_SECRET)
    : sdk.Keypair.random();
  const agent = existing.MAINNET_AGENT_SECRET
    ? sdk.Keypair.fromSecret(existing.MAINNET_AGENT_SECRET)
    : sdk.Keypair.random();
  const merchant = existing.MAINNET_MERCHANT_SECRET
    ? sdk.Keypair.fromSecret(existing.MAINNET_MERCHANT_SECRET)
    : sdk.Keypair.random();

  if (activeState?.owner && activeState.owner !== owner.publicKey()) {
    throw new Error(`State owner ${activeState.owner} mismatches .env.mainnet owner ${owner.publicKey()}`);
  }
  if (activeState?.agent && activeState.agent !== agent.publicKey()) {
    throw new Error(`State agent ${activeState.agent} mismatches .env.mainnet agent ${agent.publicKey()}`);
  }
  if (activeState?.merchant && activeState.merchant !== merchant.publicKey()) {
    throw new Error(`State merchant ${activeState.merchant} mismatches .env.mainnet merchant ${merchant.publicKey()}`);
  }

  if (!hasAll) {
    const content = [
      '# Disposable Stellar MAINNET keys for AgentPay Guard micro-proof (gitignored, mode 0600).',
      '# DO NOT paste your main personal wallet secret here; fund MAINNET_OWNER_PUBLIC with ~5 XLM instead.',
      `MAINNET_OWNER_PUBLIC=${owner.publicKey()}`,
      `MAINNET_OWNER_SECRET=${owner.secret()}`,
      `MAINNET_AGENT_PUBLIC=${agent.publicKey()}`,
      `MAINNET_AGENT_SECRET=${agent.secret()}`,
      `MAINNET_MERCHANT_PUBLIC=${merchant.publicKey()}`,
      `MAINNET_MERCHANT_SECRET=${merchant.secret()}`,
      '',
    ].join('\n');
    fs.writeFileSync(envPath, content, { mode: 0o600 });
    try { fs.chmodSync(envPath, 0o600); } catch { /* Windows ACL */ }
  }
  return {
    envPath,
    createdNew: !hasAny,
    owner,
    agent,
    merchant,
  };
}

async function getHorizonAccountStatus(publicKey) {
  const res = await fetch(`${MAINNET_HORIZON_URL}/accounts/${publicKey}`, {
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 404) {
    return {
      exists: false,
      xlmBalance: '0',
      horizonStatus: 404,
      subentryCount: 0,
      numSponsoring: 0,
      numSponsored: 0,
      sellingLiabilitiesStroops: 0n,
    };
  }
  if (!res.ok) throw new Error(`Mainnet Horizon HTTP ${res.status} for ${publicKey}`);
  const data = await res.json();
  const native = (data.balances || []).find((b) => b.asset_type === 'native');
  return {
    exists: true,
    xlmBalance: native?.balance ?? '0',
    horizonStatus: 200,
    sequence: data.sequence,
    subentryCount: Number(data.subentry_count ?? 0),
    numSponsoring: Number(data.num_sponsoring ?? 0),
    numSponsored: Number(data.num_sponsored ?? 0),
    sellingLiabilitiesStroops: parseXlmToStroops(native?.selling_liabilities ?? '0'),
  };
}

async function getHorizonBaseReserveStroops() {
  try {
    const res = await fetch(`${MAINNET_HORIZON_URL}/ledgers?order=desc&limit=1`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return DEFAULT_BASE_RESERVE_STROOPS;
    const data = await res.json();
    const raw = data?._embedded?.records?.[0]?.base_reserve_in_stroops;
    return Number.isInteger(raw) && raw > 0 ? BigInt(raw) : DEFAULT_BASE_RESERVE_STROOPS;
  } catch {
    return DEFAULT_BASE_RESERVE_STROOPS;
  }
}

async function fetchHorizonTransaction(hash) {
  const res = await fetch(`${MAINNET_HORIZON_URL}/transactions/${hash}`, {
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Mainnet Horizon HTTP ${res.status} querying tx ${hash}`);
  return await res.json();
}

async function selectLiveMainnetRpc() {
  const custom = process.env.APG_MAINNET_RPC_URL;
  const candidates = custom ? [custom, ...MAINNET_RPC_URLS] : [...MAINNET_RPC_URLS];
  const errors = [];
  for (const url of candidates) {
    try {
      const server = new sdk.rpc.Server(url, { timeout: 15_000 });
      const [latest, net] = await Promise.all([
        server.getLatestLedger(),
        typeof server.getNetwork === 'function'
          ? server.getNetwork()
          : Promise.resolve({ passphrase: sdk.Networks.PUBLIC, protocolVersion: 30 }),
      ]);
      const proto = latest?.protocolVersion ?? net?.protocolVersion ?? null;
      if (net?.passphrase && net.passphrase !== sdk.Networks.PUBLIC) {
        throw new Error(`RPC passphrase mismatch (${net.passphrase})`);
      }
      if (proto !== 30) {
        throw new Error(`Expected Protocol 30 on Mainnet RPC, observed ${proto}`);
      }
      if (Number.isInteger(latest?.sequence) && latest.sequence > 0) {
        return { url, server, latest };
      }
    } catch (e) {
      errors.push(`${url}: ${e.message || e}`);
    }
  }
  throw new Error(`No Mainnet Protocol 30 Soroban RPC reachable: ${errors.join(' | ')}`);
}

function firstSimError(sim) {
  return String(sim?.error ?? '').split('\n', 1)[0].trim();
}

function deriveDeterministicContractId(ownerPublicKey, saltHex) {
  const preimage = sdk.xdr.HashIdPreimage.envelopeTypeContractId(
    new sdk.xdr.HashIdPreimageContractId({
      networkId: sdk.hash(Buffer.from(sdk.Networks.PUBLIC, 'utf8')),
      contractIdPreimage: sdk.xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new sdk.xdr.ContractIdPreimageFromAddress({
          address: sdk.Address.fromString(ownerPublicKey).toScAddress(),
          salt: Buffer.from(saltHex, 'hex'),
        }),
      ),
    }),
  );
  return sdk.StrKey.encodeContract(sdk.hash(preimage.toXDR()));
}

function extractReturnValueScVal(status, horizonTx = null) {
  if (status?.returnValue) return status.returnValue;
  const metaB64 = horizonTx?.result_meta_xdr;
  if (typeof metaB64 === 'string' && metaB64) {
    try {
      const meta = sdk.xdr.TransactionMeta.fromXDR(metaB64, 'base64');
      const v3 = typeof meta.v3 === 'function' ? meta.v3() : meta.value;
      const sorobanMeta = typeof v3?.sorobanMeta === 'function' ? v3.sorobanMeta() : v3?.sorobanMeta;
      const ret = typeof sorobanMeta?.returnValue === 'function' ? sorobanMeta.returnValue() : sorobanMeta?.returnValue;
      if (ret) return ret;
    } catch { /* ignore fallback decode failure */ }
  }
  return null;
}

function vaultCredentials(entry, vaultId) {
  const creds = typeof entry.credentials === 'function' ? entry.credentials() : entry.credentials;
  const type = typeof creds?.switch === 'function' ? creds.switch().name : creds?.type;
  const inner = type === 'sorobanCredentialsAddressV2'
    ? (typeof creds.addressV2 === 'function' ? creds.addressV2() : creds.addressV2)
    : type === 'sorobanCredentialsAddress'
      ? (typeof creds.address === 'function' ? creds.address() : creds.address)
      : null;
  const scAddr = typeof inner?.address === 'function' ? inner.address() : inner?.address;
  if (!inner || !scAddr || sdk.Address.fromScAddress(scAddr).toString() !== vaultId) return null;
  return entry;
}

async function submitSorobanStep(state, statePath, server, stepId, signerKeypair, makeTx, onSuccess = () => {}, maxFeeStroops = MAX_STEP_FEE_STROOPS) {
  if (state.txs[stepId]) return state.txs[stepId];

  if (state.pending && state.pending.stepId !== stepId) {
    const stale = await server.getTransaction(state.pending.hash);
    if (stale.status === 'SUCCESS') {
      state.txs[state.pending.stepId] = state.pending.hash;
      state.pending = null;
      saveState(statePath, state);
    } else if (stale.status === 'FAILED' || (state.pending.maxTime && Date.now() / 1000 > state.pending.maxTime + 15)) {
      const hTx = await fetchHorizonTransaction(state.pending.hash).catch(() => null);
      if (hTx?.successful) {
        state.txs[state.pending.stepId] = state.pending.hash;
      }
      state.pending = null;
      saveState(statePath, state);
    } else {
      throw new Error(`Cannot advance to ${stepId} while previous step ${state.pending.stepId} (${state.pending.hash}) is unresolved.`);
    }
  }

  if (state.pending && state.pending.stepId === stepId) {
    const check = await server.getTransaction(state.pending.hash);
    if (check.status === 'NOT_FOUND' && state.pending.maxTime && Date.now() / 1000 > state.pending.maxTime + 15) {
      const hTx = await fetchHorizonTransaction(state.pending.hash).catch(() => null);
      if (hTx?.successful) {
        onSuccess({ status: 'SUCCESS', returnValue: extractReturnValueScVal(null, hTx) }, state.pending.hash);
        state.txs[stepId] = state.pending.hash;
        state.pending = null;
        saveState(statePath, state);
        return state.txs[stepId];
      }
      state.pending = null;
      saveState(statePath, state);
    }
  }

  if (!state.pending || state.pending.stepId !== stepId) {
    const { tx, sim } = await makeTx();
    if (sdk.rpc.Api.isSimulationError(sim)) {
      throw new Error(`${stepId} simulation failed: ${firstSimError(sim)}`);
    }
    if (sim?.restorePreamble?.transactionData) {
      throw new Error(`${stepId} requires state restoration preamble on Mainnet before invocation.`);
    }
    const assembled = sdk.rpc.assembleTransaction(tx, sim).build();
    if (BigInt(assembled.fee) > maxFeeStroops) {
      throw new Error(`${stepId} quoted total fee ${assembled.fee} stroops exceeds safety cap ${maxFeeStroops} stroops; refusing to sign.`);
    }
    assembled.sign(signerKeypair);
    state.pending = {
      stepId,
      hash: toHex(assembled.hash()),
      xdr: assembled.toXDR(),
      maxTime: Number(assembled.timeBounds?.maxTime || 0),
    };
    saveState(statePath, state);
  }

  const { hash, xdr, maxTime } = state.pending;
  let status = await server.getTransaction(hash);
  if (status.status === 'NOT_FOUND' && (!maxTime || Date.now() / 1000 < maxTime)) {
    const sent = await server.sendTransaction(sdk.TransactionBuilder.fromXDR(xdr, sdk.Networks.PUBLIC));
    if (sent.status === 'ERROR') {
      status = await server.getTransaction(hash);
      if (status.status === 'NOT_FOUND') {
        state.pending = null;
        saveState(statePath, state);
        throw new Error(`${stepId} sendTransaction returned ERROR (${sent.errorResult?.toXDR?.('base64') ?? 'unknown'})`);
      }
    }
  }
  for (let i = 0; i < 30 && status.status === 'NOT_FOUND'; i++) {
    await sleep(2000);
    status = await server.getTransaction(hash);
  }
  if (status.status === 'FAILED') {
    state.pending = null;
    saveState(statePath, state);
    throw new Error(`${stepId} transaction FAILED on-chain: ${hash}`);
  }
  if (status.status !== 'SUCCESS') {
    const hTx = await fetchHorizonTransaction(hash).catch(() => null);
    if (hTx?.successful) {
      status = { status: 'SUCCESS', returnValue: extractReturnValueScVal(null, hTx) };
    } else {
      throw new Error(`${stepId} still awaiting confirmation (${hash}); re-run the same command to resume safely.`);
    }
  }
  let retVal = status.returnValue;
  if (!retVal) {
    const hTx = await fetchHorizonTransaction(hash).catch(() => null);
    retVal = extractReturnValueScVal(status, hTx);
  }
  onSuccess({ ...status, returnValue: retVal }, hash);
  state.txs[stepId] = hash;
  state.pending = null;
  saveState(statePath, state);
  console.log(`[OK] ${stepId} -> ${MAINNET_EXPLORER_TX}${hash}`);
  return hash;
}

async function submitCheckpointedClassicStep(state, statePath, horizon, stepId, signerKeypairs, buildFn) {
  if (state.txs[stepId]) return state.txs[stepId];
  if (state.pendingClassic && state.pendingClassic.stepId === stepId) {
    const existing = await fetchHorizonTransaction(state.pendingClassic.hash);
    if (existing?.successful) {
      state.txs[stepId] = state.pendingClassic.hash;
      state.pendingClassic = null;
      saveState(statePath, state);
      console.log(`[OK] ${stepId} (recovered) -> ${MAINNET_EXPLORER_TX}${state.txs[stepId]}`);
      return state.txs[stepId];
    }
    if (existing && existing.successful === false) {
      state.pendingClassic = null;
      saveState(statePath, state);
    } else if (!existing && state.pendingClassic.maxTime && Date.now() / 1000 > state.pendingClassic.maxTime + 15) {
      state.pendingClassic = null;
      saveState(statePath, state);
    }
  }

  if (!state.pendingClassic || state.pendingClassic.stepId !== stepId) {
    const primary = signerKeypairs[0];
    const account = await horizon.loadAccount(primary.publicKey());
    const tx = buildFn(account);
    for (const kp of signerKeypairs) tx.sign(kp);
    state.pendingClassic = {
      stepId,
      hash: toHex(tx.hash()),
      xdr: tx.toXDR(),
      maxTime: Number(tx.timeBounds?.maxTime || 0),
    };
    saveState(statePath, state);
  }

  const { hash, xdr } = state.pendingClassic;
  const existingBeforeSubmit = await fetchHorizonTransaction(hash);
  if (existingBeforeSubmit?.successful) {
    state.txs[stepId] = hash;
    state.pendingClassic = null;
    saveState(statePath, state);
    return hash;
  }

  const res = await horizon.submitTransaction(sdk.TransactionBuilder.fromXDR(xdr, sdk.Networks.PUBLIC));
  const confirmedHash = res?.hash || hash;
  state.txs[stepId] = confirmedHash;
  state.pendingClassic = null;
  saveState(statePath, state);
  console.log(`[OK] ${stepId} -> ${MAINNET_EXPLORER_TX}${confirmedHash}`);
  return confirmedHash;
}

async function readOnChainVaultTokenBalanceStroops(server, sourcePub, sac, vaultId) {
  const acc = await server.getAccount(sourcePub);
  const tx = new sdk.TransactionBuilder(acc, {
    fee: '10000',
    networkPassphrase: sdk.Networks.PUBLIC,
  }).addOperation(sac.call('balance', addrVal(vaultId))).setTimeout(60).build();
  const sim = await server.simulateTransaction(tx);
  if (sdk.rpc.Api.isSimulationError(sim) || !sim.result?.retval) return null;
  return BigInt(sdk.scValToNative(sim.result.retval));
}

async function runMainnetProof() {
  assertMainnetConfirmed();
  const repoRoot = resolveRepoRoot();
  const wasmPath = path.resolve(repoRoot, 'contracts/allowance-guard.wasm');
  const wasmBytes = fs.readFileSync(wasmPath);
  const wasmSha = crypto.createHash('sha256').update(wasmBytes).digest('hex');
  if (wasmSha !== EXPECTED_WASM_SHA256) {
    throw new Error(`WASM SHA-256 mismatch: expected ${EXPECTED_WASM_SHA256}, got ${wasmSha}`);
  }

  const statePath = path.resolve(process.cwd(), '.mainnet-state.json');
  const state = loadState(statePath);
  const { owner, agent, merchant } = initMainnetEnv(path.resolve(process.cwd(), '.env.mainnet'), {
    requireCompleteIfStateActive: true,
    activeState: state,
  });
  state.owner = owner.publicKey();
  state.agent = agent.publicKey();
  state.merchant = merchant.publicKey();
  saveState(statePath, state);

  const isResuming = Object.keys(state.txs).length > 0 || Boolean(state.pending) || Boolean(state.pendingClassic);
  const ownerStatus = await getHorizonAccountStatus(owner.publicKey());
  const minRequiredStroops = isResuming ? 12_500_000n : 35_000_000n;
  if (!ownerStatus.exists || parseXlmToStroops(ownerStatus.xlmBalance) < minRequiredStroops) {
    throw new Error(
      `Burner owner ${owner.publicKey()} currently holds ${ownerStatus.xlmBalance} XLM on Mainnet ` +
      `(minimum ${formatStroopsToXlm(minRequiredStroops)} XLM required). Deposit ~5 XLM first (run \`npm run mainnet:init\`).`,
    );
  }

  const agentBefore = await getHorizonAccountStatus(agent.publicKey());
  if (agentBefore.horizonStatus !== 404) {
    throw new Error(
      `Zero-balance agent invariant violated before proof: ${agent.publicKey()} exists on Mainnet Horizon (${agentBefore.xlmBalance} XLM).`,
    );
  }
  state.agentHorizonStatusBefore ??= 404;

  const { url: rpcUrl, server } = await selectLiveMainnetRpc();
  const horizon = new sdk.Horizon.Server(MAINNET_HORIZON_URL);

  console.log(`Connected to Mainnet Protocol 30 RPC ${rpcUrl} | Owner ${owner.publicKey()} (${ownerStatus.xlmBalance} XLM)`);

  const buildOpTx = async (sourcePub, op) => {
    const acc = await server.getAccount(sourcePub);
    return new sdk.TransactionBuilder(acc, {
      fee: '100000',
      networkPassphrase: sdk.Networks.PUBLIC,
    }).addOperation(op).setTimeout(180).build();
  };

  // 1. Check if WASM is already on Mainnet ledger; upload only if absent
  const wasmKey = sdk.xdr.LedgerKey.contractCode(
    new sdk.xdr.LedgerKeyContractCode({ hash: Buffer.from(EXPECTED_WASM_SHA256, 'hex') }),
  );
  const existingCode = await server.getLedgerEntries(wasmKey);
  if (state.pending?.stepId === 'uploadWasm' || (!existingCode.entries?.length && !state.txs.uploadWasm)) {
    await submitSorobanStep(state, statePath, server, 'uploadWasm', owner, async () => {
      const tx = await buildOpTx(owner.publicKey(), sdk.Operation.uploadContractWasm({ wasm: wasmBytes }));
      return { tx, sim: await server.simulateTransaction(tx) };
    }, () => {}, MAX_UPLOAD_FEE_STROOPS);
  } else {
    console.log('[OK] WASM bytecode already present on Stellar Mainnet ledger.');
  }

  // 2. Create temporary merchant sub-account (1.5 XLM, merged back at step 10)
  if (!state.txs.mergeMerchantAccount) {
    const merchantStatus = await getHorizonAccountStatus(merchant.publicKey());
    if (!merchantStatus.exists || state.pendingClassic?.stepId === 'createMerchant' || !state.txs.createMerchant) {
      if (merchantStatus.exists && !state.pendingClassic && !state.txs.createMerchant) {
        throw new Error(`Merchant ${merchant.publicKey()} already exists without checkpointed createMerchant hash.`);
      }
      await submitCheckpointedClassicStep(state, statePath, horizon, 'createMerchant', [owner], (acc) =>
        new sdk.TransactionBuilder(acc, { fee: '10000', networkPassphrase: sdk.Networks.PUBLIC })
          .addOperation(sdk.Operation.createAccount({ destination: merchant.publicKey(), startingBalance: '1.5000000' }))
          .setTimeout(120)
          .build(),
      );
    }
  }

  // 3. Deploy Smart-Account Vault
  if (!state.vaultId) {
    if (!state.saltHex) {
      state.saltHex = crypto.randomBytes(32).toString('hex');
      saveState(statePath, state);
    }
    const predictedVaultId = deriveDeterministicContractId(owner.publicKey(), state.saltHex);
    await submitSorobanStep(state, statePath, server, 'createVault', owner, async () => {
      const op = sdk.Operation.createCustomContract({
        address: sdk.Address.fromString(owner.publicKey()),
        wasmHash: Buffer.from(EXPECTED_WASM_SHA256, 'hex'),
        salt: Buffer.from(state.saltHex, 'hex'),
        constructorArgs: [
          addrVal(owner.publicKey()),
          addrVal(agent.publicKey()),
          addrVal(MAINNET_NATIVE_SAC),
          i128Val(PER_TX_CAP_STROOPS),
          i128Val(DAILY_CAP_STROOPS),
          val(true, 'bool'),
        ],
      });
      const tx = await buildOpTx(owner.publicKey(), op);
      return { tx, sim: await server.simulateTransaction(tx) };
    }, (res) => {
      state.vaultId = res.returnValue ? sdk.scValToNative(res.returnValue) : predictedVaultId;
    });
    state.vaultId ??= predictedVaultId;
    saveState(statePath, state);
  }
  const vault = new sdk.Contract(state.vaultId);
  const sac = new sdk.Contract(MAINNET_NATIVE_SAC);

  // 4. Allowlist merchant, register zero-balance agent Ed25519 signer, deposit 0.5 XLM
  await submitSorobanStep(state, statePath, server, 'allowMerchant', owner, async () => {
    const tx = await buildOpTx(owner.publicKey(), vault.call('add_merchant_with_cap', addrVal(merchant.publicKey()), i128Val(MERCHANT_SUBCAP_STROOPS)));
    return { tx, sim: await server.simulateTransaction(tx) };
  });
  await submitSorobanStep(state, statePath, server, 'setAgentSigner', owner, async () => {
    const tx = await buildOpTx(owner.publicKey(), vault.call('set_agent_signer', val(agent.rawPublicKey(), 'bytes')));
    return { tx, sim: await server.simulateTransaction(tx) };
  });
  await submitSorobanStep(state, statePath, server, 'depositVault', owner, async () => {
    const tx = await buildOpTx(owner.publicKey(), vault.call('deposit', addrVal(owner.publicKey()), i128Val(DEPOSIT_STROOPS)));
    return { tx, sim: await server.simulateTransaction(tx) };
  });

  // Emergency capital recovery check if resuming after mandate expiry before withdrawal!
  const currentLedger = (await server.getLatestLedger()).sequence;
  if (state.expiryLedger && currentLedger >= state.expiryLedger && !state.txs.ownerWithdrawCapital) {
    console.warn(`Mandate expired at ledger ${state.expiryLedger} (current ${currentLedger}); executing emergency capital recovery...`);
    const curBal = await readOnChainVaultTokenBalanceStroops(server, owner.publicKey(), sac, state.vaultId);
    if (curBal && curBal > 0n) {
      await submitSorobanStep(state, statePath, server, 'ownerWithdrawCapital', owner, async () => {
        const tx = await buildOpTx(owner.publicKey(), vault.call('withdraw', addrVal(owner.publicKey()), i128Val(curBal)));
        return { tx, sim: await server.simulateTransaction(tx) };
      });
    }
    const mStat = await getHorizonAccountStatus(merchant.publicKey());
    if (mStat.exists && !state.txs.mergeMerchantAccount) {
      await submitCheckpointedClassicStep(state, statePath, horizon, 'mergeMerchantAccount', [merchant], (acc) =>
        new sdk.TransactionBuilder(acc, { fee: '10000', networkPassphrase: sdk.Networks.PUBLIC })
          .addOperation(sdk.Operation.accountMerge({ destination: owner.publicKey() }))
          .setTimeout(120)
          .build(),
      );
    }
    throw new Error('Recovered locked vault deposit and merchant reserve after mandate expiry. Delete .mainnet-state.json to start a fresh proof.');
  }

  // 5. Register v2 Buyer Mandate on Mainnet
  if (!state.expiryLedger) {
    const latest = await server.getLatestLedger();
    state.expiryLedger = latest.sequence + 1_000_000; // ~58 days
    state.approvedDescriptor = buildMainnetDescriptor({
      merchant: merchant.publicKey(),
      expiryLedger: state.expiryLedger,
    });
    state.approvedHash = computePurchaseCommitment(state.approvedDescriptor);
    saveState(statePath, state);
  }
  await submitSorobanStep(state, statePath, server, 'registerMandate', owner, async () => {
    state.mandateNonce ??= crypto.randomBytes(4).readUInt32BE(0);
    saveState(statePath, state);
    const op = vault.call(
      'register_mandate',
      addrVal(merchant.publicKey()),
      bytesVal(state.approvedHash),
      i128Val(MANDATE_MAX_STROOPS),
      u32Val(state.expiryLedger),
      u64Val(state.mandateNonce),
    );
    const tx = await buildOpTx(owner.publicKey(), op);
    return { tx, sim: await server.simulateTransaction(tx) };
  }, (res) => {
    if (!res.returnValue) throw new Error('Unable to decode registerMandate return value');
    state.mandateId = toHex(sdk.scValToNative(res.returnValue));
  });

  // 6. Run 3 same-price (0.1 XLM) unsigned live Mainnet simulations (skip if already recorded)
  if (!state.comparison && !state.txs.mergeMerchantAccount) {
    const queryHash = computePurchaseCommitment(buildMainnetDescriptor({
      merchant: merchant.publicKey(), expiryLedger: state.expiryLedger, query: 'tier=pro',
    }));
    const skuHash = computePurchaseCommitment(buildMainnetDescriptor({
      merchant: merchant.publicKey(), expiryLedger: state.expiryLedger, sku: 'premium-market-signal-pro',
    }));
    const simLatest = (await server.getLatestLedger()).sequence;
    const simExpiry = Math.min(simLatest + 200, state.expiryLedger);
    const simCases = [];
    for (const [name, hash, expected] of [
      ['approved', state.approvedHash, 'ACCEPT'],
      ['query', queryHash, 'MandateMismatch (#16)'],
      ['sku', skuHash, 'MandateMismatch (#16)'],
    ]) {
      const tx = await buildOpTx(
        merchant.publicKey(),
        vault.call('register_invoice', addrVal(merchant.publicKey()), i128Val(INVOICE_STROOPS), bytesVal(hash), u32Val(simExpiry), u64Val(17122026), bytesVal(state.mandateId)),
      );
      const sim = await server.simulateTransaction(tx);
      const verdict = sdk.rpc.Api.isSimulationError(sim)
        ? (/Error\(Contract, #16\)/.test(firstSimError(sim)) ? 'MandateMismatch (#16)' : firstSimError(sim))
        : 'ACCEPT';
      if (verdict !== expected) {
        throw new Error(`Mainnet same-price simulation mismatch on ${name}: expected ${expected}, got ${verdict}`);
      }
      simCases.push({ name, hash, ledger: sim.latestLedger, verdict });
    }
    state.comparison = { amountStroops: Number(INVOICE_STROOPS), signed: false, submitted: false, cases: simCases };
    saveState(statePath, state);
  }

  // 7. Register Invoice A & Invoice B (0.1 XLM each)
  for (const label of ['A', 'B']) {
    const key = `registerInvoice${label}`;
    if (!state[`invoice${label}`]) {
      await submitSorobanStep(state, statePath, server, key, merchant, async () => {
        const latest = (await server.getLatestLedger()).sequence;
        const exp = Math.min(latest + 3600, state.expiryLedger);
        state[`invoiceNonce${label}`] ??= crypto.randomBytes(4).readUInt32BE(0);
        saveState(statePath, state);
        const op = vault.call('register_invoice', addrVal(merchant.publicKey()), i128Val(INVOICE_STROOPS), bytesVal(state.approvedHash), u32Val(exp), u64Val(state[`invoiceNonce${label}`]), bytesVal(state.mandateId));
        const tx = await buildOpTx(merchant.publicKey(), op);
        return { tx, sim: await server.simulateTransaction(tx) };
      }, (res) => {
        if (!res.returnValue) throw new Error(`Unable to decode ${key} return value`);
        state[`invoice${label}`] = toHex(sdk.scValToNative(res.returnValue));
      });
    }
  }

  // 8. Settle Invoice A via Protocol 30 CAP-71 Smart-Account `__check_auth` (0 XLM agent key!)
  await submitSorobanStep(state, statePath, server, 'x402SmartAccountTransfer', owner, async () => {
    const transferOp = sac.call('transfer', addrVal(state.vaultId), addrVal(merchant.publicKey()), i128Val(INVOICE_STROOPS));
    const recTx = await buildOpTx(owner.publicKey(), transferOp);
    const recSim = await server.simulateTransaction(recTx);
    if (sdk.rpc.Api.isSimulationError(recSim)) {
      throw new Error(`Recording transfer simulation failed: ${firstSimError(recSim)}`);
    }
    const rawEntry = recSim.result?.auth?.find((e) => vaultCredentials(e, state.vaultId));
    if (!rawEntry) throw new Error('Mainnet simulation did not return vault authorization entry');
    const signedEntry = await signBrowserVaultX402Entry(sdk, {
      vaultContractId: state.vaultId,
      agentKeypair: agent,
      invoiceIdHex: state.invoiceA,
      entry: rawEntry,
      validUntilLedgerSeq: recSim.latestLedger + 60,
      networkPassphrase: sdk.Networks.PUBLIC,
    });
    const authOp = sdk.Operation.invokeHostFunction({
      func: recTx.operations[0].func,
      auth: [signedEntry],
    });
    const tx = await buildOpTx(owner.publicKey(), authOp);
    return { tx, sim: await server.simulateTransaction(tx) };
  });

  // 9. Cancel Invoice B (#26) + Merchant Refund Invoice A (#23)
  await submitSorobanStep(state, statePath, server, 'ownerCancelInvoice', owner, async () => {
    const tx = await buildOpTx(owner.publicKey(), vault.call('cancel_invoice', addrVal(owner.publicKey()), bytesVal(state.invoiceB)));
    return { tx, sim: await server.simulateTransaction(tx) };
  });
  if (!state.cancelOracleVerified) {
    const cancelCheckSim = await server.simulateTransaction(
      await buildOpTx(owner.publicKey(), vault.call('spend_invoice', bytesVal(state.invoiceB), addrVal(merchant.publicKey()), i128Val(INVOICE_STROOPS))),
    );
    if (!/Error\(Contract, #26\)/.test(firstSimError(cancelCheckSim))) {
      throw new Error(`Expected #26 after Mainnet cancel_invoice, got ${firstSimError(cancelCheckSim)}`);
    }
    state.cancelOracleVerified = true;
    saveState(statePath, state);
  }

  await submitSorobanStep(state, statePath, server, 'merchantRefundInvoice', merchant, async () => {
    const tx = await buildOpTx(merchant.publicKey(), vault.call('refund_invoice', bytesVal(state.invoiceA)));
    return { tx, sim: await server.simulateTransaction(tx) };
  });
  if (!state.refundOracleVerified && !state.txs.mergeMerchantAccount) {
    const dupRefundSim = await server.simulateTransaction(
      await buildOpTx(merchant.publicKey(), vault.call('refund_invoice', bytesVal(state.invoiceA))),
    );
    if (!/Error\(Contract, #23\)/.test(firstSimError(dupRefundSim))) {
      throw new Error(`Expected #23 on duplicate Mainnet refund simulation, got ${firstSimError(dupRefundSim)}`);
    }
    state.refundOracleVerified = true;
    saveState(statePath, state);
  }

  // 10. Recover 100% of vault capital (0.5 XLM) & merge temporary merchant account back to owner
  await submitSorobanStep(state, statePath, server, 'ownerWithdrawCapital', owner, async () => {
    const tx = await buildOpTx(owner.publicKey(), vault.call('withdraw', addrVal(owner.publicKey()), i128Val(DEPOSIT_STROOPS)));
    return { tx, sim: await server.simulateTransaction(tx) };
  });

  if (!state.txs.mergeMerchantAccount) {
    const merchantAfter = await getHorizonAccountStatus(merchant.publicKey());
    if (merchantAfter.exists || state.pendingClassic?.stepId === 'mergeMerchantAccount') {
      await submitCheckpointedClassicStep(state, statePath, horizon, 'mergeMerchantAccount', [merchant], (acc) =>
        new sdk.TransactionBuilder(acc, { fee: '10000', networkPassphrase: sdk.Networks.PUBLIC })
          .addOperation(sdk.Operation.accountMerge({ destination: owner.publicKey() }))
          .setTimeout(120)
          .build(),
      );
    }
  }

  const finalVaultBalStroops = await readOnChainVaultTokenBalanceStroops(server, owner.publicKey(), sac, state.vaultId);
  if (finalVaultBalStroops !== null && finalVaultBalStroops !== 0n) {
    throw new Error(`Expected final Vault balance to be 0 stroops after withdrawal, observed ${finalVaultBalStroops}`);
  }
  const agentAfter = await getHorizonAccountStatus(agent.publicKey());
  if (agentAfter.horizonStatus !== 404) {
    throw new Error(`Zero-balance agent invariant violated after proof: ${agent.publicKey()} holds ${agentAfter.xlmBalance} XLM`);
  }
  const ownerAfter = await getHorizonAccountStatus(owner.publicKey());

  const evidence = {
    schema: 'agentpay-guard/evidence-v66-mainnet@1',
    network: 'stellar:pubnet',
    networkPassphrase: sdk.Networks.PUBLIC,
    rpcUrl,
    recordedAt: new Date().toISOString(),
    wasm: { sha256: EXPECTED_WASM_SHA256, bytes: wasmBytes.length },
    vault: {
      contractId: state.vaultId,
      explorerUrl: `${MAINNET_EXPLORER_CONTRACT}${state.vaultId}`,
      tokenSac: MAINNET_NATIVE_SAC,
      owner: owner.publicKey(),
      zeroBalanceAgent: agent.publicKey(),
      agentEd25519PubHex: toHex(agent.rawPublicKey()),
      agentHorizonStatusBefore: agentBefore.horizonStatus,
      agentHorizonStatusAfter: agentAfter.horizonStatus,
      merchant: merchant.publicKey(),
      depositedXLM: 0.5,
      settledInvoiceAXLM: 0.1,
      refundedInvoiceAXLM: 0.1,
      withdrawnRecoveredXLM: 0.5,
      finalVaultBalanceStroops: String(finalVaultBalStroops ?? 0n),
      finalVaultBalanceXLM: Number(finalVaultBalStroops ?? 0n) / 1e7,
      ownerRemainingXLM: ownerAfter.xlmBalance,
    },
    mandate: {
      mandateId: state.mandateId,
      expiryLedger: state.expiryLedger,
      approvedHash: state.approvedHash,
      descriptor: state.approvedDescriptor,
    },
    comparison: state.comparison,
    invoices: {
      settledAndRefundedA: state.invoiceA,
      cancelledB: state.invoiceB,
      spendCancelledVerdict: 'Error(Contract, #26) InvoiceCancelled',
      duplicateRefundVerdict: 'Error(Contract, #23) InvoiceAlreadyRefunded',
    },
    transactions: state.txs,
    txs: state.txs,
  };

  state.completedAt = evidence.recordedAt;
  saveState(statePath, state);

  const outPath = path.resolve(repoRoot, 'docs/evidence-v66-mainnet.json');
  fs.writeFileSync(outPath, scrubSecrets(evidence) + '\n', 'utf8');
  console.log(`\n=== MAINNET MICRO-PROOF COMPLETE ===`);
  console.log(`Saved public evidence: ${outPath}`);
  console.log(`Vault Explorer: ${MAINNET_EXPLORER_CONTRACT}${state.vaultId}`);
  console.log(`Remaining XLM in burner ${owner.publicKey()}: ${ownerAfter.xlmBalance} XLM`);
  console.log(`To sweep remaining XLM back to your personal wallet, run:`);
  console.log(`  APG_CONFIRM_MAINNET=YES_SPEND_REAL_XLM npm run mainnet:sweep -- --to G_YOUR_WALLET [--memo YOUR_MEMO]`);
}

function parseSweepArgs(args) {
  let destination = '';
  let hasMemoFlag = false;
  let memoText = null;
  const forceIncomplete = args.includes('--force-incomplete');

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--to') {
      destination = args[i + 1] ?? '';
      i++;
    } else if (a.startsWith('--to=')) {
      destination = a.slice('--to='.length);
    } else if (a === '--memo') {
      hasMemoFlag = true;
      const next = args[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new Error('`--memo` flag was provided without a value; pass `--memo YOUR_MEMO` or omit `--memo` for non-custodial accountMerge.');
      }
      memoText = validateUtf8MemoText(next);
      i++;
    } else if (a.startsWith('--memo=')) {
      hasMemoFlag = true;
      memoText = validateUtf8MemoText(a.slice('--memo='.length));
    }
  }
  return { destination, hasMemoFlag, memoText, forceIncomplete };
}

async function sweepBurner(args) {
  assertMainnetConfirmed();
  const { destination, hasMemoFlag, memoText, forceIncomplete } = parseSweepArgs(args);
  if (!sdk.StrKey.isValidEd25519PublicKey(destination)) {
    throw new Error('Pass a valid destination Stellar G... address via `--to G...`');
  }

  const statePath = path.resolve(process.cwd(), '.mainnet-state.json');
  const state = loadState(statePath);
  if (!forceIncomplete) {
    const hasUnwithdrawnDeposit = Boolean(state.txs?.depositVault && !state.txs?.ownerWithdrawCapital);
    const hasUnmergedMerchant = Boolean(state.txs?.createMerchant && !state.txs?.mergeMerchantAccount);
    if (state.pending || state.pendingClassic || hasUnwithdrawnDeposit || hasUnmergedMerchant) {
      throw new Error(
        'Refusing to sweep burner while .mainnet-state.json has unrecovered vault deposit or merchant sub-account. ' +
        'Run `npm run mainnet:proof` to complete capital recovery first (or pass `--force-incomplete` to override).',
      );
    }
  }

  const { owner } = initMainnetEnv();
  if (destination === owner.publicKey()) {
    throw new Error('Destination must be your personal wallet, not the burner address itself.');
  }
  const status = await getHorizonAccountStatus(owner.publicKey());
  if (!status.exists) {
    if (state.txs?.sweepBurner) {
      console.log(`Burner already merged in previous sweep: ${MAINNET_EXPLORER_TX}${state.txs.sweepBurner}`);
      return;
    }
    throw new Error(`Burner ${owner.publicKey()} is not active on Mainnet.`);
  }
  const horizon = new sdk.Horizon.Server(MAINNET_HORIZON_URL);
  const feeStroops = 10_000n;
  let sweepMethod = 'accountMerge';
  let sweptAmountXlm = status.xlmBalance;
  let remainingReserveXlm = '0.0000000';

  if (hasMemoFlag) {
    sweepMethod = 'payment_with_memo';
    const baseReserve = await getHorizonBaseReserveStroops();
    const reserveEntries = BigInt(Math.max(2, 2 + status.subentryCount + status.numSponsoring - status.numSponsored));
    const minBalanceStroops = reserveEntries * baseReserve;
    const balanceStroops = parseXlmToStroops(status.xlmBalance);
    const sendStroops = balanceStroops - minBalanceStroops - status.sellingLiabilitiesStroops - feeStroops;
    if (sendStroops <= 0n) {
      throw new Error(
        `Balance ${status.xlmBalance} XLM cannot cover minimum reserve (${formatStroopsToXlm(minBalanceStroops)} XLM), ` +
        `liabilities (${formatStroopsToXlm(status.sellingLiabilitiesStroops)} XLM), and fee (${formatStroopsToXlm(feeStroops)} XLM).`,
      );
    }
    sweptAmountXlm = formatStroopsToXlm(sendStroops);
    remainingReserveXlm = formatStroopsToXlm(balanceStroops - sendStroops - feeStroops);
  }

  const hash = await submitCheckpointedClassicStep(state, statePath, horizon, 'sweepBurner', [owner], (acc) => {
    const builder = new sdk.TransactionBuilder(acc, {
      fee: String(feeStroops),
      networkPassphrase: sdk.Networks.PUBLIC,
    });
    if (hasMemoFlag) {
      builder.addMemo(sdk.Memo.text(memoText));
      builder.addOperation(sdk.Operation.payment({
        destination,
        asset: sdk.Asset.native(),
        amount: sweptAmountXlm,
      }));
    } else {
      builder.addOperation(sdk.Operation.accountMerge({ destination }));
    }
    return builder.setTimeout(120).build();
  });
  console.log(
    `Swept ${sweptAmountXlm} XLM via ${sweepMethod} to ${destination} ` +
    `(remaining burner reserve ~${remainingReserveXlm} XLM): ${MAINNET_EXPLORER_TX}${hash}`,
  );
}

async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--init') || argv.length === 0) {
    const info = initMainnetEnv();
    const status = await getHorizonAccountStatus(info.owner.publicKey()).catch(() => ({
      exists: false, xlmBalance: 'unknown (offline)',
    }));
    const ownerPub = info.owner.publicKey();
    console.log(JSON.stringify({
      ok: true,
      mode: 'init',
      createdNewKeys: info.createdNew,
      envFile: '.env.mainnet (gitignored, mode 0600)',
      burnerOwnerAddress: ownerPub,
      zeroBalanceAgentAddress: info.agent.publicKey(),
      accountActivatedOnMainnet: Boolean(status.exists),
      currentMainnetBalanceXLM: status.xlmBalance,
      recommendedDepositXLM: '5',
      memoRequiredToFundBurner: false,
      sep0007PayUri: `web+stellar:pay?destination=${ownerPub}&amount=5`,
      horizonAccountUrl: `${MAINNET_HORIZON_URL}/accounts/${ownerPub}`,
      fundingTroubleshooting: [
        '1. Send ~5 XLM to burnerOwnerAddress (starts with G...), NOT to a C... contract vault address (exchanges cannot withdraw directly to C... contracts).',
        '2. Choose network: Stellar Lumens (XLM) — NOT BSC/BEP20 or EVM chains.',
        '3. Leave Memo EMPTY (check "No Memo" if withdrawing from Binance/OKX/Bybit).',
        '4. Because this is a fresh 0-XLM G... address, send at least 2-5 XLM in one transfer so the sender activates the Stellar base reserve.',
      ],
      nextCommand: 'APG_CONFIRM_MAINNET=YES_SPEND_REAL_XLM npm run mainnet:proof',
    }, null, 2));
    return;
  }
  if (argv.includes('--run')) {
    await runMainnetProof();
    return;
  }
  if (argv.includes('--sweep')) {
    await sweepBurner(argv);
    return;
  }
  throw new Error('Usage: node scripts/mainnet-micro-proof.mjs [--init | --run | --sweep --to G... [--memo TEXT]]');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`Mainnet micro-proof error: ${err.message || err}`);
    process.exitCode = 1;
  });
}
