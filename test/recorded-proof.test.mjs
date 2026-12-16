import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { premiumSignalCommitment, verifyPurchaseCommitment } from '../sdk/purchase-commitment.mjs';

test('reference verifier points to the recorded 0.5 XLM invoice and its v1 mandate', () => {
  const html = readFileSync(new URL('../live/index.html', import.meta.url), 'utf8');
  const d = JSON.parse(readFileSync(new URL('../deployment.json', import.meta.url)));
  // A local redeploy can replace deployment.json. Keep the public snapshot fixed.
  const id = 'a0a8a6636d77cc90313777c8a2529275d28197498a14ff389bef90ff2e531c6c';
  assert.ok(html.includes("const MANDATE_ID = '" + id + "'"));
  assert.ok(html.includes("const PAID_INVOICE_ID = 'a4253efd75defae32b582f8b94754334bb24de011d2fed8552b9d6c2ca8b9d61'"));
  assert.ok(html.includes('BigInt(5000000)'));
  if (d.demoMandate?.mandateId === id) {
    const result = verifyPurchaseCommitment(d.demoMandate.commitment, d.demoEvidence.commitmentHash);
    assert.equal(result.ok, true);
    assert.equal(result.version, 1);
    assert.ok(html.includes(d.demoEvidence.mandateInvoiceSpend));
  }
});

test('reconstruct the recorded v2 judge purchase from ledger 6275846', () => {
  const descriptor = premiumSignalCommitment({
    merchant: 'GAWZBGUSQIBENBJSAFESBBLLI272OWDHOB3UYOD5XBFGJLIVXFO36DCM',
    asset: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    expiryLedger: 7275845,
    amountBoundStroops: '30000000',
  });
  const expected = 'ce7da7c588f92a4455617b81b2a67b2dc09c4f60fa32f764cc19aad278465dbe';
  const result = verifyPurchaseCommitment(descriptor, expected, { amountStroops: 15000000n });
  assert.equal(result.version, 2);
  assert.equal(result.ok, true);
  assert.equal(verifyPurchaseCommitment({ ...descriptor, query: 'tier=pro' }, expected).ok, false);
});
