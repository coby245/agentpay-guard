import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import * as sdk from '@stellar/stellar-sdk';
import {
  cases, contractId, mandateId, merchant, runComparison, comparisonStatus,
  mandateExpiry, flagshipProofs, legacyV63Fixture, legacyV61Fixture, verifyFlagshipCapabilities,
  runSecurityDrills, signBrowserVaultX402Entry, previewOrderFix,
} from '../live/compare.mjs';
import { computePurchaseCommitment, premiumSignalCommitment } from '../sdk/purchase-commitment.mjs';

const ledger = 6276148;
const readEvidence = (version) => JSON.parse(readFileSync(new URL(`../docs/evidence-${version}.json`, import.meta.url), 'utf8'));
const evidence64 = readEvidence('v64-flagship');
const flagship = { contractId, mandateId, merchant, mandateExpiry, cases };
const accepted = {
  latestLedger: ledger,
  result: { retval: sdk.xdr.ScVal.scvBytes(Buffer.alloc(32)) },
};
const rejected = {
  latestLedger: ledger,
  error: 'HostError: Error(Contract, #16)',
};

const xdrField = (obj, k) => (typeof obj?.[k] === 'function' ? obj[k]() : obj?.[k]);
const xdrBytes = (v) => { const raw = xdrField(v, 'bytes') ?? v; return raw instanceof Uint8Array ? raw : (raw?.value instanceof Uint8Array ? raw.value : Buffer.from(raw)); };
const invokeOf = (tx) => { const fn = tx.operations[0].func; return typeof fn.invokeContract === 'function' ? fn.invokeContract() : (fn.invokeContract ?? fn.value); };
function withRpc(methods, source = merchant) {
  class Server {
    constructor(url, { timeout }) {
      assert.equal(url, 'https://soroban-testnet.stellar.org');
      assert.equal(timeout, 10_000);
    }

    async getLatestLedger() {
      return { sequence: ledger };
    }

    async getAccount(address) {
      assert.equal(address, source);
      return new sdk.Account(address, '42');
    }
  }
  Object.assign(Server.prototype, methods);
  return {
    ...sdk,
    rpc: { ...sdk.rpc, Server },
  };
}

test('the recorded case hashes match the canonical v2 commitment SDK', () => {
  for (const fixture of [flagship, legacyV63Fixture, legacyV61Fixture]) {
    const base = premiumSignalCommitment({
      merchant: fixture.merchant,
      asset: sdk.Asset.native().contractId(sdk.Networks.TESTNET),
      amountBoundStroops: '30000000',
      expiryLedger: fixture.mandateExpiry,
    });
    const descriptors = [base, { ...base, query: 'tier=pro' }, { ...base, sku: base.sku + '-pro' }];
    assert.deepEqual(fixture.cases.map(({ name }) => name), ['approved', 'query', 'sku']);
    assert.deepEqual(fixture.cases.map(({ hash }) => hash), descriptors.map(computePurchaseCommitment));
  }
});

test('only the purpose hash changes and results retain their own ledgers and case order', async () => {
  const transactions = [];
  const results = await runComparison(withRpc({
    async simulateTransaction(tx) {
      transactions.push(tx);
      const index = transactions.length - 1;
      if (index === 0) {
        await new Promise((resolve) => setImmediate(resolve));
        return accepted;
      }
      return { ...rejected, latestLedger: ledger + index };
    },
  }), undefined, { maxAttempts: 1 });

  assert.equal(transactions.length, 3);
  for (const [index, tx] of transactions.entries()) {
    const { func } = tx.operations[0];
    const invocation = invokeOf(tx);
    assert.equal(tx.operations.length, 1);
    assert.equal(tx.networkPassphrase, sdk.Networks.TESTNET);
    assert.equal(tx.source, merchant);
    assert.equal(tx.sequence, '43');
    assert.deepEqual(tx.signatures, []);
    assert.equal(sdk.Address.fromScAddress(xdrField(invocation, 'contractAddress')).toString(), contractId);
    assert.equal(String(xdrField(invocation, 'functionName')), 'register_invoice');
    assert.deepEqual(xdrField(invocation, 'args').map((arg) => sdk.scValToNative(arg)), [
      merchant,
      15000000n,
      Uint8Array.from(Buffer.from(cases[index].hash, 'hex')),
      ledger + 200,
      16122026n,
      Uint8Array.from(Buffer.from(mandateId, 'hex')),
    ]);
  }
  assert.deepEqual(results, [
    { hash: cases[0].hash, ledger, verdict: 'ACCEPT' },
    { hash: cases[1].hash, ledger: ledger + 1, verdict: 'MandateMismatch (#16)' },
    { hash: cases[2].hash, ledger: ledger + 2, verdict: 'MandateMismatch (#16)' },
  ]);
});

test('retries the whole comparison and returns the first matching ledger batch', async () => {
  let batches = 0;
  let simulations = 0;
  const rows = await runComparison(withRpc({
    async getLatestLedger() { return { sequence: ledger + batches++ }; },
    async simulateTransaction(tx) {
      const [, , purpose, expiry] = xdrField(invokeOf(tx), 'args');
      const hash = Buffer.from(xdrBytes(purpose)).toString('hex');
      const observed = batches === 1 && hash === cases[2].hash ? ledger + 1 : ledger + batches - 1;
      assert.equal(xdrField(expiry, 'u32'), ledger + batches - 1 + 200);
      simulations++;
      return { ...(hash === cases[0].hash ? accepted : rejected), latestLedger: observed };
    },
  }), undefined, { retryDelayMs: 0 });
  assert.equal(batches, 2);
  assert.equal(simulations, 6);
  assert.equal(comparisonStatus(rows), 'MATCH');
  assert.ok(rows.every((row) => row.ledger === ledger + 1));
});

test('stops at the default or explicit attempt limit when every batch spans ledgers', async () => {
  for (const [options, expectedAttempts] of [[{}, 3], [{ maxAttempts: 2 }, 2], [{ maxAttempts: 1 }, 1]]) {
    let simulations = 0;
    const rows = await runComparison(withRpc({
      async simulateTransaction() {
        const index = simulations++ % 3;
        return { ...(index === 0 ? accepted : rejected), latestLedger: ledger + simulations };
      },
    }), undefined, { ...options, retryDelayMs: 0 });
    assert.equal(simulations, 3 * expectedAttempts);
    assert.equal(comparisonStatus(rows), 'SPLIT_LEDGER');
    assert.deepEqual(rows.map((row) => row.ledger), [ledger + simulations - 2, ledger + simulations - 1, ledger + simulations]);
  }
  await assert.rejects(runComparison(sdk, undefined, { maxAttempts: 0 }), /maxAttempts/);
  await assert.rejects(runComparison(sdk, undefined, { retryDelayMs: -1 }), /retryDelayMs/);
});

test('an unexpected verdict includes detail and RPC failures stay inconclusive per case', async () => {
  let index = 0;
  const results = await runComparison(withRpc({
    async simulateTransaction() {
      switch (index++) {
        case 0: return rejected;
        case 1: throw new Error('connection reset');
        default: return {
          latestLedger: ledger,
          error: 'HostError: Error(Contract, #17)\nPrevious diagnostic: Error(Contract, #16)',
        };
      }
    },
  }));
  assert.equal(index, 3);
  assert.deepEqual(results, [
    {
      hash: cases[0].hash, ledger, verdict: 'MandateMismatch (#16)',
      detail: 'Expected ACCEPT, observed MandateMismatch (#16)',
    },
    { hash: cases[1].hash, ledger: null, verdict: 'INCONCLUSIVE', detail: 'connection reset' },
    {
      hash: cases[2].hash, ledger, verdict: 'INCONCLUSIVE',
      detail: 'HostError: Error(Contract, #17)',
    },
  ]);
});

test('missing simulation evidence stays inconclusive', async () => {
  const replies = [
    { ...accepted, latestLedger: undefined },
    { latestLedger: ledger },
    { ...accepted, transactionData: {}, restorePreamble: { transactionData: {} } },
  ];
  const results = await runComparison(withRpc({
    async simulateTransaction() {
      return replies.shift();
    },
  }));
  assert.deepEqual(results.map(({ verdict }) => verdict), Array(3).fill('INCONCLUSIVE'));
  assert.deepEqual(results.map(({ ledger: observed }) => observed), [null, ledger, ledger]);
  assert.match(results[0].detail, /valid ledger/);
  assert.match(results[1].detail, /invoice ID/);
  assert.match(results[2].detail, /restoration/);
});

test('RPC setup failure returns all case hashes without a simulation ledger', async () => {
  const results = await runComparison(withRpc({
    async getAccount() {
      throw new Error('account unavailable');
    },
  }));
  assert.deepEqual(results, cases.map(({ hash }) => ({
    hash, ledger: null, verdict: 'INCONCLUSIVE', detail: 'account unavailable',
  })));
});

test('an expired reference mandate stops before simulating any invoice', async () => {
  let calls = 0;
  const rows = await runComparison(withRpc({
    async getLatestLedger() { return { sequence: mandateExpiry }; },
    async simulateTransaction() { calls++; return accepted; },
  }));
  assert.equal(calls, 0);
  assert.equal(comparisonStatus(rows), 'INCONCLUSIVE');
  assert.match(rows[0].detail, /expired/);
});

test('a single-ledger match requires all three expected cases in order', () => {
  const rows = cases.map(({ hash, expected }) => ({ hash, ledger, verdict: expected }));
  assert.equal(comparisonStatus(rows), 'MATCH');
  assert.equal(comparisonStatus(rows.slice(1)), 'INCONCLUSIVE');
  assert.equal(comparisonStatus([...rows].reverse()), 'UNEXPECTED');
  rows[2].ledger++;
  assert.equal(comparisonStatus(rows), 'SPLIT_LEDGER');
  rows[2].verdict = 'ACCEPT';
  assert.equal(comparisonStatus(rows), 'UNEXPECTED');
});

test('public v6.1 comparison evidence agrees with the fixture and historical payments', () => {
  const { contractId, mandateId, merchant, mandateExpiry, cases } = legacyV61Fixture;
  const { simulation, earlierTransactions } = readEvidence('v61');
  assert.equal(simulation.contract, contractId);
  assert.equal(simulation.mandate, mandateId);
  assert.equal(simulation.merchant, merchant);
  assert.equal(simulation.signed, false);
  assert.equal(simulation.submitted, false);
  assert.equal(comparisonStatus(simulation.results), 'MATCH');
  assert.deepEqual(simulation.results.map(({ hash, verdict }) => ({ hash, verdict })),
    cases.map(({ hash, expected }) => ({ hash, verdict: expected })));
  const [approval, invoice, payment, x402] = earlierTransactions;
  assert.deepEqual(earlierTransactions.map(t => t.method), ['register_mandate','register_invoice','spend_invoice','transfer']);
  assert.ok([approval, invoice, payment].every(t => t.contract === contractId && t.successful));
  assert.equal(approval.args[1], cases[0].hash);
  assert.equal(approval.args[3], mandateExpiry);
  assert.equal(invoice.args[2], cases[0].hash);
  assert.equal(invoice.args[5], mandateId);
  assert.equal(Number(payment.movements[0].amount), simulation.amountStroops / 1e7);
  assert.equal(x402.movements[0].asset_code, 'USDC');
  assert.equal(Number(x402.movements[0].amount), 0.01);
});

for (const [version, fixture] of [['v6.1', legacyV61Fixture], ['v6.3', legacyV63Fixture]]) {
  test(`the ${version} fixture can still build and classify unsigned comparisons`, async () => {
    assert.ok(Object.isFrozen(fixture));
    assert.ok(Object.isFrozen(fixture.cases) && fixture.cases.every(Object.isFrozen));
    const rows = await runComparison(withRpc({
      async simulateTransaction(tx) {
        const invocation = invokeOf(tx);
        assert.equal(sdk.Address.fromScAddress(xdrField(invocation, 'contractAddress')).toString(), fixture.contractId);
        assert.equal(tx.source, fixture.merchant);
        assert.deepEqual(tx.signatures, []);
        assert.equal(Buffer.from(xdrBytes(xdrField(invocation, 'args')[5])).toString('hex'), fixture.mandateId);
        const hash = Buffer.from(xdrBytes(xdrField(invocation, 'args')[2])).toString('hex');
        assert.ok(fixture.cases.some((entry) => entry.hash === hash));
        return hash === fixture.cases[0].hash ? accepted : rejected;
      },
    }, fixture.merchant), fixture);
    assert.equal(comparisonStatus(rows), 'MATCH');
    rows[0].hash = cases[0].hash;
    assert.equal(comparisonStatus(rows), 'UNEXPECTED');
  });
}

test('flagship comparison fixtures match the public v6.4 and v6.3 evidence', () => {
  for (const [{ vault, mandate, comparison }, fixture] of [[evidence64, flagship], [readEvidence('v63-flagship'), legacyV63Fixture]]) {
    assert.equal(fixture.contractId, vault.contractId);
    assert.equal(fixture.merchant, vault.merchant);
    assert.equal(fixture.mandateId, mandate.mandateId);
    assert.equal(fixture.mandateExpiry, mandate.expiryLedger);
    assert.equal(fixture.cases[0].hash, mandate.approvedHash);
    assert.equal(comparison.signed, false);
    assert.equal(comparison.submitted, false);
    assert.equal(comparisonStatus(comparison.cases), 'MATCH');
    assert.deepEqual(fixture.cases, comparison.cases.map(({ name, hash, verdict }) => ({ name, hash, expected: verdict })));
  }
});

test('frozen flagship proofs match the public v6.4 evidence', () => {
  const { wasm, vault, invoices, txs, httpX402UsdcVault: usdc } = evidence64;
  assert.ok(Object.isFrozen(cases) && cases.every(Object.isFrozen));
  assert.ok(Object.isFrozen(flagshipProofs));
  assert.deepEqual(flagshipProofs, {
    wasmSha256: wasm.sha256,
    owner: vault.owner,
    agent: vault.agent,
    merchant2: vault.merchant2,
    agentEd25519PubHex: vault.agentEd25519PubHex,
    facilitator: vault.facilitator,
    keptInvoiceId: invoices.kept.invoiceId,
    keptSpendTx: txs.spendKeptInvoice,
    refundedInvoiceId: invoices.refunded.invoiceId,
    refundSpendTx: txs.spendRefundInvoice,
    unauthorizedRefundTx: txs.unauthorizedRefundAttempt,
    refundTx: txs.merchantRefundInvoice,
    cancelledInvoiceId: invoices.cancelled.invoiceId,
    cancelTx: txs.ownerCancelInvoice,
    x402InvoiceId: invoices.x402SmartAccount.invoiceId,
    x402TransferTx: txs.x402SmartAccountTransfer,
    mandateTx: txs.registerMandate,
    httpX402UsdcVaultId: usdc.contractId,
    httpX402ZeroBalanceAgent: usdc.zeroBalanceAgentPublicKey,
    httpX402SettleTx: usdc.settleTxHash,
    httpX402FacilitatorMode: usdc.facilitatorMode,
  });
});
test('a matching pilot batch can lag the RPC head by at most five ledgers', async () => {
  for (const lag of [5, 6, 100]) {
    let index = 0;
    const rows = await runComparison(withRpc({
      async simulateTransaction() { return { ...(index++ ? rejected : accepted), latestLedger: ledger - lag }; },
    }));
    assert.equal(comparisonStatus(rows), lag === 5 ? 'MATCH' : 'INCONCLUSIVE');
    if (lag > 5) assert.ok(rows.every(row => row.verdict === 'INCONCLUSIVE'));
  }
});

test('a simulation that reaches the expiry ledger cannot confirm a match', async () => {
  for (const [latestLedger, reason] of [[mandateExpiry, /mandate has expired/], [ledger + 200, /invoice expired/]]) {
    const rows = await runComparison(withRpc({
      async getLatestLedger() { return { sequence: latestLedger === mandateExpiry ? mandateExpiry - 1 : ledger }; },
      async simulateTransaction() { return { latestLedger, error: 'HostError: Error(Contract, #11)' }; },
    }));
    assert.equal(comparisonStatus(rows), 'INCONCLUSIVE');
    for (const row of rows) {
      assert.equal(row.ledger, latestLedger);
      assert.match(row.detail, reason);
    }
  }
});

const capabilityReplies = {
  is_refunded: { latestLedger: ledger, result: { retval: sdk.xdr.ScVal.scvBool(true) } },
  refund_invoice: {
    latestLedger: ledger + 1,
    error: 'HostError: Error(Contract, #23)\nDuplicate invoice diagnostic',
  },
  is_cancelled: { latestLedger: ledger, result: { retval: sdk.xdr.ScVal.scvBool(true) } },
  spend_invoice: { latestLedger: ledger + 1, error: 'Error(Contract, #26)' },
  get_agent_signer: {
    latestLedger: ledger + 2,
    result: { retval: sdk.xdr.ScVal.scvBytes(Buffer.from(flagshipProofs.agentEd25519PubHex, 'hex')) },
  },
};

test('flagship capabilities verify all five results from unsigned merchant simulations', async () => {
  const invoked = [];
  const refunded = Uint8Array.from(Buffer.from(flagshipProofs.refundedInvoiceId, 'hex'));
  const cancelled = Uint8Array.from(Buffer.from(flagshipProofs.cancelledInvoiceId, 'hex'));
  const args = {
    is_refunded: [refunded], refund_invoice: [refunded], is_cancelled: [cancelled],
    spend_invoice: [cancelled, merchant, 15_000_000n], get_agent_signer: [],
  };
  const result = await verifyFlagshipCapabilities(withRpc({
    async simulateTransaction(tx) {
      const invocation = invokeOf(tx);
      const method = String(xdrField(invocation, 'functionName'));
      invoked.push(method);
      assert.equal(tx.operations.length, 1);
      assert.equal(tx.networkPassphrase, sdk.Networks.TESTNET);
      assert.equal(tx.source, merchant);
      assert.equal(tx.sequence, '43');
      assert.deepEqual(tx.signatures, []);
      assert.equal(sdk.Address.fromScAddress(xdrField(invocation, 'contractAddress')).toString(), contractId);
      assert.deepEqual(xdrField(invocation, 'args').map(sdk.scValToNative), args[method]);
      return capabilityReplies[method];
    },
  }));
  assert.deepEqual(invoked, Object.keys(capabilityReplies));
  assert.deepEqual(result, {
    ok: true,
    ledger: ledger + 2,
    refundVerified: true,
    duplicateRefundVerdict: 'InvoiceAlreadyRefunded (#23)',
    cancelVerified: true,
    spendCancelledVerdict: 'InvoiceCancelled (#26)',
    x402SignerVerified: true,
  });
});

test('flagship capability setup failure reports the RPC error and no evidence', async () => {
  const result = await verifyFlagshipCapabilities(withRpc({
    async getAccount() { throw new Error('merchant account unavailable'); },
    async simulateTransaction() { assert.fail('simulation must wait for the merchant account'); },
  }));
  assert.deepEqual(result, {
    ok: false,
    ledger: null,
    refundVerified: false,
    duplicateRefundVerdict: 'INCONCLUSIVE',
    cancelVerified: false,
    spendCancelledVerdict: 'INCONCLUSIVE',
    x402SignerVerified: false,
    detail: 'merchant account unavailable',
  });
});

test('flagship capabilities preserve a valid check alongside missing evidence and RPC errors', async () => {
  const result = await verifyFlagshipCapabilities(withRpc({
    async simulateTransaction(tx) {
      const method = String(xdrField(invokeOf(tx), 'functionName'));
      if (method === 'refund_invoice') throw new Error('connection reset');
      if (method === 'get_agent_signer') return { latestLedger: ledger };
      return capabilityReplies[method];
    },
  }));
  assert.deepEqual(result, {
    ok: false,
    ledger: ledger + 1,
    refundVerified: true,
    duplicateRefundVerdict: 'INCONCLUSIVE',
    cancelVerified: true,
    spendCancelledVerdict: 'InvoiceCancelled (#26)',
    x402SignerVerified: false,
    detail: 'refund_invoice: connection reset | get_agent_signer: Expected the recorded 32-byte Ed25519 public key',
  });
});

test('wrong invoice states, primary errors and signer do not verify', async () => {
  const replies = {
    is_refunded: { latestLedger: ledger, result: { retval: sdk.xdr.ScVal.scvBool(false) } },
    refund_invoice: { latestLedger: ledger, error: 'Error(Contract, #22)\nPrevious error: Error(Contract, #23)' },
    is_cancelled: { latestLedger: ledger, result: { retval: sdk.xdr.ScVal.scvU32(1) } },
    spend_invoice: { latestLedger: ledger, error: 'Error(Contract, #10)\nPrevious error: Error(Contract, #26)' },
    get_agent_signer: { latestLedger: ledger, result: { retval: sdk.xdr.ScVal.scvBytes(Buffer.alloc(32)) } },
  };
  const result = await verifyFlagshipCapabilities(withRpc({
    async simulateTransaction(tx) {
      return replies[String(xdrField(invokeOf(tx), 'functionName'))];
    },
  }));
  assert.equal(result.ok, false);
  assert.equal(result.ledger, null);
  assert.equal(result.refundVerified, false);
  assert.equal(result.duplicateRefundVerdict, 'INCONCLUSIVE');
  assert.equal(result.cancelVerified, false);
  assert.equal(result.spendCancelledVerdict, 'INCONCLUSIVE');
  assert.equal(result.x402SignerVerified, false);
  assert.match(result.detail, /is_refunded: Expected a true ScVal/);
  assert.match(result.detail, /refund_invoice: .*observed Error\(Contract, #22\)/);
  assert.match(result.detail, /is_cancelled: Expected a true ScVal/);
  assert.match(result.detail, /spend_invoice: .*observed Error\(Contract, #10\)/);
  assert.match(result.detail, /get_agent_signer: Expected the recorded 32-byte Ed25519 public key/);
});

test('flagship capabilities require simulation ledgers and reject restoration responses', async () => {
  const replies = {
    ...capabilityReplies,
    is_refunded: { ...capabilityReplies.is_refunded, latestLedger: undefined },
    get_agent_signer: {
      ...capabilityReplies.get_agent_signer,
      transactionData: {},
      restorePreamble: { transactionData: {} },
    },
  };
  const result = await verifyFlagshipCapabilities(withRpc({
    async simulateTransaction(tx) {
      return replies[String(xdrField(invokeOf(tx), 'functionName'))];
    },
  }));
  assert.equal(result.ok, false);
  assert.equal(result.ledger, ledger + 1);
  assert.equal(result.refundVerified, false);
  assert.equal(result.duplicateRefundVerdict, 'InvoiceAlreadyRefunded (#23)');
  assert.equal(result.x402SignerVerified, false);
  assert.match(result.detail, /valid ledger/);
  assert.match(result.detail, /restoration/);
});

test('flagship capabilities enforce a shared ten-second deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let finishAccount;
  const resultPromise = verifyFlagshipCapabilities(withRpc({
    getAccount() {
      return new Promise((resolve) => { finishAccount = resolve; });
    },
    simulateTransaction() {
      return new Promise(() => {});
    },
  }));
  t.mock.timers.tick(9000);
  finishAccount(new sdk.Account(merchant, '42'));
  await Promise.resolve();
  t.mock.timers.tick(1000);
  const result = await resultPromise;
  assert.equal(result.ok, false);
  assert.equal(result.ledger, null);
  assert.match(result.detail, /timed out after 10000 ms/);
});

function transferEntry(invocation, vault = contractId) {
  const { xdr } = sdk;
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
      address: new sdk.Address(vault).toScAddress(), nonce: typeof xdr.Int64?.fromString === 'function' ? xdr.Int64.fromString('42') : 42n,
      signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid(),
    })),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(invocation),
      subInvocations: [],
    }),
  });
}

const bytes = (hex) => Uint8Array.from(Buffer.from(hex, 'hex'));
const nativeToken = sdk.Asset.native().contractId(sdk.Networks.TESTNET);
const transferArgs = [contractId, merchant, 15_000_000n];
const drills = [
  ['direct-spend', 'InvoiceOnlyMode (#21)', 'spend', flagshipProofs.agent, [merchant, 15_000_000n]],
  ['query-tamper', 'MandateMismatch (#16)', 'register_invoice', merchant, [merchant, 15_000_000n, bytes(cases[1].hash)]],
  ['sku-tamper', 'MandateMismatch (#16)', 'register_invoice', merchant, [merchant, 15_000_000n, bytes(cases[2].hash)]],
  ['stranger-merchant', 'MerchantNotAllowed (#5)', 'register_invoice', flagshipProofs.facilitator, [flagshipProofs.facilitator, 15_000_000n, bytes(cases[0].hash)]],
  ['mandate-exceeded', 'MandateExceeded (#18)', 'register_invoice', merchant, [merchant, 250_000_000n, bytes(cases[0].hash)]],
  ['invoice-replay', 'InvoiceAlreadyUsed (#10)', 'spend_invoice', flagshipProofs.agent, [bytes(flagshipProofs.keptInvoiceId), merchant, 15_000_000n]],
  ['duplicate-refund', 'InvoiceAlreadyRefunded (#23)', 'refund_invoice', merchant, [bytes(flagshipProofs.refundedInvoiceId)]],
  ['cancelled-spend', 'InvoiceCancelled (#26)', 'spend_invoice', flagshipProofs.agent, [bytes(flagshipProofs.cancelledInvoiceId), merchant, 15_000_000n]],
  ['stranger-cancel', 'UnauthorizedCancel (#27)', 'cancel_invoice', flagshipProofs.merchant2, [flagshipProofs.merchant2, bytes(flagshipProofs.cancelledInvoiceId)]],
  ['forged-x402-auth', 'Error(Auth, InvalidAction)', 'transfer', flagshipProofs.facilitator, transferArgs],
];

test('ten business rule checks use unsigned simulations and require the expected primary error', async () => {
  for (const failing of [false, true]) {
    const observed = [];
    let recordingCount = 0;
    const result = await runSecurityDrills(withRpc({
      async simulateTransaction(tx) {
        assert.deepEqual(tx.signatures, []);
        assert.equal(tx.networkPassphrase, sdk.Networks.TESTNET);
        assert.equal(tx.operations.length, 1);
        const [{ func, auth }] = tx.operations;
        const invocation = invokeOf(tx);
        const method = String(xdrField(invocation, 'functionName'));
        const address = sdk.Address.fromScAddress(xdrField(invocation, 'contractAddress')).toString();
        assert.equal(address, method === 'transfer' ? nativeToken : contractId);
        const args = xdrField(invocation, 'args').map(sdk.scValToNative);
        if (method === 'register_invoice') {
          assert.deepEqual(args.splice(3), [ledger + 200, 16122026n, bytes(mandateId)]);
        }
        if (method === 'transfer' && auth.length === 0) {
          recordingCount++;
          assert.equal(tx.source, flagshipProofs.facilitator);
          assert.deepEqual(args, transferArgs);
          return { ...accepted, result: { ...accepted.result, auth: [transferEntry(invocation)] } };
        }
        const drill = drills.find(([, , name, source, expectedArgs]) =>
          name === method && source === tx.source && isDeepStrictEqual(args, expectedArgs));
        assert.ok(drill, `Unexpected call ${method} from ${tx.source}`);
        const [id, expected] = drill;
        observed.push(id);
        assert.equal(auth.length, method === 'transfer' ? 1 : 0);
        const code = expected.match(/#\d+/)?.[0];
        const error = code ? `Error(Contract, ${code})` : expected;
        if (failing && id === 'direct-spend') return { latestLedger: ledger, error: `Error(Contract, #1)\n${error}` };
        if (failing && id === 'mandate-exceeded') throw new Error('RPC connection reset');
        if (failing && id === 'forged-x402-auth') return { ...accepted, latestLedger: ledger + 1 };
        return { latestLedger: method === 'transfer' ? ledger + 1 : ledger, error: `HostError: ${error}` };
      },
    }));
    assert.deepEqual(observed.sort(), drills.map(([id]) => id).sort());
    assert.equal(recordingCount, 1);
    assert.equal(result.ok, !failing);
    assert.equal(result.blockedCount, failing ? 7 : 10);
    assert.equal(result.totalCount, 10);
    assert.equal(result.ledger, ledger + 1);
    assert.deepEqual(result.drills.map(({ id, expected }) => [id, expected]), drills.map(([id, expected]) => [id, expected]));
    for (const row of result.drills.filter(({ blocked }) => blocked)) {
      assert.equal(row.verdict, row.expected);
      assert.equal(row.ledger, row.id === 'forged-x402-auth' ? ledger + 1 : ledger);
    }
    if (failing) {
      const rejected = result.drills.filter(({ blocked }) => !blocked);
      assert.ok(rejected.every(({ verdict }) => verdict === 'INCONCLUSIVE'));
      assert.deepEqual(rejected.map(({ ledger }) => ledger), [ledger, null, ledger + 1]);
      assert.match(rejected[0].detail, /#1/);
      assert.match(rejected[1].detail, /RPC connection reset/);
      assert.match(rejected[2].detail, /expected rejection/);
    }
  }
});

const signer = sdk.Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7));
const invoiceIdHex = 'aB'.repeat(32);
const expiration = ledger + 40;

function unsignedTransferEntry() {
  const args = transferArgs.map((value) => sdk.nativeToScVal(value, { type: typeof value === 'string' ? 'address' : 'i128' }));
  const operation = new sdk.Contract(nativeToken).call('transfer', ...args);
  return transferEntry(xdrField(xdrField(xdrField(xdrField(operation, 'body'), 'invokeHostFunctionOp'), 'hostFunction'), 'invokeContract'));
}

const sha256 = (data) => createHash('sha256').update(data).digest();

function assertProof(proof, preimage) {
  const [invoice, signature] = xdrField(proof, 'map');
  assert.deepEqual(xdrField(proof, 'map').map((field) => String(xdrField(xdrField(field, 'key'), 'sym'))), ['invoice_id', 'signature']);
  assert.equal(Buffer.from(xdrBytes(xdrField(invoice, 'val'))).toString('hex'), invoiceIdHex.toLowerCase());
  const payloadHash = sha256(preimage);
  const digest = (id) => sha256(Buffer.concat([Buffer.from('agentpay-x402-v1'), payloadHash, Buffer.from(id, 'hex')]));
  assert.equal(xdrBytes(xdrField(signature, 'val')).length, 64);
  assert.equal(signer.verify(digest(invoiceIdHex), xdrBytes(xdrField(signature, 'val'))), true);
  assert.equal(signer.verify(digest('cd'.repeat(32)), xdrBytes(xdrField(signature, 'val'))), false);
}

test('the browser signer uses WebCrypto and signs the legacy XDR preimage without mutation', async (t) => {
  const entry = unsignedTransferEntry();
  const before = entry.toXDR('base64');
  const digest = t.mock.method(globalThis.crypto.subtle, 'digest');
  const signed = await signBrowserVaultX402Entry(sdk, {
    vaultContractId: contractId, agentKeypair: signer, invoiceIdHex, entry, validUntilLedgerSeq: expiration,
  });
  const credentials = xdrField(xdrField(signed, 'credentials'), 'address');
  assert.equal(entry.toXDR('base64'), before);
  assert.equal(xdrField(credentials, 'signatureExpirationLedger'), expiration);
  assert.deepEqual(digest.mock.calls.map(({ arguments: [algorithm] }) => algorithm), Array(3).fill('SHA-256'));
  const preimage = sdk.xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(new sdk.xdr.HashIdPreimageSorobanAuthorization({
    networkId: sha256(sdk.Networks.TESTNET), nonce: xdrField(credentials, 'nonce'),
    signatureExpirationLedger: expiration, invocation: xdrField(entry, 'rootInvocation'),
  }));
  assertProof(xdrField(credentials, 'signature'), preimage.toXDR());
});

test('the browser signer supports address-bound CAP-71 entries and an explicit network passphrase', async () => {
  const modernSdk = createRequire(new URL('../x402/package.json', import.meta.url))('@stellar/stellar-sdk');
  const { xdr } = modernSdk;
  const legacy = xdr.SorobanAuthorizationEntry.fromXdr(unsignedTransferEntry().toXDR());
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(legacy.credentials.address),
    rootInvocation: legacy.rootInvocation,
  });
  const before = entry.toXdr('base64');
  const networkPassphrase = 'agentpay browser signer test';
  const options = { vaultContractId: contractId, agentKeypair: signer, invoiceIdHex, entry,
    validUntilLedgerSeq: expiration, networkPassphrase };
  const signed = await signBrowserVaultX402Entry(modernSdk, options);
  assert.equal(entry.toXdr('base64'), before);
  const credentials = signed.credentials.addressV2;
  assert.equal(credentials.signatureExpirationLedger, expiration);
  const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorizationWithAddress(new xdr.HashIdPreimageSorobanAuthorizationWithAddress({
    networkId: sha256(networkPassphrase), nonce: credentials.nonce, address: credentials.address,
    signatureExpirationLedger: expiration, invocation: entry.rootInvocation,
  }));
  assertProof(sdk.xdr.ScVal.fromXDR(credentials.signature.toXdr()), preimage.toXdr());
  await assert.rejects(signBrowserVaultX402Entry(modernSdk, { ...options, vaultContractId: nativeToken }), /no credential node/);
});

test('the browser signer rejects invalid invoice IDs, expiry, vault credentials and passphrase', async () => {
  const entry = unsignedTransferEntry();
  const options = { vaultContractId: contractId, agentKeypair: signer, invoiceIdHex, entry,
    validUntilLedgerSeq: expiration };
  const sourceCredentials = new sdk.xdr.SorobanAuthorizationEntry({
    credentials: sdk.xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: xdrField(entry, 'rootInvocation'),
  });
  for (const [override, expected] of [
    [{ invoiceIdHex: 'ab' }, /Invoice ID/], [{ invoiceIdHex: `${invoiceIdHex}\n` }, /Invoice ID/],
    [{ validUntilLedgerSeq: 0 }, /positive u32 ledger/], [{ validUntilLedgerSeq: 0x100000000 }, /positive u32 ledger/],
    [{ vaultContractId: merchant }, /vault contract ID/], [{ vaultContractId: nativeToken }, /requested vault/],
    [{ entry: sourceCredentials }, /requested vault/], [{ networkPassphrase: '' }, /network passphrase/],
  ]) {
    await assert.rejects(signBrowserVaultX402Entry(sdk, { ...options, ...override }), expected);
  }
});

test('order fixes send the expected unsigned calls and require the exact vault answer', async () => {
  const codes = {
    'wrong-item/tier': [null, 16], 'wrong-item/product': [null, 16], 'wrong-item/price': [null, 18],
    'switch-item/tier': [26, null, 16, null], 'switch-item/product': [26, null, 16, null],
    'cancel-unpaid/tier': [26, 26, 27], 'cancel-paid/tier': [10, null], 'cancel-mistake/tier': [26, null],
  };
  const methods = {
    'wrong-item': ['register_invoice', 'register_invoice'],
    'switch-item': ['spend_invoice', 'revoke_mandate', 'register_invoice', 'register_mandate'],
    'cancel-unpaid': ['spend_invoice', 'cancel_invoice', 'cancel_invoice'],
    'cancel-paid': ['cancel_invoice', 'refund_invoice'],
    'cancel-mistake': ['spend_invoice', 'register_invoice'],
  };
  for (const [key, expected] of Object.entries(codes)) {
    const [situation, pick] = key.split('/');
    const calls = [];
    const answer = (wrong) => withRpc({
      async simulateTransaction(tx) {
        assert.equal(tx.signatures.length, 0);
        const code = expected[calls.length];
        calls.push({ method: String(xdrField(invokeOf(tx), 'functionName')), source: tx.source });
        if (wrong) return { latestLedger: ledger, error: 'HostError: Error(Contract, #3)' };
        if (calls.at(-1).method === 'revoke_mandate') return { latestLedger: ledger, result: { retval: sdk.xdr.ScVal.scvVoid() } };
        if (calls.at(-1).method === 'refund_invoice') return { latestLedger: ledger, result: { retval: sdk.nativeToScVal(15000000n, { type: 'i128' }) } };
        return code === null ? accepted : { latestLedger: ledger, error: `HostError: Error(Contract, #${code})` };
      },
    });
    const report = await previewOrderFix(answer(false), situation, { pick });
    assert.equal(report.ok, true, key);
    assert.equal(report.ledger, ledger);
    assert.deepEqual(calls.map(({ method }) => method), methods[situation], key);
    if (situation === 'switch-item') {
      assert.deepEqual(calls.map(({ source }) => source),
        [flagshipProofs.agent, flagshipProofs.owner, merchant, flagshipProofs.owner]);
    }
    calls.length = 0;
    const paused = await previewOrderFix(answer(true), situation, { pick });
    assert.equal(paused.ok, false);
    assert.ok(paused.steps.every(({ ok, verdict }) => !ok && verdict === 'INCONCLUSIVE'), key);
  }
});

test('a paid order needs the exact i128 refund amount', async () => {
  for (const [amount, type] of [[14_999_999n, 'i128'], [15_000_000n, 'u128']]) {
    const report = await previewOrderFix(withRpc({
      async simulateTransaction(tx) {
        if (String(xdrField(invokeOf(tx), 'functionName')) === 'cancel_invoice') {
          return { latestLedger: ledger, error: 'HostError: Error(Contract, #10)' };
        }
        return { latestLedger: ledger, result: { retval: sdk.nativeToScVal(amount, { type }) } };
      },
    }), 'cancel-paid');
    assert.equal(report.steps[0].ok, true);
    assert.equal(report.steps[1].verdict, 'INCONCLUSIVE');
    assert.equal(report.ok, false);
  }
});

test('order fixes require 32-byte IDs and check the ledger before accepting or refusing an invoice', async () => {
  for (const retval of [sdk.xdr.ScVal.scvBool(true), sdk.xdr.ScVal.scvBytes(Buffer.alloc(31))]) {
    for (const situation of ['wrong-item', 'switch-item']) {
      const report = await previewOrderFix(withRpc({
        async simulateTransaction() { return { latestLedger: ledger, result: { retval } }; },
      }), situation);
      assert.match(report.steps.find(step => step.id === (situation === 'wrong-item' ? 'approved-order' : 'approve-new-item')).detail, /32-byte/);
    }
  }
  for (const latestLedger of [ledger - 6, ledger + 200, 5000000000]) {
    const replies = [accepted, rejected];
    const report = await previewOrderFix(withRpc({
      async simulateTransaction() { return { ...replies.shift(), latestLedger }; },
    }), 'wrong-item');
    assert.ok(report.steps.every(step => !step.ok && step.verdict === 'INCONCLUSIVE'));
  }
});

test('order fixes reject unknown input and report an unreachable network', async () => {
  await assert.rejects(previewOrderFix(sdk, 'unknown'), /Unknown order situation/);
  await assert.rejects(previewOrderFix(sdk, 'wrong-item', { pick: 'toString' }), /Unknown order pick/);
  await assert.rejects(previewOrderFix(sdk, 'switch-item', { pick: 'price' }), /different item/);
  const report = await previewOrderFix(withRpc({
    async getLatestLedger() { throw new Error('network unreachable'); },
  }), 'cancel-paid');
  assert.equal(report.ok, false);
  assert.equal(report.ledger, null);
  assert.ok(report.steps.every(({ detail }) => detail === 'network unreachable'));
});
