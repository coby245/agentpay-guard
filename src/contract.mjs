// Soroban allowance-guard integration (Stellar testnet only).
// v4: vault is invoice-only — direct `spend` is rejected on-chain;
// funds move only by paying a merchant invoice that references an
// owner-registered buyer mandate (merchant+purpose+max+expiry).
import fs from 'node:fs';
import path from 'node:path';
import * as StellarSdk from '@stellar/stellar-sdk';

export const RPC_URL = 'https://soroban-testnet.stellar.org';
export const rpc = new StellarSdk.rpc.Server(RPC_URL);
export const NATIVE_SAC = StellarSdk.Asset.native().contractId(StellarSdk.Networks.TESTNET);
export const EXPLORER_CONTRACT = 'https://stellar.expert/explorer/testnet/contract/';

const STROOPS = 10_000_000n;
export const toStroops = (xlm) => BigInt(Math.round(Number(xlm) * 1e7));
export const fromStroops = (v) => Number(BigInt(v)) / 1e7;

const CONTRACT_ERRORS = {
  1: 'AlreadyInitialized', 2: 'NotInitialized', 3: 'Paused',
  4: 'InvalidAmount', 5: 'MerchantNotAllowed', 6: 'PerTxCapExceeded',
  7: 'DailyCapExceeded', 8: 'InsufficientBalance', 9: 'MerchantCapExceeded',
  10: 'InvoiceAlreadyUsed', 11: 'InvoiceExpired', 12: 'InvoiceMismatch',
  13: 'InvoiceAlreadyRegistered', 14: 'InvoiceNotFound',
  15: 'MandateNotFound', 16: 'MandateMismatch', 17: 'MandateExpired',
  18: 'MandateExceeded', 19: 'MandateRevoked', 20: 'MandateAlreadyRegistered',
  21: 'InvoiceOnlyMode',
};

export function loadDeployment() {
  const p = path.resolve(process.cwd(), 'deployment.json');
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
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
  const text = JSON.stringify(sim?.error || sim || '');
  const m = text.match(/Error\(Contract, #(\d+)\)/);
  if (m) return CONTRACT_ERRORS[Number(m[1])] || `ContractError#${m[1]}`;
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
  let latestLedgerSeq = null;
  try { latestLedgerSeq = (await rpc.getLatestLedger()).sequence; } catch {}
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
    return { ok: false, blockedBy: 'soroban-contract', error: parseContractError(sim) || 'SimulationError' };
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
  const prepared = StellarSdk.rpc.assembleTransaction(tx, sim).build();
  prepared.sign(signer);
  const sent = await rpc.sendTransaction(prepared);
  if (sent.status === 'ERROR') throw new Error(`${method} send failed: ${JSON.stringify(sent.errorResult || sent)}`);
  let result = await rpc.getTransaction(sent.hash);
  for (let i = 0; i < 30 && result.status === 'NOT_FOUND'; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    result = await rpc.getTransaction(sent.hash);
  }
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
  let latestLedgerSeq = null;
  try { latestLedgerSeq = (await rpc.getLatestLedger()).sequence; } catch {}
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
export async function registerInvoice({ contractId, merchantKeypair, amount, purposeHashHex, expiryLedger, nonce, mandateId }) {
  const args = [
    addr(merchantKeypair.publicKey()), i128(amount), bytes32(purposeHashHex),
    StellarSdk.nativeToScVal(expiryLedger, { type: 'u32' }),
    StellarSdk.nativeToScVal(BigInt(nonce), { type: 'u64' }),
    bytes32(mandateId),
  ];
  const contract = new StellarSdk.Contract(contractId);
  const op = contract.call('register_invoice', ...args);
  const { sim } = await simulate(merchantKeypair.publicKey(), op);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    return { ok: false, blockedBy: 'soroban-contract', error: parseContractError(sim) || 'SimulationError' };
  }
  const { txHash, returnValue } = await invokeContract({
    contractId, method: 'register_invoice', args, signer: merchantKeypair,
  });
  const id = StellarSdk.scValToNative(returnValue);
  return { ok: true, invoiceId: Buffer.from(id).toString('hex'), txHash };
}

/**
 * Agent pays a registered invoice. Same result shape as contractSpend;
 * replay / tampered amount / expired invoice come back as
 * { ok:false, error:'InvoiceAlreadyUsed' | 'InvoiceMismatch' | ... }
 * rejected by the contract during simulation (nothing submitted).
 */
export async function spendInvoice({ contractId, agentKeypair, invoiceId, merchant, amount }) {
  const contract = new StellarSdk.Contract(contractId);
  const op = contract.call(
    'spend_invoice',
    StellarSdk.nativeToScVal(Buffer.from(invoiceId, 'hex'), { type: 'bytes' }),
    addr(merchant),
    i128(amount),
  );
  const { tx, sim } = await simulate(agentKeypair.publicKey(), op);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    return { ok: false, blockedBy: 'soroban-contract', error: parseContractError(sim) || 'SimulationError' };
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
