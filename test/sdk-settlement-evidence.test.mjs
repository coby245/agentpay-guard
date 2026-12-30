import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createMppStellarChargeChallenge, guardedFetch, serializeMppChallenge, serializeMppReceipt, toProblemDetails,
} from '../sdk/guarded-fetch.mjs';

const network = 'stellar:testnet';
const invoiceId = 'ab'.repeat(32);
const txHash = 'cd'.repeat(32);
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64');
const quotes = {
  x402: { 'PAYMENT-REQUIRED': encode({ x402Version: 2, accepts: [
    { scheme: 'exact', amount: '10000000', asset: 'XLM', payTo: 'shop', network },
  ] }) },
  mpp: { 'WWW-Authenticate': serializeMppChallenge(createMppStellarChargeChallenge({
    id: 'order', amountStroops: '10000000', currency: 'XLM', recipient: 'shop', network,
  })) },
};
const pending = { success: false, transaction: txHash, network, errorReason: 'settlement_pending' };

async function deliver(protocol, response) {
  let gets = 0, payments = 0;
  const result = await guardedFetch('https://shop.example/product', {
    maxAmount: 2, purpose: 'signal',
    fetchImpl: async () => ++gets === 1
      ? new Response(null, { status: 402, headers: quotes[protocol] }) : response,
    pay: async () => {
      payments++;
      const headers = protocol === 'mpp' ? { Authorization: 'Payment fixture' } : { 'PAYMENT-SIGNATURE': 'fixture' };
      return { receipt: { invoiceId }, headers };
    },
  });
  assert.equal(payments, 1);
  assert.equal(gets, 2);
  return result;
}

function checkUnconfirmed(result) {
  assert.equal(result.decision, 'reject');
  assert.equal(result.code, 'PaymentOutcomeUncertain');
  const problem = toProblemDetails(result);
  assert.equal(problem.paymentUncertain, true);
  assert.equal(problem.signedStroops, 'unknown_reconcile_before_retry');
  assert.equal(problem.invoiceId, invoiceId);
  assert.equal(result.receipt?.txHash ?? result.receipt?.transaction ?? result.receipt?.reference, txHash);
}

test('x402 HTTP 202 retains the transaction from a pending settlement in the signed GET body', async () => {
  checkUnconfirmed(await deliver('x402', Response.json({ settle: pending }, { status: 202 })));
});

test('x402 HTTP 503 retains the pending transaction header even when the body is lost', async () => {
  checkUnconfirmed(await deliver('x402', new Response(null, {
    status: 503, headers: { 'PAYMENT-RESPONSE': encode(pending) },
  })));
});

for (const protocol of ['x402', 'mpp']) {
  test(protocol + ' HTTP 503 failed payment with a lookup hash must not be reported as settled', async () => {
    checkUnconfirmed(await deliver(protocol, Response.json({ paymentState: 'failed', txHash }, { status: 503 })));
  });

  test(protocol + ' HTTP 202 submitted payment keeps the transaction for reconciliation', async () => {
    checkUnconfirmed(await deliver(protocol, Response.json({ paymentState: 'submitted', txHash }, { status: 202 })));
  });

  test(protocol + ' HTTP 503 with a confirmed header and a lost body keeps proof of settlement', async () => {
    const headers = protocol === 'x402'
      ? { 'PAYMENT-RESPONSE': encode({ success: true, network, transaction: txHash }) }
      : { 'Payment-Receipt': serializeMppReceipt({
        method: 'stellar', reference: txHash, timestamp: '2026-12-30T12:00:00Z', status: 'success',
      }) };
    const result = await deliver(protocol, new Response(null, { status: 503, headers }));
    assert.equal(result.code, 'DeliveryVerificationFailed');
    assert.equal(toProblemDetails(result).signedStroops, 'settled_see_receipt');
    assert.equal(result.receipt.invoiceId, invoiceId);
    assert.equal(result.settle?.transaction ?? result.mppReceipt?.reference, txHash);
  });
}
