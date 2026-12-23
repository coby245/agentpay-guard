import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  Account, Address, Asset, BASE_FEE, Contract, Networks, scValToNative, StrKey,
  TransactionBuilder, xdr,
} from '@stellar/stellar-sdk';
import { computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';
import { flagshipProofs } from '../live/compare.mjs';

const DEFAULT_EVIDENCE = new URL('../docs/evidence-v64-flagship.json', import.meta.url);
const LOCAL_WASM = new URL('../contracts/allowance-guard.wasm', import.meta.url);
const V63_SCHEMA = 'agentpay-guard/evidence-v63-flagship@1';
const V64_SCHEMA = 'agentpay-guard/evidence-v64-flagship@1';
const V63_WASM = { sha256: '606dc7d965d04d107312b8e1c569d1aa6ea431c9f01c4e6477c5eccc5f415689', bytes: 26_814 };
const RPC_URL = 'https://soroban-testnet.stellar.org';
const HORIZON_URL = 'https://horizon-testnet.stellar.org';
const TIMEOUT_MS = 10_000;
const RETRY_DELAYS_MS = [1_000, 3_000];
const RETRY_STATUSES = new Set([429, 502, 503, 504]);
const SECRET_PATTERN = /S[A-Z2-7]{55}/;
const REQUIRED_TXS = [
  'registerMandate', 'spendKeptInvoice', 'merchantRefundInvoice', 'x402SmartAccountTransfer',
];
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isHash = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);
const isLedger = (value) => Number.isInteger(value) && value > 0 && value <= 0xffffffff;
const decimalXlm = (value) => value === 0.0000001 ? '0.0000001' : String(value);
const isAmount = (value) => typeof value === 'number' && /^\d+(\.\d{1,7})?$/.test(decimalXlm(value));
const sameHash = (left, right) => isHash(left) && isHash(right) && left.toLowerCase() === right.toLowerCase();

function toStroops(amount) {
  const [whole, fraction = ''] = decimalXlm(amount).split('.');
  return BigInt(whole + fraction.padEnd(7, '0'));
}

// Checks the fields consumed by the auditor and their evidence cross-references.
export function validateEvidenceStructure(doc, expectedWasmSha) {
  if (SECRET_PATTERN.test(JSON.stringify(doc))) {
    return { ok: false, errors: ['Evidence contains a Stellar secret-key pattern.'] };
  }
  if (!isObject(doc)) return { ok: false, errors: ['Evidence must be a JSON object.'] };

  const errors = [];
  const check = (condition, message) => { if (!condition) errors.push(message); };
  const isV64 = doc.schema === V64_SCHEMA;
  check(isV64 || doc.schema === V63_SCHEMA, 'Unexpected evidence schema.');
  check(typeof doc.recordedAt === 'string' && Number.isFinite(Date.parse(doc.recordedAt)), 'Invalid recordedAt timestamp.');
  check(doc.network === Networks.TESTNET, 'Evidence must identify Stellar Testnet.');
  check(doc.rpcUrl === RPC_URL, 'rpcUrl must identify the official Stellar Testnet RPC.');
  check(doc.horizonUrl === HORIZON_URL, 'horizonUrl must identify the official Stellar Testnet Horizon.');
  check(isObject(doc.wasm) && isHash(doc.wasm.sha256), 'wasm.sha256 must be a 32-byte hex hash.');
  check(isHash(expectedWasmSha), 'Expected WASM SHA-256 must be a 32-byte hex hash.');
  if (doc.schema === V63_SCHEMA) {
    check(sameHash(doc.wasm?.sha256, V63_WASM.sha256) && doc.wasm?.bytes === V63_WASM.bytes,
      'Historical WASM must match the pinned v6.3 hash and size.');
  } else if (isHash(doc.wasm?.sha256) && isHash(expectedWasmSha)) {
    check(sameHash(doc.wasm.sha256, expectedWasmSha), 'wasm.sha256 differs from the local WASM SHA-256.');
    check(sameHash(doc.wasm.sha256, flagshipProofs.wasmSha256), 'wasm.sha256 must match the pinned v6.4 hash.');
  }
  check(Number.isSafeInteger(doc.wasm?.bytes) && doc.wasm.bytes > 0, 'wasm.bytes must be a positive safe integer.');

  const vault = isObject(doc.vault) ? doc.vault : {};
  for (const field of ['contractId', 'token']) {
    check(typeof vault[field] === 'string' && StrKey.isValidContract(vault[field]), `vault.${field} must be a valid contract ID.`);
  }
  for (const field of ['owner', 'agent', 'merchant', 'facilitator']) {
    check(typeof vault[field] === 'string' && StrKey.isValidEd25519PublicKey(vault[field]), `vault.${field} must be a valid Stellar public key.`);
  }
  check(isHash(vault.agentEd25519PubHex), 'vault.agentEd25519PubHex must be 32 bytes in hex.');
  for (const field of ['perTxCapXLM', 'dailyCapXLM', 'finalBalanceXLM', 'finalSpentTodayXLM']) {
    check(isAmount(vault[field]), `vault.${field} must be a nonnegative XLM amount with at most seven decimal places.`);
  }
  check(typeof vault.invoiceOnly === 'boolean', 'vault.invoiceOnly must be a boolean.');

  const mandate = isObject(doc.mandate) ? doc.mandate : {};
  check(isHash(mandate.mandateId), 'mandate.mandateId must be a 32-byte hex ID.');
  check(isHash(mandate.approvedHash), 'mandate.approvedHash must be a 32-byte hex hash.');
  check(isLedger(mandate.expiryLedger), 'mandate.expiryLedger must be a positive u32 ledger number.');
  for (const field of ['maxAmountXLM', 'finalGrossSpentXLM']) {
    check(isAmount(mandate[field]), `mandate.${field} must be a nonnegative XLM amount with at most seven decimal places.`);
  }
  const descriptor = mandate.descriptor;
  check(isObject(descriptor) && descriptor.version === 2 && descriptor.network === 'stellar:testnet'
    && descriptor.asset === vault.token && descriptor.merchant === vault.merchant
    && descriptor.expiryLedger === String(mandate.expiryLedger), 'mandate.descriptor does not match the recorded mandate and vault.');
  if (isObject(descriptor)) {
    try {
      check(sameHash(computePurchaseCommitment(descriptor), mandate?.approvedHash),
        'mandate.descriptor hash does not match mandate.approvedHash.');
    } catch {
      check(false, 'mandate.descriptor failed canonical v2 commitment hashing.');
    }
  }

  const comparison = doc.comparison;
  const cases = Array.isArray(comparison?.cases) ? comparison.cases : [];
  check(comparison?.signed === false && comparison.submitted === false && cases.length === 3,
    'comparison must record three unsigned, unsubmitted simulations.');
  for (const [name, verdict, changes] of [
    ['approved', 'ACCEPT', {}], ['query', 'MandateMismatch (#16)', { query: 'tier=pro' }],
    ['sku', 'MandateMismatch (#16)', { sku: `${descriptor?.sku}-pro` }],
  ]) {
    const matches = cases.filter((entry) => entry?.name === name);
    const [entry] = matches;
    check(matches.length === 1 && entry.verdict === verdict && isHash(entry.hash) && isLedger(entry.ledger),
      `comparison case ${name} has an invalid hash, ledger or verdict.`);
    if (name === 'approved') check(sameHash(entry?.hash, mandate.approvedHash), 'Approved comparison hash differs from the mandate hash.');
    if (name !== 'approved' && isObject(descriptor)) {
      try {
        check(sameHash(entry?.hash, computePurchaseCommitment({ ...descriptor, ...changes })),
          `Comparison case ${name} hash does not match its canonical commitment.`);
      } catch {
        check(false, `Comparison case ${name} failed canonical commitment hashing.`);
      }
    }
  }

  const invoices = isObject(doc.invoices) ? doc.invoices : {};
  const { kept, refunded, cancelled, x402SmartAccount } = invoices;
  const invoiceIds = [];
  for (const [name, invoice] of Object.entries({ kept, refunded, x402SmartAccount, ...(isV64 && { cancelled }) })) {
    check(isObject(invoice) && isHash(invoice.invoiceId), `invoices.${name}.invoiceId must be a 32-byte hex ID.`);
    check(isAmount(invoice?.amountXLM), `invoices.${name}.amountXLM must be a nonnegative XLM amount.`);
    if (isHash(invoice?.invoiceId)) invoiceIds.push(invoice.invoiceId.toLowerCase());
  }
  check(new Set(invoiceIds).size === invoiceIds.length, 'Invoice IDs must be distinct.');
  check(kept?.refunded === false && refunded?.refunded === true, 'Expected kept.refunded=false and refunded.refunded=true.');

  const txs = isObject(doc.txs) ? doc.txs : {};
  for (const name of REQUIRED_TXS) check(isHash(txs[name]), `txs.${name} must be a 32-byte hex transaction hash.`);
  check(Object.values(txs).every(isHash), 'All txs entries must be 32-byte hex transaction hashes.');
  const txHashes = Object.values(txs).filter(isHash).map((hash) => hash.toLowerCase());
  check(new Set(txHashes).size === txHashes.length, 'Transaction hashes must be distinct.');
  for (const [name, reference] of Object.entries({
    registerMandate: mandate.txHash,
    registerKeptInvoice: kept?.registerTxHash,
    spendKeptInvoice: kept?.spendTxHash,
    registerRefundInvoice: refunded?.registerTxHash,
    spendRefundInvoice: refunded?.spendTxHash,
    merchantRefundInvoice: refunded?.refundTxHash,
    registerX402Invoice: x402SmartAccount?.registerTxHash,
    x402SmartAccountTransfer: x402SmartAccount?.transferTxHash,
    ...(isV64 && {
      registerCancelInvoice: cancelled?.registerTxHash,
      ownerCancelInvoice: cancelled?.cancelTxHash,
      httpX402UsdcSmartAccountSettle: doc.httpX402UsdcVault?.settleTxHash,
    }),
  })) {
    check(sameHash(txs[name], reference), `txs.${name} must match its evidence cross-reference.`);
  }
  const unauthorized = refunded?.unauthorizedRefundAttempt;
  if (Object.hasOwn(txs, 'unauthorizedRefundAttempt') || unauthorized !== undefined) {
    check(isObject(unauthorized) && sameHash(txs.unauthorizedRefundAttempt, unauthorized.txHash),
      'txs.unauthorizedRefundAttempt must match its invoice cross-reference.');
    check(['FAILED', 'ERROR'].includes(unauthorized?.status), 'Unauthorized refund status must record a failure or submission error.');
  }
  if (isV64) {
    check(cancelled?.cancelled === true && cancelled.cancelledBy === vault.owner,
      'The cancelled invoice must record the owner and cancelled=true.');
    const usdc = doc.httpX402UsdcVault ?? {};
    check(StrKey.isValidContract(usdc.contractId) && usdc.contractId !== vault.contractId
      && usdc.settlePayer === usdc.contractId, 'The HTTP settlement payer must be the separate USDC vault.');
    const issuerValid = StrKey.isValidEd25519PublicKey(usdc.issuer);
    check(issuerValid && new Asset('USDC', usdc.issuer).contractId(Networks.TESTNET) === usdc.tokenSac,
      'The USDC SAC must match the recorded issuer.');
    const agentValid = StrKey.isValidEd25519PublicKey(usdc.zeroBalanceAgentPublicKey);
    check(agentValid && sameHash(Buffer.from(StrKey.decodeEd25519PublicKey(usdc.zeroBalanceAgentPublicKey)).toString('hex'),
      usdc.zeroBalanceAgentEd25519Hex) && usdc.zeroBalanceConfirmedBeforeAndAfter === true,
    'The zero-balance agent key and recorded signer must match.');
    check(isAmount(usdc.amountUSDC) && usdc.amountUSDC > 0, 'Invalid USDC settlement amount.');
    check(usdc.unpaidHttpStatus === 402 && usdc.paidHttpStatus === 200 && usdc.replayHttpStatus === 402,
      'Expected recorded HTTP checkout statuses 402, 200 and 402.');
  }
  return { ok: errors.length === 0, errors };
}

// Every request here is read-only, so a slow or overloaded endpoint is safe to ask again.
async function fetchWithTimeout(url, options) {
  for (const delay of RETRY_DELAYS_MS) {
    try {
      const result = await fetchOnce(url, options);
      if (!RETRY_STATUSES.has(result.status)) return result;
    } catch { /* retried below; the last attempt reports its own error */ }
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
  return fetchOnce(url, options);
}

async function fetchOnce(url, options) {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  try {
    const response = await fetch(url, { ...options, signal, redirect: 'error' });
    if (!response.ok) {
      await response.body?.cancel();
      return { status: response.status };
    }
    return { status: response.status, body: await response.json() };
  } catch (error) {
    if (signal.aborted) throw new Error(`Request timed out after ${TIMEOUT_MS} ms.`);
    throw error;
  }
}

async function rpcCall(method, params) {
  const { status, body } = await fetchWithTimeout(RPC_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (status !== 200) throw new Error(`RPC ${method}: HTTP ${status}.`);
  if (body?.error) throw new Error(`RPC ${method}: ${body.error.message || 'JSON-RPC error'}.`);
  if (body?.jsonrpc !== '2.0' || body.id !== 1 || !isObject(body.result)) {
    throw new Error(`RPC ${method}: invalid JSON-RPC response.`);
  }
  return body.result;
}

const xdrType = (v) => (typeof v?.switch === 'function' ? v.switch().name : v?.type);
const xdrField = (obj, k) => (typeof obj?.[k] === 'function' ? obj[k]() : obj?.[k]);
const xdrBytes = (v) => (v instanceof Uint8Array ? v : (v?.value instanceof Uint8Array ? v.value : Buffer.from(v)));

async function readExecutable(contractId, wasm, localWasm) {
  const address = Address.fromString(contractId).toScAddress();
  const persistentDurability = typeof xdr.ContractDataDurability.persistent === 'function'
    ? xdr.ContractDataDurability.persistent()
    : xdr.ContractDataDurability.persistent;
  const key = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: address,
    key: xdr.ScVal.scvLedgerKeyContractInstance(),
    durability: persistentDurability,
  })).toXDR('base64');
  const result = await rpcCall('getLedgerEntries', { keys: [key] });
  if (!isLedger(result.latestLedger)) throw new Error('RPC did not identify the ledger for the vault ContractData.');
  const entry = result.entries?.find((candidate) => candidate.key === key);
  if (!entry) throw new Error('RPC did not return the vault ContractData instance.');
  const data = xdrField(xdr.LedgerEntryData.fromXDR(entry.xdr, 'base64'), 'contractData');
  if (xdrField(data, 'contract').toXDR('base64') !== address.toXDR('base64')
    || xdrField(data, 'durability').name !== 'persistent' || xdrType(xdrField(data, 'key')) !== 'scvLedgerKeyContractInstance') {
    throw new Error('RPC ContractData does not identify the requested vault instance.');
  }
  const executable = xdrField(xdrField(xdrField(data, 'val'), 'instance'), 'executable');
  if (xdrType(executable) !== 'contractExecutableWasm') throw new Error('Vault executable is not WASM.');
  const wasmHashRaw = xdrField(executable, 'wasmHash');
  const actual = Buffer.from(xdrBytes(wasmHashRaw)).toString('hex');
  if (!sameHash(actual, wasm.sha256)) {
    return { ok: false, ledger: result.latestLedger, actual, expected: wasm.sha256 };
  }

  const codeKey = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({
    hash: wasmHashRaw,
  })).toXDR('base64');
  const codeResult = await rpcCall('getLedgerEntries', { keys: [codeKey] });
  const codeEntry = codeResult.entries?.find((candidate) => candidate.key === codeKey);
  if (!codeEntry || !isLedger(codeResult.latestLedger)) throw new Error('RPC did not return the WASM code entry and ledger.');
  const code = xdrField(xdr.LedgerEntryData.fromXDR(codeEntry.xdr, 'base64'), 'contractCode');
  const body = Buffer.from(xdrBytes(xdrField(code, 'code')));
  const codeHashHex = Buffer.from(xdrBytes(xdrField(code, 'hash'))).toString('hex');
  const sha256 = createHash('sha256').update(body).digest('hex');
  const bytesMatch = localWasm ? body.equals(localWasm) : undefined;
  return {
    ok: sameHash(codeHashHex, actual) && sameHash(sha256, actual)
      && body.length === wasm.bytes && bytesMatch !== false,
    ledger: result.latestLedger, codeLedger: codeResult.latestLedger,
    actual, expected: wasm.sha256, sha256, bytes: body.length, bytesMatch,
  };
}

async function checkTransaction(hash, expected) {
  const { status, body } = await fetchWithTimeout(`${HORIZON_URL}/transactions/${hash.toLowerCase()}`);
  if (status === 404 && expected === false) {
    const result = await rpcCall('getTransaction', { hash: hash.toLowerCase() });
    const { status: rpcStatus, ledger } = result;
    const identified = result.txHash === undefined || sameHash(result.txHash, hash);
    return {
      ok: identified && rpcStatus === 'FAILED' && isLedger(ledger), hash, horizonStatus: status, rpcStatus, ledger,
      ...(rpcStatus === 'NOT_FOUND' && { detail: 'Transaction absent from both services; rejection could not be verified.' }),
    };
  }
  return {
    ok: status === 200 && sameHash(body?.hash, hash) && body.successful === expected && isLedger(body.ledger),
    hash, horizonStatus: status, successful: body?.successful, expectedSuccessful: expected, ledger: body?.ledger,
  };
}

async function verifyInvocation(hash, verify) {
  const tx = await checkTransaction(hash, true);
  if (!tx.ok) return tx;
  const { status, body } = await fetchWithTimeout(`${HORIZON_URL}/transactions/${hash.toLowerCase()}/operations`);
  const records = body?._embedded?.records;
  if (status !== 200 || records?.length !== 1) return { ...tx, ok: false, detail: 'Expected one Horizon operation.' };
  const [op] = records;
  if (op.type !== 'invoke_host_function' || !Array.isArray(op.parameters)) {
    return { ...tx, ok: false, detail: 'Expected a contract invocation with arguments.' };
  }
  const args = op.parameters.map(({ value }) => scValToNative(xdr.ScVal.fromXDR(value, 'base64')));
  const ok = verify(args, op);
  return { ...tx, ok, ...(!ok && { detail: 'Invocation or asset movement differs from the evidence.' }) };
}

async function simulate(doc, method, id, contractId = doc.vault.contractId) {
  const args = id === undefined ? [] : [xdr.ScVal.scvBytes(Buffer.from(id, 'hex'))];
  // Simulation needs a source address but neither consumes nor validates a sequence number.
  const transaction = new TransactionBuilder(new Account(doc.vault.merchant, '0'), {
    fee: BASE_FEE, networkPassphrase: Networks.TESTNET,
  }).addOperation(new Contract(contractId).call(method, ...args)).setTimeout(60).build();
  const result = await rpcCall('simulateTransaction', { transaction: transaction.toXDR() });
  if (result.error) throw new Error(`Simulation failed: ${String(result.error).split('\n')[0]}`);
  if (result.restorePreamble) throw new Error('Simulation requires restoring archived ledger entries.');
  if (!isLedger(result.latestLedger) || result.results?.length !== 1 || !result.results[0]?.xdr) {
    throw new Error('Simulation did not return a ledger and one result.');
  }
  const value = scValToNative(xdr.ScVal.fromXDR(result.results[0].xdr, 'base64'));
  return { ledger: result.latestLedger, value };
}

function compareFields(expected, actual, ledger) {
  if (!isObject(actual)) throw new Error('Simulation did not return a contract struct.');
  const fields = Object.entries(expected).map(([name, value]) => {
    const observed = actual[name];
    return {
      name, ok: observed === value,
      actual: typeof observed === 'bigint' ? String(observed) : observed,
      expected: typeof value === 'bigint' ? String(value) : value,
    };
  });
  return { ok: fields.every((field) => field.ok), ledger, fields };
}

export async function verifyOnChain(doc, localWasm) {
  const { vault, mandate, invoices, txs, httpX402UsdcVault: usdc } = doc;
  const checks = [
    ['vault executable', () => readExecutable(vault.contractId, doc.wasm, localWasm)],
    ...REQUIRED_TXS.map((name) => [name, () => checkTransaction(txs[name], true)]),
    ['unauthorizedRefundAttempt', () => txs.unauthorizedRefundAttempt
      ? checkTransaction(txs.unauthorizedRefundAttempt, false)
      : { ok: true, skipped: true, detail: 'Evidence does not record an unauthorized refund transaction.' }],
    ['get_state', async () => {
      const { value, ledger } = await simulate(doc, 'get_state');
      const recordedDay = typeof doc.recordedAt === 'string' ? doc.recordedAt.slice(0, 10) : null;
      const currentDay = new Date().toISOString().slice(0, 10);
      const baseExpected = {
        owner: vault.owner, agent: vault.agent, token: vault.token, invoice_only: vault.invoiceOnly,
        per_tx_cap: toStroops(vault.perTxCapXLM), daily_cap: toStroops(vault.dailyCapXLM),
        balance: toStroops(vault.finalBalanceXLM),
        ...(recordedDay === currentDay ? { spent_today: toStroops(vault.finalSpentTodayXLM) } : {}),
      };
      const res = compareFields(baseExpected, value, ledger);
      if (recordedDay !== currentDay) {
        const validRollover = typeof value?.spent_today === 'bigint' && value.spent_today >= 0n
          && value.spent_today <= toStroops(vault.dailyCapXLM);
        return { ...res, ok: res.ok && validRollover, utcDayRolledOver: true };
      }
      return res;
    }],
    ['get_mandate', async () => {
      const { value, ledger } = await simulate(doc, 'get_mandate', mandate.mandateId);
      const observed = isObject(value) && { ...value, purpose_hash: bytes32Hex(value.purpose_hash) };
      return compareFields({
        merchant: vault.merchant, purpose_hash: mandate.approvedHash.toLowerCase(), expiry_ledger: mandate.expiryLedger,
        max_amount: toStroops(mandate.maxAmountXLM), spent: toStroops(mandate.finalGrossSpentXLM),
      }, observed, ledger);
    }],
    ...['refunded', 'kept'].map((name) => [`is_refunded (${name})`, async () => {
      const { value, ledger } = await simulate(doc, 'is_refunded', invoices[name].invoiceId);
      const expected = invoices[name].refunded;
      return { ok: value === expected, ledger, actual: value, expected };
    }]),
    ['get_agent_signer', async () => {
      const { value, ledger } = await simulate(doc, 'get_agent_signer');
      const actual = bytes32Hex(value);
      const expected = vault.agentEd25519PubHex.toLowerCase();
      return { ok: actual === expected, ledger, actual, expected };
    }],
  ];
  if (doc.schema === V64_SCHEMA) {
    checks.push(
      ['ownerCancelInvoice', () => verifyInvocation(txs.ownerCancelInvoice, (args, op) => {
        const [contract, method, caller, invoice] = args;
        return args.length === 4 && contract === vault.contractId && method === 'cancel_invoice'
          && caller === vault.owner && op.source_account === vault.owner
          && sameHash(bytes32Hex(invoice), invoices.cancelled.invoiceId);
      })],
      ['is_cancelled', async () => {
        const { value, ledger } = await simulate(doc, 'is_cancelled', invoices.cancelled.invoiceId);
        return { ok: value === true, ledger, actual: value, expected: true };
      }],
      ['USDC vault executable', () => readExecutable(usdc.contractId, doc.wasm, localWasm)],
      ['httpX402UsdcSmartAccountSettle', () => verifyInvocation(txs.httpX402UsdcSmartAccountSettle, (args, op) => {
        const [contract, method, from, to, amount] = args;
        return args.length === 5 && contract === usdc.tokenSac && method === 'transfer'
          && from === usdc.contractId && to === vault.merchant && amount === toStroops(usdc.amountUSDC)
          && op.asset_balance_changes?.some((movement) => movement.type === 'transfer'
            && movement.from === from && movement.to === to && movement.asset_code === 'USDC'
            && movement.asset_issuer === usdc.issuer && /^\d+\.\d{7}$/.test(movement.amount)
            && BigInt(movement.amount.replace('.', '')) === amount) === true;
      })],
      ['USDC vault get_agent_signer', async () => {
        const { value, ledger } = await simulate(doc, 'get_agent_signer', undefined, usdc.contractId);
        const actual = bytes32Hex(value);
        const expected = usdc.zeroBalanceAgentEd25519Hex.toLowerCase();
        return { ok: actual === expected, ledger, actual, expected };
      }],
      ['zeroBalanceAgentPublicKey', async () => {
        const { status } = await fetchWithTimeout(`${HORIZON_URL}/accounts/${usdc.zeroBalanceAgentPublicKey}`);
        return { ok: status === 404, address: usdc.zeroBalanceAgentPublicKey, horizonStatus: status, expectedStatus: 404 };
      }],
    );
  }
  return Promise.all(checks.map(async ([name, run]) => {
    try {
      return { name, ...await run() };
    } catch (error) {
      return { name, ok: false, detail: error.message };
    }
  }));
}

function bytes32Hex(value) {
  return value instanceof Uint8Array && value.length === 32 ? Buffer.from(value).toString('hex') : null;
}

function printJson(result, stream = process.stdout) {
  const serialized = JSON.stringify(result, (_, value) => typeof value === 'bigint' ? String(value) : value, 2);
  stream.write(`${serialized.replace(/S[A-Z2-7]{55}/g, '[redacted]')}\n`);
}

function parseEvidence(source) {
  let doc;
  try {
    doc = JSON.parse(source);
  } catch {
    throw new Error('Evidence is not valid JSON.');
  }
  // Inspect every original JSON string, including duplicate keys discarded by JSON.parse.
  for (const [literal] of source.matchAll(/"(?:[^"\\]|\\[\s\S])*"/g)) {
    if (SECRET_PATTERN.test(JSON.parse(literal))) throw new Error('Evidence contains a Stellar secret-key pattern.');
  }
  return doc;
}

async function main(args) {
  if (args.length > 1) throw new Error('Usage: node scripts/verify-onchain-evidence.mjs [evidence.json]');
  const [source, wasm] = await Promise.all([readFile(args[0] ?? DEFAULT_EVIDENCE, 'utf8'), readFile(LOCAL_WASM)]);
  const doc = parseEvidence(source);
  const sha256 = createHash('sha256').update(wasm).digest('hex');
  const offline = validateEvidenceStructure(doc, sha256);
  const historical = doc?.schema === V63_SCHEMA;
  if (!historical && Number.isSafeInteger(doc?.wasm?.bytes) && doc.wasm.bytes !== wasm.length) {
    offline.errors.push('wasm.bytes differs from the local WASM size.');
    offline.ok = false;
  }
  if (!offline.ok) {
    printJson({ ok: false, offline }, process.stderr);
    process.exitCode = 1;
    return;
  }

  const checks = await verifyOnChain(doc, historical ? undefined : wasm);
  const ok = checks.every((check) => check.ok);
  printJson({ ok, vault: doc.vault.contractId,
    wasm: { sha256: doc.wasm.sha256, bytes: doc.wasm.bytes, reference: historical ? 'pinned-v6.3' : 'local' },
    offline, timeoutMs: TIMEOUT_MS, checks });
  if (!ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    printJson({ ok: false, detail: error.message }, process.stderr);
    process.exitCode = 1;
  });
}
