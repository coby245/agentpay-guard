import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { bytes32, rawKey, symbol, xdr } from '../scripts/verify-shop-pilot.mjs';
import { verifySameInvoice } from '../scripts/verify-same-invoice.mjs';

const evidence = JSON.parse(readFileSync(new URL('../docs/evidence-same-invoice.json', import.meta.url), 'utf8'));
const vault = xdr(1, rawKey(evidence.vault));

function horizon(change = () => {}) {
  return async url => {
    const [entry, success] = url.includes(evidence.paid.hash) ? [evidence.paid, true] : [evidence.refused, false];
    const op = {
      transaction_successful: success,
      transaction: {
        hash: entry.hash, successful: success, ledger: evidence.ledger, source_account: entry.feePayer,
        envelope_xdr: xdr(6, vault, 16, 1, 2, symbol('Invoice'), bytes32(evidence.invoiceId), 1).toString('base64'),
      },
      parameters: [xdr(0), symbol('transfer'), xdr(18, vault), xdr(18, 0, 0, rawKey(evidence.shop)), xdr(10, 0, 0, 0, 500_000)]
        .map(value => ({ value: value.toString('base64') })),
      asset_balance_changes: success ? [{ from: evidence.vault, to: evidence.shop, amount: evidence.amountXlm }] : null,
    };
    change(op, success);
    return Response.json({ _embedded: { records: [op] } });
  };
}

test('one of two payments for the same invoice succeeds in the recorded ledger', async () => {
  await verifySameInvoice(evidence, horizon());
});

test('the check rejects a second payment, another ledger or another invoice', async () => {
  for (const [change, message] of [
    [(op, ok) => { if (!ok) op.transaction.successful = op.transaction_successful = true; }, /wrong transaction result/],
    [(op, ok) => { if (!ok) op.asset_balance_changes = [{}]; }, /wrong number of transfers/],
    [(op, ok) => { if (!ok) op.transaction.ledger++; }, /wrong ledger/],
    [op => { op.transaction.envelope_xdr = ''; }, /wrong vault or invoice/],
  ]) await assert.rejects(verifySameInvoice(evidence, horizon(change)), message);
});

test('an unavailable Horizon is not reported as wrong evidence', async () => {
  await assert.rejects(verifySameInvoice(evidence, async () => new Response('', { status: 503 })), { unavailable: true });
  await assert.rejects(verifySameInvoice(evidence, async () => new Response('', { status: 404 })), { unavailable: false });
});
