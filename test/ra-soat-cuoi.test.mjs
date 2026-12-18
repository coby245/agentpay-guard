import assert from 'node:assert/strict';
import { getRandomValues } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as stellar from '@stellar/stellar-sdk';
import * as x402Stellar from '../x402/node_modules/@stellar/stellar-sdk/lib/esm/index.js';
import { encodePaymentRequiredHeader } from '../x402/node_modules/@x402/core/dist/esm/http/index.mjs';
import { x402Client } from '../x402/node_modules/@x402/fetch/dist/esm/index.mjs';
import { computePurchaseCommitment, premiumSignalCommitment } from '../sdk/purchase-commitment.mjs';
import {
  approvedTodayFromAudit, gatePayment, reconcileReservations, VAULT_CONTRACT_ID,
} from '../x402/policy-gate.mjs';

const directory = mkdtempSync(fileURLToPath(new URL('../.ra-soat-cuoi-', import.meta.url)));
process.env.AGENTPAY_DATA_DIR = directory;
after(() => rmSync(directory, { recursive: true, force: true }));

const { createInvoice } = await import('../src/merchant.mjs');
const { processRefund, resolveRefundWithEvidence } = await import('../src/refunds.mjs');
const { createApp } = await import('../src/server.mjs');
const { payXLM, horizon } = await import('../src/stellar.mjs');
const { store } = await import('../src/store.mjs');

const merchant = stellar.Keypair.random();
const payer = stellar.Keypair.random();
const hash = () => Buffer.from(getRandomValues(new Uint8Array(32))).toString('hex');

test('local API returns HTTP 400 for a malformed request target', async () => {
  const { server } = await createApp({ wallets: { agent: payer, merchant }, deployment: null });
  const [handleRequest] = server.listeners('request');
  const received = {};
  await handleRequest({ method: 'GET', url: 'http://' }, {
    writeHead(status) { received.status = status; },
    end(body) { received.body = JSON.parse(body); },
  });
  assert.deepEqual(received, { status: 400, body: { error: 'Invalid request URL' } });
});

function pendingRefund() {
  const order = createInvoice(merchant.publicKey());
  const all = store.invoices();
  const paymentHash = hash();
  Object.assign(all[order.id], {
    payment: { txHash: paymentHash, payer: payer.publicKey(), state: 'confirmed' },
    redeemedTxHash: paymentHash,
    delivery: 'unavailable',
    refund: { status: 'pending', txHash: null },
  });
  store.saveInvoices(all);
  return all[order.id];
}

test('native refund keeps the preparation another worker recorded first', async () => {
  const order = pendingRefund();
  const firstHash = hash();
  const secondHash = hash();
  let reachedSubmission = false;
  await processRefund(order.id, merchant, {
    nativeRefund: async ({ beforeSubmit }) => {
      const all = store.invoices();
      all[order.id].refund.txHash = firstHash;
      store.saveInvoices(all);

      beforeSubmit(secondHash);
      reachedSubmission = true;
    },
  });
  assert.equal(reachedSubmission, false);
  assert.equal(store.invoices()[order.id].refund.txHash, firstHash);
});

test('manual refund needs a complete list of transaction operations', async () => {
  const order = pendingRefund();
  const refundHash = hash();
  await assert.rejects(resolveRefundWithEvidence(order.id, refundHash, merchant.publicKey(), {
    lookup: async () => ({
      tx: {
        hash: refundHash, successful: true, created_at: new Date().toISOString(), operation_count: 2,
      },
      operations: [{
        type: 'payment', asset_type: 'native', amount: String(order.priceXLM),
        from: merchant.publicKey(), to: payer.publicKey(),
      }],
    }),
  }), { statusCode: 402 });
  assert.equal(store.invoices()[order.id].refund.status, 'pending');
});

test('native payment retries preserve uncertainty after a lost submission response', async (t) => {
  t.mock.method(horizon, 'loadAccount', async () => new stellar.Account(payer.publicKey(), '100'));
  t.mock.method(stellar.Transaction.prototype, 'sign', () => {});
  const firstError = new Error('Submission response lost');
  const retryError = Object.assign(new Error('Sequence rejected'), {
    response: { data: { extras: { result_codes: { transaction: 'tx_bad_seq' } } } },
  });
  let attempts = 0;
  t.mock.method(horizon, 'submitTransaction', async () => { throw ++attempts === 1 ? firstError : retryError; });

  await assert.rejects(payXLM({
    fromKeypair: payer, destination: merchant.publicKey(), amountXLM: 1,
  }), (error) => error === firstError);
  assert.equal(attempts, 2);
});

test('confirmed x402 spend remains charged to its mandate after UTC midnight', async (t) => {
  const asset = stellar.StrKey.encodeContract(Buffer.alloc(32, 2));
  const mandateId = hash();
  const commitment = premiumSignalCommitment({
    merchant: merchant.publicKey(), asset, amountBoundStroops: '100', expiryLedger: 100,
    origin: 'http://localhost:4107', path: '/api/premium-signal',
  });
  const state = {
    owner: merchant.publicKey(), agent: payer.publicKey(), token: asset, paused: false,
    per_tx_cap: 300n, daily_cap: 300n, spent_today: 0n, remaining_today: 300n, balance: 300n,
  };
  const mandate = {
    merchant: merchant.publicKey(), purpose_hash: Buffer.from(computePurchaseCommitment(commitment), 'hex'),
    max_amount: 100n, spent: 0n, expiry_ledger: 100, revoked: false,
  };
  const { rpc, Account, nativeToScVal } = x402Stellar;
  const views = {
    get_state: state, is_allowed: true, get_merchant_cap: 0n,
    get_merchant_spent_today: 0n, get_mandate: mandate, balance: 300n,
  };
  t.mock.method(rpc.Server.prototype, 'getAccount', async () => new Account(payer.publicKey(), '0'));
  t.mock.method(rpc.Server.prototype, 'getLatestLedger', async () => ({ sequence: 1 }));
  t.mock.method(rpc.Server.prototype, 'simulateTransaction', async (tx) => {
    const method = tx.operations[0].func.invokeContract.functionName.toString();
    assert.ok(Object.hasOwn(views, method));
    return { result: { retval: nativeToScVal(views[method]) } };
  });
  t.mock.method(rpc.Server.prototype, 'sendTransaction', () => assert.fail('Submission is forbidden'));

  const auditPath = join(directory, 'mandate.jsonl');
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const reservationId = 'yesterday';
  const events = [{
    at: yesterday, decision: 'reserved', reservationId, amountStroops: '100',
    payTo: merchant.publicKey(), vault: VAULT_CONTRACT_ID, mandateId,
  }, { at: yesterday, decision: 'confirmed', reservationId }];
  writeFileSync(auditPath, events.map((event) => JSON.stringify(event) + '\n').join(''));

  const request = {
    sourcePub: payer.publicKey(), amountStroops: 1n, payTo: merchant.publicKey(),
    asset, network: 'stellar:testnet', mandateId, commitment, auditPath,
  };
  await assert.rejects(gatePayment(request), /mandate budget exceeded/);
});

test('x402 keeps a dispatched reservation across restart and expiry until reconciliation', () => {
  const auditPath = join(directory, 'dispatched.jsonl');
  const before = new Date('2026-12-17T23:58:00Z');
  const after = new Date('2026-12-18T00:03:00Z');
  const payTo = merchant.publicKey();
  const events = [{
    at: before.toISOString(), decision: 'reserved', reservationId: 'dispatch',
    expiresAt: '2026-12-18T00:00:00Z', amountStroops: '100', payTo,
  }, { at: before.toISOString(), decision: 'submitted', reservationId: 'dispatch' }];
  writeFileSync(auditPath, events.map((event) => JSON.stringify(event) + '\n').join(''));
  assert.deepEqual(reconcileReservations(auditPath, after), []);
  assert.equal(approvedTodayFromAudit(payTo, after, auditPath).total, 100n);
});

for (const scenario of ['selection', 'origin', 'lost response']) {
  test('legacy x402 ' + scenario, async (t) => {
    const agentUrl = new URL('../x402/agent.mjs?ra-soat-cuoi', import.meta.url).href;
    const gateMock = 'data:text/javascript,' + encodeURIComponent(`
      export class PolicyBlockedError extends Error {}
      export function confirmReservation() {}
      export function releaseReservation() { globalThis.auditTest.push('released'); }
      export function markReservationSubmitted() { globalThis.auditTest.push('submitted'); }
      export async function gatePayment({ amountStroops }) {
        if (globalThis.auditTest) return { reservationId: 'reserved' };
        throw new Error('Checked amount: ' + amountStroops);
      }
    `);
    const hook = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (context.parentURL === agentUrl && specifier === './policy-gate.mjs') {
          return { url: gateMock, shortCircuit: true };
        }
        return nextResolve(specifier, context);
      },
    });
    t.after(() => hook.deregister());
    const { payOnce } = await import(agentUrl);
    const originalSecret = process.env.AGENT_SECRET;
    process.env.AGENT_SECRET = payer.secret();
    t.after(() => {
      if (originalSecret === undefined) delete process.env.AGENT_SECRET;
      else process.env.AGENT_SECRET = originalSecret;
    });
    const offer = {
      scheme: 'exact', network: 'stellar:testnet', amount: '100', payTo: merchant.publicKey(),
      asset: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
      maxTimeoutSeconds: 60,
    };
    const fetchMock = t.mock.method(globalThis, 'fetch', async (_url, options) => {
      if (options?.headers) throw new Error('Paid response lost');
      return new Response(null, { status: 402, headers: {
        'Payment-Required': encodePaymentRequiredHeader({
          x402Version: 2, accepts: [{ ...offer, scheme: 'not-supported', amount: '1' }, offer],
        }),
      } });
    });
    if (scenario === 'origin') {
      await assert.rejects(payOnce('http://localhost:4107'), /differs from buyer commitment/);
      assert.equal(fetchMock.mock.callCount(), 0);
    } else if (scenario === 'lost response') {
      globalThis.auditTest = [];
      t.after(() => { delete globalThis.auditTest; });
      const transaction = new stellar.TransactionBuilder(new stellar.Account(payer.publicKey(), '0'), {
        fee: '100', networkPassphrase: stellar.Networks.TESTNET,
      }).addOperation(stellar.Operation.payment({
        destination: merchant.publicKey(), asset: stellar.Asset.native(), amount: '1',
      })).setTimeout(60).build().toXDR();
      t.mock.method(x402Client.prototype, 'createPaymentPayload', async () => ({
        x402Version: 2, accepted: offer, payload: { transaction },
      }));
      await assert.rejects(payOnce('http://localhost:4030'), /Paid response lost/);
      assert.deepEqual(globalThis.auditTest, ['submitted']);
    } else {
      await assert.rejects(payOnce('http://localhost:4030'), /Checked amount: 100/);
    }
  });
}
