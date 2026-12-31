import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createMppStellarChargeChallenge, guardedFetch, serializeMppChallenge, serializeMppReceipt, toProblemDetails,
} from '../sdk/guarded-fetch.mjs';

const invoiceId = 'ab'.repeat(32);
const txHash = 'cd'.repeat(32);
const network = 'stellar:testnet';
const challenge = createMppStellarChargeChallenge({
  id: 'challenge', amountStroops: '10000000', currency: 'XLM', recipient: 'shop', network,
});
const requirement = { scheme: 'exact', amount: '10000000', asset: 'XLM', payTo: 'shop', network };
const encoded = value => Buffer.from(JSON.stringify(value)).toString('base64');
const quotes = {
  mpp: { 'WWW-Authenticate': serializeMppChallenge(challenge) },
  x402: { 'PAYMENT-REQUIRED': encoded({ x402Version: 2, accepts: [requirement] }) },
};
const signatures = {
  mpp: { Authorization: 'Payment private-credential' },
  x402: new Headers({ 'pAyMent-Signature': 'private-credential' }),
};
const mppReceipt = { method: 'stellar', status: 'success', timestamp: new Date().toISOString(), reference: txHash };
const settle = { success: true, network, transaction: txHash };
const proofs = {
  mpp: { 'Payment-Receipt': serializeMppReceipt(mppReceipt) },
  x402: { 'PAYMENT-RESPONSE': encoded(settle) },
};
const lost = () => { throw new Error('connection lost'); };

async function purchase(protocol, deliver, payment = {}) {
  let gets = 0, callbacks = 0;
  const result = await guardedFetch('https://shop.example/paid', {
    maxAmount: 2, purpose: 'signal', maxBodyBytes: 512, bodyTimeoutMs: 40,
    fetchImpl: async (_, init) => {
      if (++gets === 1) return new Response(null, { status: 402, headers: quotes[protocol] });
      return deliver(init);
    },
    pay: () => {
      callbacks++;
      return {
        receipt: { protocol, invoiceId, challengeId: challenge.id }, headers: signatures[protocol], ...payment,
      };
    },
  });
  assert.equal(gets, 2);
  assert.equal(callbacks, 1);
  assert.doesNotMatch(JSON.stringify(result), /private-credential/);
  return result;
}

function uncertain(result) {
  assert.equal(result.decision, 'reject');
  assert.equal(result.receipt.invoiceId, invoiceId);
  for (const value of [result, toProblemDetails(result)]) {
    assert.equal(value.code, 'PaymentOutcomeUncertain');
    assert.equal(value.paymentUncertain, true);
    assert.equal(value.status, 504);
    assert.equal(value.signedStroops, 'unknown_reconcile_before_retry');
    assert.equal(value.enforcementLayer, 'settlement_confirmation');
    assert.equal(value.invoiceId, invoiceId);
  }
  assert.match(result.reason, /before retrying/i);
}

function deliveryFailed(result) {
  assert.equal(result.code, 'DeliveryVerificationFailed');
  const problem = toProblemDetails(result);
  assert.equal(problem.paymentUncertain, false);
  assert.equal(problem.signedStroops, 'settled_see_receipt');
}

for (const protocol of ['mpp', 'x402']) {
  const badProof = protocol === 'mpp' ? { 'Payment-Receipt': 'broken' } : { 'PAYMENT-RESPONSE': 'broken' };
  for (const [label, deliver] of [
    ['lost response', lost],
    ['missing response', () => undefined],
    ['HTTP failure', () => Response.json({ error: 'busy' }, { status: 503 })],
    ['another challenge', () => new Response(null, { status: 402, headers: quotes[protocol] })],
    ['truncated JSON', () => new Response('{"ok":')],
    ['invalid receipt', () => Response.json({}, { headers: badProof })],
    ['oversized body', () => new Response(' '.repeat(513))],
    ['stalled body', () => new Response(new ReadableStream())],
  ]) {
    test(`${protocol} signed GET with ${label} needs reconciliation`, async () => {
      uncertain(await purchase(protocol, deliver));
    });
  }

  test(`${protocol} keeps settlement evidence even if delivery cannot be read`, async () => {
    for (const status of [200, 503]) {
      const result = await purchase(protocol, () => new Response('{', { status, headers: proofs[protocol] }));
      deliveryFailed(result);
      assert.equal(result.receipt.invoiceId, invoiceId);
      if (protocol === 'mpp') assert.deepEqual(result.mppReceipt, mppReceipt);
      else assert.deepEqual(result.settle, settle);
    }
  });

  test(`${protocol} keeps payment proof when the delivery stream is locked`, async () => {
    const response = Response.json({}, { headers: proofs[protocol] });
    const reader = response.body.getReader();
    try {
      deliveryFailed(await purchase(protocol, () => response));
    } finally {
      reader.releaseLock();
    }
  });

  test(`${protocol} signed GET rejects incomplete HTTP 200 replies but accepts goods without a receipt header`, async () => {
    for (const body of [
      { ok: false }, { paymentState: 'expired_unsubmitted', invoiceId }, { status: 'failed' },
      { paymentState: 'settlement_failed', txHash }, { receipt: { ok: false } }, { invoiceId },
      { paymentState: 'declined' }, { paymentState: 'cancelled' }, { error: 'Payment refused' },
    ]) uncertain(await purchase(protocol, () => Response.json(body)));
    for (const goods of [{ invoiceId, forecast: 'rain' }, []]) {
      const result = await purchase(protocol, () => Response.json(goods));
      assert.equal(result.decision, 'allow');
      assert.deepEqual(result.data, goods);
    }
  });

  test(`${protocol} paid product data can contain an order-like status`, async () => {
    for (const goods of [{ flight: 'VN1', status: 'cancelled' }, { status: 'pending', forecast: 'rain' }]) {
      const result = await purchase(protocol, () => Response.json(goods, { headers: proofs[protocol] }));
      assert.equal(result.decision, 'allow');
      assert.deepEqual(result.data, goods);
    }
  });

  test(`${protocol} proof confirms payment even when HTTP 200 reports a delivery failure`, async () => {
    const result = await purchase(protocol, () => Response.json({ ok: false }, { headers: proofs[protocol] }));
    deliveryFailed(result);
    assert.equal(result.settle?.transaction ?? result.mppReceipt?.reference, txHash);
  });

  test(`${protocol} confirmed checkout stays settled on a lost GET`, async () => {
    for (const payment of [{ txHash }, { settle }, { paymentState: 'confirmed' }, { receipt: mppReceipt }]) {
      deliveryFailed(await purchase(protocol, lost, payment));
    }
  });

  test(`${protocol} keeps the transaction hash for an uncertain HTTP 202 signed GET`, async () => {
    const result = await purchase(protocol, () => Response.json({ uncertain: true, txHash }, { status: 202 }));
    uncertain(result);
    assert.equal(result.receipt.txHash, txHash);
  });

  test(`${protocol} distinguishes a settled transaction from a pending hash`, async () => {
    const reply = body => () => Response.json(body, { status: 503 });
    const settled = await purchase(protocol, reply({ txHash }));
    deliveryFailed(settled);
    assert.equal(settled.receipt.txHash, txHash);
    const pending = await purchase(protocol, reply({ txHash, paymentUncertain: true }));
    uncertain(pending);
    assert.equal(pending.receipt.txHash, txHash);
  });
}

test('a challenge ID can accompany a signed GET but cannot confirm settlement', async () => {
  const receipt = { protocol: 'mpp', challengeId: challenge.id };
  const result = await purchase('mpp', lost, { receipt });
  assert.equal(result.code, 'PaymentOutcomeUncertain');
  assert.deepEqual(result.receipt, receipt);
  uncertain(await purchase('mpp', lost, { receipt, invoiceId }));
});

test('a failed x402 settlement cannot confirm delivery of a signed payment', async () => {
  const headers = { 'PAYMENT-RESPONSE': encoded({ ...settle, success: false }) };
  uncertain(await purchase('x402', () => Response.json({}, { status: 402, headers })));
  uncertain(await purchase('x402', () => Response.json({ settle: { ...settle, success: false } })));
  const corrupt = { 'PAYMENT-RESPONSE': '!' + encoded(settle) };
  uncertain(await purchase('x402', () => Response.json({}, { status: 503, headers: corrupt })));
});

test('an x402 settlement in an error body can confirm payment', async () => {
  for (const body of [settle, { settle }, { receipt: settle }]) {
    const result = await purchase('x402', () => Response.json(body, { status: 503 }));
    deliveryFailed(result);
    assert.equal(result.settle.transaction, txHash);
  }
});

test('a transaction in an HTTP 503 settlement error is a lookup ID', async () => {
  for (const body of [{ transaction: txHash, errorReason: 'unexpected_settle_error' }, { transaction: txHash }]) {
    const result = await purchase('x402', () => Response.json(body, { status: 503 }));
    uncertain(result);
    assert.equal(result.receipt.txHash, txHash);
  }
});

test('pending payments stay uncertain even with a hash or HTTP 200', async () => {
  for (const body of [
    { paymentUncertain: true }, { paymentState: 'submitted', txHash },
    { status: 'pending', txHash }, { receipt: { txHash, paymentUncertain: true } },
  ]) {
    for (const status of [200, 503]) uncertain(await purchase('mpp', () => Response.json(body, { status })));
  }
});

test('reconciliation keeps the invoice even when only the second GET reports it', async () => {
  const payment = { receipt: { challengeId: challenge.id } };
  uncertain(await purchase('mpp', () => Response.json({ invoiceId }, { status: 503 }), payment));
  const result = await purchase('x402', lost, { receipt: invoiceId, invoiceId });
  assert.equal(result.code, 'PaymentOutcomeUncertain');
  assert.equal(result.invoiceId, invoiceId);
});

test('refusing to send a mismatched signed request does not claim a payment', async () => {
  for (const mismatch of [{ amount: 2 }, { finalQuote: 2 }]) {
    let gets = 0;
    const result = await guardedFetch('https://shop.example/paid', {
      maxAmount: 2, purpose: 'signal',
      fetchImpl: () => { gets++; return new Response(null, { status: 402, headers: quotes.mpp }); },
      pay: () => ({ receipt: { invoiceId }, headers: signatures.mpp, ...mismatch }),
    });
    assert.equal(gets, 1);
    assert.equal(result.decision, 'reject');
    assert.equal(toProblemDetails(result).signedStroops, '0');
    assert.equal(toProblemDetails(result).paymentUncertain, false);
  }
});

for (const status of [402, 408, 409]) test(`HTTP ${status} after a signed checkout keeps the payment uncertain`, async () => {
  for (const protocol of ['x402', 'mpp']) {
    let gets = 0;
    const result = await guardedFetch('https://shop.example/paid', {
      maxAmount: 2, purpose: 'signal',
      fetchImpl: async () => { gets++; return new Response(null, { status: 402, headers: quotes[protocol] }); },
      pay: () => ({ status, invoiceId, receipt: null, settle: null, headers: signatures[protocol] }),
    });
    assert.equal(gets, 1);
    assert.equal(result.code, 'PaymentOutcomeUncertain');
    assert.equal(result.invoiceId, invoiceId);
    assert.equal(toProblemDetails(result).paymentUncertain, true);
  }
});
