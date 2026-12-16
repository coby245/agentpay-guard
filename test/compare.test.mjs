import assert from 'node:assert/strict';
import test from 'node:test';
import * as sdk from '@stellar/stellar-sdk';
import { cases, contractId, mandateId, merchant, runComparison, comparisonStatus, mandateExpiry } from '../live/compare.mjs';
import { computePurchaseCommitment, premiumSignalCommitment } from '../sdk/purchase-commitment.mjs';

const ledger = 6276148;
const accepted = {
  latestLedger: ledger,
  result: { retval: sdk.xdr.ScVal.scvBytes(Buffer.alloc(32)) },
};
const rejected = {
  latestLedger: ledger,
  error: 'HostError: Error(Contract, #16)',
};

function withRpc(methods) {
  class Server {
    constructor(url, { timeout }) {
      assert.equal(url, 'https://soroban-testnet.stellar.org');
      assert.equal(timeout, 10_000);
    }

    async getLatestLedger() {
      return { sequence: ledger };
    }

    async getAccount(address) {
      assert.equal(address, merchant);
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
  const base = premiumSignalCommitment({
    merchant,
    asset: sdk.Asset.native().contractId(sdk.Networks.TESTNET),
    amountBoundStroops: '30000000',
    expiryLedger: 7275845,
  });
  const descriptors = [base, { ...base, query: 'tier=pro' }, { ...base, sku: base.sku + '-pro' }];
  assert.deepEqual(cases.map(({ name }) => name), ['approved', 'query', 'sku']);
  assert.deepEqual(cases.map(({ hash }) => hash), descriptors.map(computePurchaseCommitment));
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
  }));

  for (const [index, tx] of transactions.entries()) {
    const { func } = tx.operations[0];
    const invocation = func.invokeContract();
    assert.equal(tx.operations.length, 1);
    assert.equal(tx.networkPassphrase, sdk.Networks.TESTNET);
    assert.equal(tx.source, merchant);
    assert.equal(tx.sequence, '43');
    assert.deepEqual(tx.signatures, []);
    assert.equal(sdk.Address.fromScAddress(invocation.contractAddress()).toString(), contractId);
    assert.equal(invocation.functionName().toString(), 'register_invoice');
    assert.deepEqual(invocation.args().map((arg) => sdk.scValToNative(arg)), [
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

test('public comparison evidence agrees with the hash fixtures and historical payments', async () => {
  const { readFile } = await import('node:fs/promises');
  const { simulation, earlierTransactions } = JSON.parse(
    await readFile(new URL('../docs/evidence-v61.json', import.meta.url), 'utf8'));
  assert.equal(simulation.contract, contractId);
  assert.equal(simulation.mandate, mandateId);
  assert.equal(simulation.merchant, merchant);
  assert.equal(simulation.signed, false);
  assert.equal(simulation.submitted, false);
  assert.equal(comparisonStatus(simulation.results), 'MATCH');
  const [approval, invoice, payment, x402] = earlierTransactions;
  assert.deepEqual(earlierTransactions.map(t => t.method), ['register_mandate','register_invoice','spend_invoice','transfer']);
  assert.ok([approval, invoice, payment].every(t => t.contract === contractId && t.successful));
  assert.equal(approval.args[1], cases[0].hash);
  assert.equal(invoice.args[2], cases[0].hash);
  assert.equal(invoice.args[5], mandateId);
  assert.equal(Number(payment.movements[0].amount), simulation.amountStroops / 1e7);
  assert.equal(x402.movements[0].asset_code, 'USDC');
  assert.equal(Number(x402.movements[0].amount), 0.01);
});
