import test from 'node:test';
import assert from 'node:assert/strict';
import { runAgentTask } from '../src/agent-loop.mjs';

const txHash = 'e1'.repeat(32);
const invoice = { id: 'local-1', priceXLM: 1.5, destination: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF' };
const inputs = {
  taskText: 'Buy XLM market signal, budget max 3 XLM',
  env: {},
  fetchQuote: async () => ({ status: 402, invoice }),
  contractSpend: async () => ({ ok: true, txHash, localInvoiceId: invoice.id }),
};

test('keep both identifiers when settlement remains unknown, without attempting delivery', async () => {
  let deliveries = 0;
  const result = await runAgentTask({
    ...inputs,
    contractSpend: async () => ({ ok: false, txHash, localInvoiceId: 'saved-1', error: 'NOT_FOUND' }),
    redeem: async () => { deliveries++; },
  });
  assert.equal(deliveries, 0);
  assert.equal(result.ok, false);
  assert.equal(result.txHash, txHash);
  assert.equal(result.invoiceId, 'saved-1');
});

for (const status of [200, 204]) {
  test('empty delivery with HTTP ' + status + ' retains the payment and never claims data was released', async () => {
    const result = await runAgentTask({ ...inputs, redeem: async () => ({ status, data: null, invoiceId: invoice.id }) });
    assert.equal(result.ok, false);
    assert.equal(result.data, null);
    assert.equal(result.txHash, txHash);
    assert.equal(result.invoiceId, invoice.id);
    assert.match(result.report, /delivery unconfirmed/i);
  });
}

test('a reported submission timeout with a transaction ID is not a definitive refusal', async () => {
  const result = await runAgentTask({
    ...inputs,
    contractSpend: async () => { throw Object.assign(new Error('Confirmation timeout'), { txHash }); },
  });
  assert.equal(result.ok, false);
  assert.notEqual(result.blocked, true);
  assert.equal(result.invoiceId, invoice.id);
  assert.equal(result.txHash, txHash);
  assert.match(result.report, /unconfirmed/i);
});

for (const mode of ['throw', 'return']) {
  test('unconfirmed payment without a hash keeps the invoice on ' + mode, async () => {
    for (const details of [
      { paymentUncertain: true, invoiceId: 'order-2' },
      { code: 'PaymentOutcomeUncertain', localInvoiceId: 'saved-2' },
      { paymentUncertain: true },
    ]) {
      const result = await runAgentTask({
        ...inputs,
        contractSpend: () => {
          if (mode === 'throw') throw Object.assign(new Error('Lost reply'), details);
          return { ok: false, ...details };
        },
      });
      assert.equal(result.ok, false);
      assert.notEqual(result.blocked, true);
      assert.equal(result.paymentUncertain, true);
      assert.equal(result.invoiceId, details.localInvoiceId ?? details.invoiceId ?? invoice.id);
      assert.equal(result.txHash, null);
      assert.match(result.report, /check .*before/i);
      assert.doesNotMatch(JSON.stringify(result.trace), /no funds moved|blocked/i);
    }
  });
}

test('a missing receipt must not be reported as an executed purchase without a redemption callback', async () => {
  const result = await runAgentTask({ ...inputs, contractSpend: async () => ({ ok: true }) });
  assert.equal(result.ok, false);
  assert.equal(result.missingReceipt, true);
  assert.equal(result.invoiceId, invoice.id);
});

test('a raw product object is still deliverable and receipt recovery never calls pay again', async () => {
  const payload = { signal: 'neutral' };
  const result = await runAgentTask({ ...inputs, redeem: async () => payload });
  assert.equal(result.ok, true);
  assert.deepEqual(result.data, payload);
  let pays = 0;
  const recovered = await runAgentTask({
    ...inputs, existingReceipt: { invoiceId: invoice.id, txHash },
    contractSpend: async () => { pays++; },
    checkReceipt: async () => ({ status: 200, data: payload, txHash }),
  });
  assert.equal(pays, 0);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.reusedReceipt, true);
});