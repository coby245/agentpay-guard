import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Address, nativeToScVal, Transaction, xdr } from '@stellar/stellar-sdk';
import { validateEvidenceStructure, verifyOnChain } from '../scripts/verify-onchain-evidence.mjs';

const readEvidence = (version) => JSON.parse(readFileSync(new URL(`../docs/evidence-${version}.json`, import.meta.url), 'utf8'));
const doc = readEvidence('v64-flagship');
const historical = readEvidence('v63-flagship');
const wasm = readFileSync(new URL('../contracts/allowance-guard.wasm', import.meta.url));
const wasmSha = createHash('sha256').update(wasm).digest('hex');
const expectedV64Sha = '11843f097042ea78de56fba3d76a2b0386a3bdf4687e67fa37636184c0712aba';
const secretPattern = `S${'A'.repeat(55)}`;

function assertInvalid(change, expected) {
  const input = structuredClone(doc);
  change(input);
  const result = validateEvidenceStructure(input, wasmSha);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => expected.test(error)), result.errors.join('\n'));
  return result;
}

test('validates the flagship evidence and local WASM without mutating the document', () => {
  const before = structuredClone(doc);
  assert.equal(wasmSha, expectedV64Sha);
  assert.equal(doc.wasm.sha256, expectedV64Sha);
  assert.equal(wasm.length, doc.wasm.bytes);
  assert.deepEqual(validateEvidenceStructure(doc, wasmSha), { ok: true, errors: [] });
  assert.deepEqual(doc, before);
});

test('rejects a valid-looking WASM hash that differs from the local WASM', () => {
  assertInvalid((input) => { input.wasm.sha256 = '0'.repeat(64); }, /differs from the local WASM/);
});

test('v6.4 requires the flagship WASM pin even when the supplied local hash agrees', () => {
  const input = structuredClone(doc);
  input.wasm.sha256 = '0'.repeat(64);
  const result = validateEvidenceStructure(input, input.wasm.sha256);
  assert.equal(result.ok, false);
  assert.match(result.errors.join('\n'), /pinned v6\.4 hash/);
});

test('the v6.3 verifier uses its historical pin and the v6.1 document has a separate schema', () => {
  assert.notEqual(historical.wasm.sha256, wasmSha);
  assert.notEqual(historical.wasm.bytes, wasm.length);
  assert.deepEqual(validateEvidenceStructure(historical, wasmSha), { ok: true, errors: [] });
  for (const wasm of [{ ...historical.wasm, sha256: wasmSha }, { ...historical.wasm, bytes: historical.wasm.bytes + 1 }]) {
    const result = validateEvidenceStructure({ ...historical, wasm }, wasmSha);
    assert.equal(result.ok, false);
    assert.match(result.errors.join('\n'), /pinned v6\.3 hash and size/);
  }
  const legacy = validateEvidenceStructure(readEvidence('v61'), wasmSha);
  assert.equal(legacy.ok, false);
  assert.ok(legacy.errors.includes('Unexpected evidence schema.'));
});

test('accepts uppercase hex and rejects a malformed expected WASM hash', () => {
  assert.equal(validateEvidenceStructure(doc, wasmSha.toUpperCase()).ok, true);
  const result = validateEvidenceStructure(doc, 'short');
  assert.equal(result.ok, false);
  assert.match(result.errors.join('\n'), /Expected WASM SHA-256/);
});

test('rejects non-object JSON and an incomplete evidence document', () => {
  for (const value of [null, [], '', 42]) assert.equal(validateEvidenceStructure(value, wasmSha).ok, false);
  const result = validateEvidenceStructure({}, wasmSha);
  assert.equal(result.ok, false);
  assert.match(result.errors.join('\n'), /Unexpected evidence schema/);
});

test('rejects a mainnet passphrase and endpoints controlled by evidence input', () => {
  const result = assertInvalid((input) => {
    input.network = 'Public Global Stellar Network ; September 2015';
    input.rpcUrl = 'https://soroban-testnet.stellar.org.invalid';
    input.horizonUrl = 'http://horizon-testnet.stellar.org';
  }, /identify Stellar Testnet/);
  assert.match(result.errors.join('\n'), /rpcUrl/);
  assert.match(result.errors.join('\n'), /horizonUrl/);
});

test('rejects an account address in place of a contract and a short agent signer', () => {
  const result = assertInvalid((input) => {
    input.vault.contractId = input.vault.agent;
    input.vault.agentEd25519PubHex = 'ab';
  }, /valid contract ID/);
  assert.match(result.errors.join('\n'), /agentEd25519PubHex/);
});

test('rejects a nonboolean refund state and repeated invoice IDs', () => {
  const result = assertInvalid((input) => {
    input.invoices.kept.refunded = 'false';
    input.invoices.refunded.invoiceId = input.invoices.kept.invoiceId.toUpperCase();
  }, /Invoice IDs must be distinct/);
  assert.match(result.errors.join('\n'), /kept.refunded=false/);
});

test('rejects an omitted successful transaction and an unrelated cross-reference', () => {
  const result = assertInvalid((input) => {
    delete input.txs.registerMandate;
    input.txs.x402SmartAccountTransfer = '1'.repeat(64);
  }, /registerMandate must be a 32-byte/);
  assert.match(result.errors.join('\n'), /x402SmartAccountTransfer must match its evidence cross-reference/);
});

test('rejects swapped comparison outcomes and malformed amounts', () => {
  const result = assertInvalid((input) => {
    input.comparison.cases[1].verdict = 'ACCEPT';
    input.mandate.finalGrossSpentXLM = 1.00000001;
  }, /comparison case query/);
  assert.match(result.errors.join('\n'), /finalGrossSpentXLM/);
  const oneStroop = structuredClone(doc);
  oneStroop.vault.finalBalanceXLM = 0.0000001;
  assert.equal(validateEvidenceStructure(oneStroop, wasmSha).ok, true);
});

test('permits both unauthorized refund references to be absent', () => {
  const input = structuredClone(doc);
  delete input.invoices.refunded.unauthorizedRefundAttempt;
  delete input.txs.unauthorizedRefundAttempt;
  assert.equal(validateEvidenceStructure(input, wasmSha).ok, true);
});

test('rejects a contradictory status and a missing unauthorized refund cross-reference', () => {
  const result = assertInvalid((input) => {
    delete input.txs.unauthorizedRefundAttempt;
    input.invoices.refunded.unauthorizedRefundAttempt.status = 'SUCCESS';
  }, /must match its invoice cross-reference/);
  assert.match(result.errors.join('\n'), /must record a failure or submission error/);
});

test('rejects secret-key patterns in nested values and property names without echoing them', () => {
  const changes = [
    (input) => { input.checks.push({ detail: `Embedded credential: ${secretPattern}` }); },
    (input) => { input.extra = [{ [secretPattern]: 'arbitrary value' }]; },
    (input) => { input.extra = JSON.parse(`"\\u0053${'A'.repeat(55)}"`); },
  ];
  for (const change of changes) {
    const result = assertInvalid(change, /Stellar secret-key pattern/);
    assert.equal(JSON.stringify(result).includes(secretPattern), false);
  }
});

test('v6.4 rejects inconsistent cancellation and HTTP x402 evidence', () => {
  assertInvalid((input) => { input.invoices.cancelled.invoiceId = input.invoices.kept.invoiceId; }, /Invoice IDs must be distinct/);
  assertInvalid((input) => { input.invoices.cancelled.cancelledBy = input.vault.merchant; }, /must record the owner/);
  assertInvalid((input) => { input.invoices.cancelled.cancelled = false; }, /cancelled=true/);
  assertInvalid((input) => { delete input.txs.ownerCancelInvoice; }, /ownerCancelInvoice must match/);
  assertInvalid((input) => { input.httpX402UsdcVault.settleTxHash = 'a'.repeat(64); }, /httpX402UsdcSmartAccountSettle must match/);
  assertInvalid((input) => { input.httpX402UsdcVault.settlePayer = input.vault.contractId; }, /separate USDC vault/);
  assertInvalid((input) => { input.httpX402UsdcVault.tokenSac = input.vault.token; }, /SAC must match/);
  assertInvalid((input) => { input.httpX402UsdcVault.zeroBalanceAgentEd25519Hex = 'a'.repeat(64); }, /key and recorded signer must match/);
  assertInvalid((input) => { input.httpX402UsdcVault.zeroBalanceConfirmedBeforeAndAfter = false; }, /zero-balance agent/);
  assertInvalid((input) => { input.httpX402UsdcVault.amountUSDC = 0; }, /USDC settlement amount/);
  assertInvalid((input) => { input.httpX402UsdcVault.replayHttpStatus = 200; }, /HTTP checkout statuses/);
});

const ledger = 6_282_200;
const { vault, mandate, invoices, txs, httpX402UsdcVault: usdc } = doc;
const stroops = (value) => BigInt(Math.round(value * 10_000_000));
const addr = (value) => new Address(value);
const bytes = (hex) => Buffer.from(hex, 'hex');

const xdrType = (v) => (typeof v?.switch === 'function' ? v.switch().name : v?.type);
const xdrField = (obj, k) => (typeof obj?.[k] === 'function' ? obj[k]() : obj?.[k]);
const xdrBytes = (v) => (v instanceof Uint8Array ? v : (v?.value instanceof Uint8Array ? v.value : Buffer.from(v)));

function ledgerEntry(key, corruptWasm) {
  if (xdrType(key) === 'contractCode') {
    const cc = xdrField(key, 'contractCode');
    assert.equal(Buffer.from(xdrBytes(xdrField(cc, 'hash'))).toString('hex'), expectedV64Sha);
    const code = Buffer.from(wasm);
    if (corruptWasm) code[code.length - 1] ^= 1;
    return xdr.LedgerEntryData.contractCode(new xdr.ContractCodeEntry({
      ext: xdr.ContractCodeEntryExt.v0(), hash: bytes(wasmSha), code,
    }));
  }
  const instance = xdrField(key, 'contractData');
  assert.ok([vault.contractId, usdc.contractId].includes(Address.fromScAddress(xdrField(instance, 'contract')).toString()));
  assert.equal(xdrType(xdrField(instance, 'key')), 'scvLedgerKeyContractInstance');
  assert.equal(xdrField(instance, 'durability').name, 'persistent');
  return xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
    ext: xdr.ExtensionPoint.v0(), contract: xdrField(instance, 'contract'), key: xdrField(instance, 'key'), durability: xdrField(instance, 'durability'),
    val: xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({
      executable: xdr.ContractExecutable.contractExecutableWasm(bytes(wasmSha)), storage: [],
    })),
  }));
}

function simulateValue(transaction, problems) {
  const tx = new Transaction(transaction, doc.network);
  assert.equal(tx.source, vault.merchant);
  assert.deepEqual(tx.signatures, []);
  assert.equal(tx.operations.length, 1);
  const fn = tx.operations[0].func;
  const invocation = typeof fn.invokeContract === 'function' ? fn.invokeContract() : (fn.invokeContract ?? fn.value);
  const contract = Address.fromScAddress(xdrField(invocation, 'contractAddress')).toString();
  const method = String(xdrField(invocation, 'functionName'));
  const args = xdrField(invocation, 'args').map((arg) => Buffer.from(xdrBytes(xdrField(arg, 'bytes'))).toString('hex'));
  assert.ok(contract === vault.contractId || (contract === usdc.contractId && method === 'get_agent_signer'));
  switch (method) {
    case 'get_state':
      assert.deepEqual(args, []);
      return nativeToScVal({
        owner: addr(vault.owner), agent: addr(vault.agent), token: addr(vault.token), invoice_only: vault.invoiceOnly,
        per_tx_cap: stroops(vault.perTxCapXLM), daily_cap: stroops(vault.dailyCapXLM),
        balance: stroops(vault.finalBalanceXLM), spent_today: stroops(vault.finalSpentTodayXLM),
      });
    case 'get_mandate':
      assert.deepEqual(args, [mandate.mandateId]);
      return nativeToScVal({
        merchant: addr(vault.merchant), purpose_hash: bytes(mandate.approvedHash), expiry_ledger: xdr.ScVal.scvU32(mandate.expiryLedger),
        max_amount: stroops(mandate.maxAmountXLM), spent: stroops(mandate.finalGrossSpentXLM),
      });
    case 'is_refunded':
      assert.equal(args.length, 1);
      assert.ok([invoices.kept.invoiceId, invoices.refunded.invoiceId].includes(args[0]));
      return xdr.ScVal.scvBool(args[0] === invoices.refunded.invoiceId);
    case 'is_cancelled':
      assert.deepEqual(args, [invoices.cancelled.invoiceId]);
      return xdr.ScVal.scvBool(!problems);
    case 'get_agent_signer':
      assert.deepEqual(args, []);
      return nativeToScVal(bytes(contract === vault.contractId ? vault.agentEd25519PubHex : usdc.zeroBalanceAgentEd25519Hex));
    default:
      assert.fail(`Unexpected simulation method ${method}`);
  }
}

function mockOnChain(t, problems) {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    if (url === doc.rpcUrl) {
      assert.equal(options.method, 'POST');
      const { id, jsonrpc, method, params } = JSON.parse(options.body);
      assert.equal(jsonrpc, '2.0');
      const reply = (result) => Response.json({ jsonrpc, id, result });
      if (method === 'getLedgerEntries') {
        assert.equal(params.keys.length, 1);
        const [key] = params.keys;
        const entry = ledgerEntry(xdr.LedgerKey.fromXDR(key, 'base64'), problems);
        return reply({ latestLedger: ledger, entries: [{ key, xdr: entry.toXDR('base64') }] });
      }
      if (method === 'getTransaction') {
        assert.equal(params.hash, txs.unauthorizedRefundAttempt);
        return reply({ status: problems ? 'NOT_FOUND' : 'FAILED', ledger });
      }
      assert.equal(method, 'simulateTransaction');
      const value = simulateValue(params.transaction, problems);
      return reply({ latestLedger: ledger, results: [{ xdr: value.toXDR('base64') }] });
    }

    assert.equal(new URL(url).origin, doc.horizonUrl);
    if (url === `${doc.horizonUrl}/accounts/${usdc.zeroBalanceAgentPublicKey}`) {
      return problems ? Response.json({ account_id: usdc.zeroBalanceAgentPublicKey }) : new Response(null, { status: 404 });
    }
    const [, route, hash, subroute] = new URL(url).pathname.split('/');
    assert.equal(route, 'transactions');
    assert.ok(Object.values(txs).includes(hash));
    if (hash === txs.unauthorizedRefundAttempt) return new Response(null, { status: 404 });
    if (!subroute) return Response.json({ hash, successful: true, ledger });
    assert.equal(subroute, 'operations');
    const cancel = hash === txs.ownerCancelInvoice;
    assert.ok(cancel || hash === txs.httpX402UsdcSmartAccountSettle);
    const parameters = cancel
      ? [addr(vault.contractId), 'cancel_invoice', addr(vault.owner), bytes(invoices.cancelled.invoiceId)]
      : [addr(usdc.tokenSac), 'transfer', addr(usdc.contractId), addr(vault.merchant), stroops(usdc.amountUSDC)];
    return Response.json({ _embedded: { records: [{
      type: 'invoke_host_function', source_account: cancel && !problems ? vault.owner : vault.merchant,
      parameters: parameters.map((value) => ({ value: nativeToScVal(value).toXDR('base64') })),
      asset_balance_changes: cancel ? [] : [{
        type: 'transfer', from: usdc.contractId, to: vault.merchant, asset_code: 'USDC',
        asset_issuer: usdc.issuer, amount: problems ? '0.0200000' : '0.0100000',
      }],
    }] } });
  });
}

test('on-chain verification checks both executables, transaction results, live state and x402 settlement', async (t) => {
  mockOnChain(t, false);
  const checks = await verifyOnChain(doc, wasm);
  assert.deepEqual(checks.map(({ name }) => name), [
    'vault executable', 'registerMandate', 'spendKeptInvoice', 'merchantRefundInvoice', 'x402SmartAccountTransfer',
    'unauthorizedRefundAttempt', 'get_state', 'get_mandate', 'is_refunded (refunded)', 'is_refunded (kept)',
    'get_agent_signer', 'ownerCancelInvoice', 'is_cancelled', 'USDC vault executable',
    'httpX402UsdcSmartAccountSettle', 'USDC vault get_agent_signer', 'zeroBalanceAgentPublicKey',
  ]);
  assert.deepEqual(checks.filter(({ ok }) => !ok), []);
  assert.equal(checks[0].sha256, expectedV64Sha);
  assert.equal(checks[0].bytesMatch, true);
  assert.equal(checks.find(({ name }) => name === 'unauthorizedRefundAttempt').rpcStatus, 'FAILED');
});

test('on-chain verification asks again after a timeout or an overloaded endpoint, and gives up after three tries', async (t) => {
  mockOnChain(t, false);
  const healthy = globalThis.fetch;
  t.mock.method(globalThis, 'setTimeout', (callback) => setImmediate(callback));
  const seen = new Map();
  let dead = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const key = url + (options.body ?? '');
    const tries = (seen.get(key) ?? 0) + 1;
    seen.set(key, tries);
    if (dead || tries === 1) throw new Error('timed out');
    if (tries === 2) return new Response(null, { status: 503 });
    return healthy(url, options);
  });
  assert.deepEqual((await verifyOnChain(doc, wasm)).filter(({ ok }) => !ok), []);

  dead = true;
  seen.clear();
  const failed = await verifyOnChain(doc, wasm);
  assert.ok(failed.every(({ ok }) => !ok));
  assert.ok([...seen.values()].every((tries) => tries % 3 === 0));
});

test('on-chain verification reports mismatched bytes, missing failure evidence, incorrect states and settlement', async (t) => {
  mockOnChain(t, true);
  const checks = await verifyOnChain(doc, wasm);
  const failures = checks.filter(({ ok }) => !ok);
  assert.deepEqual(failures.map(({ name }) => name), [
    'vault executable', 'unauthorizedRefundAttempt', 'ownerCancelInvoice', 'is_cancelled',
    'USDC vault executable', 'httpX402UsdcSmartAccountSettle', 'zeroBalanceAgentPublicKey',
  ]);
  assert.equal(failures[0].bytesMatch, false);
  assert.equal(failures[1].rpcStatus, 'NOT_FOUND');
  assert.match(failures[1].detail, /rejection could not be verified/);
  assert.equal(failures[3].actual, false);
  assert.equal(failures[6].horizonStatus, 200);
});
