// Soroban allowance-guard integration (Stellar testnet only).
// v4: vault is invoice-only — direct `spend` is rejected on-chain;
// funds move only by paying a merchant invoice that references an
// owner-registered buyer mandate (merchant+purpose+max+expiry).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as StellarSdk from '@stellar/stellar-sdk';

export const RPC_URL = 'https://soroban-testnet.stellar.org';
export const rpc = new StellarSdk.rpc.Server(RPC_URL, { timeout: 30_000 }); // one silent request must not hang a shop
export const NATIVE_SAC = StellarSdk.Asset.native().contractId(StellarSdk.Networks.TESTNET);
export const EXPLORER_CONTRACT = 'https://stellar.expert/explorer/testnet/contract/';

const STROOPS = 10_000_000n;
/** Parse a decimal ledger amount without rounding. Invalid amounts return null. */
export function parseExactStroops(amount) {
  if (!['string', 'number', 'bigint'].includes(typeof amount)) return null;
  let decimal = String(amount).trim();
  // JSON numbers stringify in exponent form below 0.000001.
  const smallNumber = typeof amount === 'number' && /^(\d)(?:\.(\d+))?e-([67])$/.exec(decimal);
  if (smallNumber) {
    const [, whole, fraction = '', exponent] = smallNumber;
    decimal = `0.${'0'.repeat(Number(exponent) - 1)}${whole}${fraction}`;
  }
  if (!/^\d+(?:\.\d{1,7})?$/.test(decimal)) return null;
  const [whole, fraction = ''] = decimal.split('.');
  return BigInt(whole) * STROOPS + BigInt(fraction.padEnd(7, '0'));
}

/** Match Horizon's asset metadata to the configured Testnet SAC. */
export function matchesTokenSac(change, tokenSac) {
  if (change.asset_type === 'native') return tokenSac === NATIVE_SAC;
  if (!['credit_alphanum4', 'credit_alphanum12'].includes(change.asset_type)) return false;
  try {
    const asset = new StellarSdk.Asset(change.asset_code ?? change.code, change.asset_issuer ?? change.issuer);
    return asset.getAssetType() === change.asset_type
      && asset.contractId(StellarSdk.Networks.TESTNET) === tokenSac;
  } catch {
    return false;
  }
}

export function toStroops(xlm) {
  if (typeof xlm === 'bigint') return xlm * STROOPS;
  const s = String(xlm ?? '').trim();
  if (/^\d+(?:\.\d{1,7})?$/.test(s)) {
    const [whole, frac = ''] = s.split('.');
    return BigInt(whole) * STROOPS + BigInt(frac.padEnd(7, '0'));
  }
  return BigInt(Math.round(Number(xlm) * 1e7));
}
export const fromStroops = (v) => Number(BigInt(v)) / 1e7;

const CONTRACT_ERRORS = {
  1: 'AlreadyInitialized', 2: 'NotInitialized', 3: 'Paused',
  4: 'InvalidAmount', 5: 'MerchantNotAllowed', 6: 'PerTxCapExceeded',
  7: 'DailyCapExceeded', 8: 'InsufficientBalance', 9: 'MerchantCapExceeded',
  10: 'InvoiceAlreadyUsed', 11: 'InvoiceExpired', 12: 'InvoiceMismatch',
  13: 'InvoiceAlreadyRegistered', 14: 'InvoiceNotFound',
  15: 'MandateNotFound', 16: 'MandateMismatch', 17: 'MandateExpired',
  18: 'MandateExceeded', 19: 'MandateRevoked', 20: 'MandateAlreadyRegistered',
  21: 'InvoiceOnlyMode', 22: 'InvoiceUnpaid', 23: 'InvoiceAlreadyRefunded',
  24: 'AgentSignerNotSet', 25: 'UnsupportedAuthContext', 26: 'InvoiceCancelled',
  27: 'UnauthorizedCancel',
};

export function loadDeployment() {
  const candidates = [
    path.resolve(process.cwd(), 'deployment.json'),
    fileURLToPath(new URL('../deployment.json', import.meta.url)),
  ];
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
  }
  return null;
}

function buildTx(sourceAccount, operation, memo) {
  const b = new StellarSdk.TransactionBuilder(sourceAccount, {
    fee: '1000000', // simulation adjusts the resource fee on prepare
    networkPassphrase: StellarSdk.Networks.TESTNET,
  }).addOperation(operation).setTimeout(120);
  if (memo) b.addMemo(StellarSdk.Memo.text(String(memo).slice(0, 28)));
  return b.build();
}

async function simulate(sourcePub, operation, memo) {
  const account = await rpc.getAccount(sourcePub);
  const tx = buildTx(account, operation, memo);
  const sim = await rpc.simulateTransaction(tx);
  return { tx, sim };
}

function parseContractError(sim) {
  const text = typeof sim === 'string' ? sim : String(sim?.error ?? '');
  const m = text.match(/Error\(Contract, #(\d+)\)/);
  if (m) return CONTRACT_ERRORS[Number(m[1])] || `ContractError#${m[1]}`;
  return null;
}

const xdrType = (v) => (typeof v?.switch === 'function' ? v.switch().name : v?.type);
const xdrField = (obj, k) => (typeof obj?.[k] === 'function' ? obj[k]() : obj?.[k]);
const scValBool = (v) => (xdrType(v) === 'scvBool' ? xdrField(v, 'b') : undefined);

/** Recover the contract rejection masked by the host's Auth/InvalidAction. */
export function parseCheckAuthError(sim) {
  const direct = parseContractError(sim);
  if (direct) return direct;
  for (const raw of sim?.events ?? []) {
    try {
      const diagnostic = typeof raw === 'string'
        ? StellarSdk.xdr.DiagnosticEvent.fromXDR(raw, 'base64')
        : raw;
      const event = xdrField(diagnostic, 'event');
      if (xdrField(event, 'type')?.name !== 'diagnostic') continue;
      const body = xdrField(xdrField(event, 'body'), 'v0');
      const data = xdrField(body, 'data');
      const topics = xdrField(body, 'topics') ?? [];
      const values = [...topics, ...(xdrType(data) === 'scvVec' ? (xdrField(data, 'vec') ?? []) : [data])];
      for (const value of values) {
        if (xdrType(value) !== 'scvError') continue;
        const error = xdrField(value, 'error');
        if (xdrType(error) !== 'sceContract') continue;
        const code = xdrField(error, 'contractCode');
        return CONTRACT_ERRORS[code] || `ContractError#${code}`;
      }
    } catch {
      // Ignore malformed diagnostics and continue looking for a contract error.
    }
  }
  return null;
}

/** Read get_state() from chain (simulation only, no fee, no signing). */
export async function readContractState(contractId, sourcePub) {
  const contract = new StellarSdk.Contract(contractId);
  const { sim } = await simulate(sourcePub, contract.call('get_state'));
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    throw new Error(`get_state simulation failed: ${parseContractError(sim) || sim.error}`);
  }
  const raw = StellarSdk.scValToNative(sim.result.retval);
  let latestLedgerSeq = Number.isSafeInteger(sim?.latestLedger) && sim.latestLedger > 0
    ? sim.latestLedger
    : null;
  if (latestLedgerSeq === null) {
    try { latestLedgerSeq = (await rpc.getLatestLedger()).sequence; } catch {}
  }
  return {
    latestLedger: latestLedgerSeq,
    contractId,
    owner: raw.owner,
    agent: raw.agent,
    token: raw.token,
    perTxCapXLM: fromStroops(raw.per_tx_cap),
    dailyCapXLM: fromStroops(raw.daily_cap),
    spentTodayXLM: fromStroops(raw.spent_today),
    remainingTodayXLM: fromStroops(raw.remaining_today),
    balanceXLM: fromStroops(raw.balance),
    paused: raw.paused,
    invoiceOnly: raw.invoice_only ?? null,
    explorer: EXPLORER_CONTRACT + contractId,
  };
}

/**
 * Agent calls spend(merchant, amount) on-chain.
 * Returns { ok:true, txHash, remainingTodayXLM } or
 * { ok:false, blockedBy:'contract', error } when the contract rejects
 * during simulation (nothing is signed or submitted in that case).
 */
export async function contractSpend({ contractId, agentKeypair, merchant, amountXLM, memo }) {
  const contract = new StellarSdk.Contract(contractId);
  const op = contract.call(
    'spend',
    StellarSdk.nativeToScVal(merchant, { type: 'address' }),
    StellarSdk.nativeToScVal(toStroops(amountXLM), { type: 'i128' }),
  );
  const { tx, sim } = await simulate(agentKeypair.publicKey(), op, memo);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    return { ok: false, blockedBy: 'soroban-contract', error: parseCheckAuthError(sim) || 'SimulationError' };
  }
  const prepared = StellarSdk.rpc.assembleTransaction(tx, sim).build();
  prepared.sign(agentKeypair);
  const sent = await rpc.sendTransaction(prepared);
  if (sent.status === 'ERROR') {
    return { ok: false, blockedBy: 'soroban-contract', error: JSON.stringify(sent.errorResult || sent) };
  }
  let result = await rpc.getTransaction(sent.hash);
  for (let i = 0; i < 30 && result.status === 'NOT_FOUND'; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    result = await rpc.getTransaction(sent.hash);
  }
  if (result.status !== 'SUCCESS') {
    return { ok: false, blockedBy: 'soroban-contract', error: `tx ${result.status}`, txHash: sent.hash };
  }
  const remaining = result.returnValue ? fromStroops(StellarSdk.scValToNative(result.returnValue)) : null;
  return { ok: true, txHash: sent.hash, remainingTodayXLM: remaining };
}

/** Generic owner/agent contract call used by the deploy script. */
export async function invokeContract({ contractId, method, args = [], signer }) {
  const contract = new StellarSdk.Contract(contractId);
  const op = contract.call(method, ...args);
  const { tx, sim } = await simulate(signer.publicKey(), op);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    throw new Error(`${method} simulation failed: ${parseContractError(sim) || sim.error}`);
  }
  return submitContractCall(tx, sim, signer, method);
}

async function submitContractCall(tx, sim, signer, method, onPending) {
  const prepared = StellarSdk.rpc.assembleTransaction(tx, sim).build();
  prepared.sign(signer);
  onPending?.(Number(prepared.timeBounds.maxTime));
  const sent = await rpc.sendTransaction(prepared);
  if (sent.status === 'ERROR' || (method === 'register_invoice' && sent.status === 'TRY_AGAIN_LATER')) {
    onPending?.(0);
    throw new Error(`${method} send failed: ${JSON.stringify(sent.errorResult || sent)}`);
  }
  let result = await rpc.getTransaction(sent.hash);
  for (let i = 0; i < 30 && result.status === 'NOT_FOUND'; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    result = await rpc.getTransaction(sent.hash);
  }
  if (result.status === 'SUCCESS' || result.status === 'FAILED') onPending?.(0);
  if (result.status !== 'SUCCESS') throw new Error(`${method} tx ${result.status} ${sent.hash}`);
  return { txHash: sent.hash, returnValue: result.returnValue };
}

export const addr = (a) => StellarSdk.nativeToScVal(a, { type: 'address' });
export const i128 = (xlm) => StellarSdk.nativeToScVal(toStroops(xlm), { type: 'i128' });

/** Per-merchant sub-cap views (contract v2). Simulation only. */
export async function readMerchantCap(contractId, sourcePub, merchant) {
  const contract = new StellarSdk.Contract(contractId);
  const arg = StellarSdk.nativeToScVal(merchant, { type: 'address' });
  const capSim = (await simulate(sourcePub, contract.call('get_merchant_cap', arg))).sim;
  const spentSim = (await simulate(sourcePub, contract.call('get_merchant_spent_today', arg))).sim;
  if (StellarSdk.rpc.Api.isSimulationError(capSim) || StellarSdk.rpc.Api.isSimulationError(spentSim)) {
    return { merchant, subCapXLM: null, spentTodayXLM: null, note: 'contract v1 (no per-merchant sub-cap)' };
  }
  return {
    merchant,
    subCapXLM: fromStroops(StellarSdk.scValToNative(capSim.result.retval)),
    spentTodayXLM: fromStroops(StellarSdk.scValToNative(spentSim.result.retval)),
  };
}

/** Latest ledger sequence from Soroban RPC (for invoice expiry). */
export async function latestLedger() {
  const r = await rpc.getLatestLedger();
  return r.sequence;
}

const bytes32 = (hex) => StellarSdk.nativeToScVal(Buffer.from(hex, 'hex'), { type: 'bytes' });

/** Cancel a single unpaid invoice as the owner or the invoice merchant. */
export async function cancelInvoice({ contractId, callerKeypair, invoiceId }) {
  const caller = callerKeypair.publicKey();
  const contract = new StellarSdk.Contract(contractId);
  const op = contract.call('cancel_invoice', addr(caller), bytes32(invoiceId));
  const { tx, sim } = await simulate(caller, op);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    return { ok: false, blockedBy: 'soroban-contract', error: parseCheckAuthError(sim) || 'SimulationError' };
  }
  const { txHash } = await submitContractCall(tx, sim, callerKeypair, 'cancel_invoice');
  return { ok: true, txHash };
}

/** Read the invoice's cancellation flag without signing or submitting. */
export async function isInvoiceCancelled(contractId, sourcePub, invoiceId) {
  const contract = new StellarSdk.Contract(contractId);
  const { sim } = await simulate(sourcePub, contract.call('is_cancelled', bytes32(invoiceId)));
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    throw new Error(`is_cancelled simulation failed: ${parseContractError(sim) || sim.error}`);
  }
  const flag = scValBool(sim.result?.retval);
  if (typeof flag !== 'boolean') throw new Error('Invalid is_cancelled return value');
  return flag;
}

export function classifyVaultRefundError(err, stage, rawDiagnostic = '') {
  const msg = String(err?.message || err || '');
  const full = `${msg} ${String(rawDiagnostic || '')}`;
  const out = new Error(msg);

  // Stage 1 (`is_refunded`): missing view export or wrong return type means pre-refund vault WASM.
  if (stage === 'is_refunded_type') {
    out.code = 'UNSUPPORTED_VAULT_VERSION';
    out.message = 'Vault contract predates refund_invoice support. Redeploy an updated vault or refund manually with verified transaction evidence.';
    return out;
  }
  if (
    stage === 'is_refunded' &&
    /WasmVm.*MissingValue|WasmVm.*InvalidAction|function.*not found|does not exist/i.test(full)
  ) {
    out.code = 'UNSUPPORTED_VAULT_VERSION';
    out.message = 'Vault contract predates refund_invoice support. Redeploy an updated vault or refund manually with verified transaction evidence.';
    return out;
  }

  // Stage 2 (`refund_invoice`): is_refunded already succeeded, so ABI exists.
  // AllowanceGuard::refund_invoice can emit #2, #14, #22, #23, #26. Any #10 (or
  // balance diagnostic, including SAC #10 BalanceError / #14 reserve error) is
  // the token contract reporting insufficient merchant funds!
  if (
    /balance is not sufficient|insufficient|underfunded/i.test(full) ||
    (stage === 'refund_invoice' && (/\bInvoiceAlreadyUsed\b|Error\(Contract, #10\)/.test(full)))
  ) {
    out.code = 'MERCHANT_INSUFFICIENT_FUNDS';
    out.message = 'Merchant account lacks sufficient balance to transfer the refund back to the vault.';
    return out;
  }

  if (
    stage === 'refund_invoice' &&
    (/InvoiceUnpaid|InvoiceNotFound|InvoiceCancelled|NotInitialized|Error\(Contract, #(?:2|14|22|26)\)|Error\((?:Auth|Context),\s*InvalidAction\)/i.test(full))
  ) {
    out.code = 'CONTRACT_REJECTED';
    out.message = `Vault rejected refund (${msg}).`;
    return out;
  }

  out.code = 'RPC_TRANSIENT';
  return out;
}

export async function refundInvoice(contractId, merchant, invoiceId, opts = {}) {
  const args = [bytes32(invoiceId)];
  const contract = new StellarSdk.Contract(contractId);
  let sim;
  try {
    ({ sim } = await simulate(merchant.publicKey(), contract.call('is_refunded', ...args)));
  } catch (rpcErr) {
    throw classifyVaultRefundError(rpcErr, 'is_refunded_rpc');
  }
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    const raw = JSON.stringify(sim?.error || sim || '');
    throw classifyVaultRefundError(parseContractError(sim) || sim.error || 'is_refunded simulation failed', 'is_refunded', raw);
  }
  const alreadyRefunded = scValBool(sim.result?.retval);
  if (typeof alreadyRefunded !== 'boolean') {
    throw classifyVaultRefundError('Refund status unavailable. Check the vault version and RPC.', 'is_refunded_type');
  }
  if (alreadyRefunded) return { confirmed: true, txHash: null };

  // Pre-simulate refund_invoice directly so raw SAC vs vault diagnostics are preserved before mapping #10/#14.
  let refundSim;
  let refundTx;
  try {
    ({ tx: refundTx, sim: refundSim } = await simulate(merchant.publicKey(), contract.call('refund_invoice', ...args)));
  } catch (rpcErr) {
    throw classifyVaultRefundError(rpcErr, 'refund_invoice_rpc');
  }
  if (StellarSdk.rpc.Api.isSimulationError(refundSim)) {
    const raw = JSON.stringify(refundSim?.error || refundSim?.events || refundSim || '');
    if (/Error\(Contract, #23\)/.test(raw)) {
      return { confirmed: true, txHash: null };
    }
    throw classifyVaultRefundError(refundSim.error || 'refund_invoice simulation failed', 'refund_invoice', raw);
  }

  const prepared = StellarSdk.rpc.assembleTransaction(refundTx, refundSim).build();
  prepared.sign(merchant);
  const preparedHash = Buffer.from(prepared.hash()).toString('hex');
  // Persist the signed envelope's hash before the RPC can accept it.
  await opts?.beforeSubmit?.(preparedHash);

  try {
    const sent = await rpc.sendTransaction(prepared);
    if (sent.status === 'ERROR') {
      throw new Error(`refund_invoice send failed: ${JSON.stringify(sent.errorResult || sent)}`);
    }
    let result = await rpc.getTransaction(sent.hash);
    for (let i = 0; i < 30 && result.status === 'NOT_FOUND'; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      result = await rpc.getTransaction(sent.hash);
    }
    if (result.status !== 'SUCCESS') {
      throw new Error(`refund_invoice tx ${result.status} ${sent.hash}`);
    }
    return { confirmed: true, txHash: sent.hash };
  } catch (err) {
    const raw = String(err?.message || err || '');
    if (/InvoiceAlreadyRefunded|Error\(Contract, #23\)/.test(raw)) {
      return { confirmed: true, txHash: null };
    }
    throw classifyVaultRefundError(err, 'refund_invoice', raw);
  }
}

/**
 * Owner (buyer) registers an on-chain purchase mandate: merchant +
 * purpose hash + max total amount + expiry. Only invoices matching
 * this mandate can ever be paid. Owner signs (deploy/owner scripts).
 * Returns { mandateId (hex), txHash }.
 */
export async function registerMandate({ contractId, ownerKeypair, merchant, purposeHashHex, maxAmount, expiryLedger, nonce }) {
  const args = [
    addr(merchant), bytes32(purposeHashHex), i128(maxAmount),
    StellarSdk.nativeToScVal(expiryLedger, { type: 'u32' }),
    StellarSdk.nativeToScVal(BigInt(nonce), { type: 'u64' }),
  ];
  const { txHash, returnValue } = await invokeContract({
    contractId, method: 'register_mandate', args, signer: ownerKeypair,
  });
  return { mandateId: Buffer.from(StellarSdk.scValToNative(returnValue)).toString('hex'), txHash };
}

/** Read a mandate (simulation only). Returns null if unknown id. */
export async function readMandate(contractId, sourcePub, mandateIdHex) {
  const contract = new StellarSdk.Contract(contractId);
  const { sim } = await simulate(sourcePub, contract.call('get_mandate', bytes32(mandateIdHex)));
  if (StellarSdk.rpc.Api.isSimulationError(sim)) throw new Error(`get_mandate failed: ${parseContractError(sim) || sim.error}`);
  const raw = StellarSdk.scValToNative(sim.result.retval);
  if (!raw) return null;
  let latestLedgerSeq = Number.isSafeInteger(sim?.latestLedger) && sim.latestLedger > 0
    ? sim.latestLedger
    : null;
  if (latestLedgerSeq === null) {
    try { latestLedgerSeq = (await rpc.getLatestLedger()).sequence; } catch {}
  }
  return {
    mandateId: mandateIdHex, merchant: raw.merchant, latestLedger: latestLedgerSeq,
    purposeHashHex: Buffer.from(raw.purpose_hash).toString('hex'),
    maxAmount: fromStroops(raw.max_amount), spent: fromStroops(raw.spent),
    remaining: fromStroops(raw.max_amount - raw.spent),
    expiryLedger: raw.expiry_ledger, revoked: raw.revoked,
  };
}

/**
 * Merchant registers an intent-bound invoice against a buyer mandate
 * (merchant signs). Returns { ok:true, invoiceId, txHash } or
 * { ok:false, error } when the contract rejects at simulation
 * (e.g. MandateMismatch for an invented purpose — nothing submitted).
 */
export async function registerInvoice({ contractId, merchantKeypair, amount, purposeHashHex, expiryLedger, nonce, mandateId, onPending }) {
  onPending?.(0);
  const args = [
    addr(merchantKeypair.publicKey()), i128(amount), bytes32(purposeHashHex),
    StellarSdk.nativeToScVal(expiryLedger, { type: 'u32' }),
    StellarSdk.nativeToScVal(BigInt(nonce), { type: 'u64' }),
    bytes32(mandateId),
  ];
  const contract = new StellarSdk.Contract(contractId);
  const op = contract.call('register_invoice', ...args);
  const { tx, sim } = await simulate(merchantKeypair.publicKey(), op);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    return { ok: false, blockedBy: 'soroban-contract', error: parseCheckAuthError(sim) || 'SimulationError' };
  }
  const { txHash, returnValue } = await submitContractCall(tx, sim, merchantKeypair, 'register_invoice', onPending);
  const id = StellarSdk.scValToNative(returnValue);
  return { ok: true, invoiceId: Buffer.from(id).toString('hex'), txHash };
}

/** Read an invoice from the vault (simulation only). Returns null when it does not exist. */
export async function readInvoice(contractId, sourcePub, invoiceIdHex) {
  const { sim } = await simulate(sourcePub, new StellarSdk.Contract(contractId).call('get_invoice', bytes32(invoiceIdHex)));
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    throw new Error(`get_invoice simulation failed: ${parseContractError(sim) || 'SimulationError'}`);
  }
  return StellarSdk.scValToNative(sim.result.retval) ?? null;
}

/**
 * Agent pays a registered invoice. Same result shape as contractSpend;
 * replay / tampered amount / expired invoice come back as
 * { ok:false, error:'InvoiceAlreadyUsed' | 'InvoiceMismatch' | ... }
 * rejected by the contract during simulation (nothing submitted).
 */
export async function spendInvoice({ contractId, agentKeypair, invoiceId, merchant, amount, beforeSubmit, onDefinitiveReject }) {
  const contract = new StellarSdk.Contract(contractId);
  const op = contract.call(
    'spend_invoice',
    StellarSdk.nativeToScVal(Buffer.from(invoiceId, 'hex'), { type: 'bytes' }),
    addr(merchant),
    i128(amount),
  );
  const { tx, sim } = await simulate(agentKeypair.publicKey(), op);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    return { ok: false, blockedBy: 'soroban-contract', error: parseCheckAuthError(sim) || 'SimulationError' };
  }
  const prepared = StellarSdk.rpc.assembleTransaction(tx, sim).build();
  prepared.sign(agentKeypair);
  const preparedHash = Buffer.from(prepared.hash()).toString('hex');
  const maxTime = Number(prepared.timeBounds?.maxTime) || (Math.ceil(Date.now() / 1000) + 120);
  beforeSubmit?.(preparedHash, { maxTime });
  const sent = await rpc.sendTransaction(prepared);
  if (sent.status === 'ERROR') {
    onDefinitiveReject?.(preparedHash, sent.errorResult || sent);
    return { ok: false, blockedBy: 'soroban-contract', error: JSON.stringify(sent.errorResult || sent) };
  }
  let result = await rpc.getTransaction(sent.hash);
  for (let i = 0; i < 30 && result.status === 'NOT_FOUND'; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    result = await rpc.getTransaction(sent.hash);
  }
  if (result.status === 'FAILED') {
    onDefinitiveReject?.(sent.hash, result);
    return { ok: false, blockedBy: 'soroban-contract', error: 'tx FAILED', txHash: null };
  }
  if (result.status !== 'SUCCESS') {
    return { ok: false, blockedBy: 'soroban-contract', error: `tx ${result.status}`, txHash: sent.hash };
  }
  const remaining = result.returnValue ? fromStroops(StellarSdk.scValToNative(result.returnValue)) : null;
  return { ok: true, txHash: sent.hash, remainingTodayXLM: remaining };
}
