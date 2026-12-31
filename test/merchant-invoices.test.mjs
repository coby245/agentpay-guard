import assert from 'node:assert/strict';
import test from 'node:test';
import { Account, Keypair, nativeToScVal, SorobanDataBuilder, StrKey, xdr } from '@stellar/stellar-sdk';
import { createInvoiceDesk, INVOICE_PATH, isGuardVault } from '../sdk/merchant-invoices.mjs';
import { registerInvoice, rpc } from '../src/contract.mjs';
import { computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';
import { acquireFeePayer, FeePayerBusy } from '../x402/fee-payer.mjs';
import { startLocalMppChargeServer, TESTNET_CAIP2 } from '../x402/vault-mpp.mjs';
import { vaultCode } from './vault-code-fixture.mjs';

const vault = StrKey.encodeContract(Buffer.alloc(32, 2)), asset = StrKey.encodeContract(Buffer.alloc(32, 3));
const merchantKeypair = Keypair.random(), merchant = merchantKeypair.publicKey();
const url = 'https://shop.example/signal?b=2&a=1';
const request = { vault, mandateId: 'ab'.repeat(32), url, amountBoundStroops: '20000000', expiryLedger: '3000' };
const approved = sku => computePurchaseCommitment({
  version: 2, network: 'stellar:testnet', asset, merchant, method: 'GET', origin: 'https://shop.example', path: '/signal',
  query: 'a=1&b=2', sku, bodyHash: '', amountBoundStroops: '20000000', expiryLedger: '3000',
});

function desk({ sku = 'daily-signal', published = true, buyerSku = 'daily-signal', ...api } = {}) {
  const state = { ledger: 1000, calls: [], missed: 0, invoice: { used: false, cancelled: false }, active: 0 };
  const shop = createInvoiceDesk({ merchantKeypair, catalog: [{ url, sku, price: '1.5', asset }] }, {
    latestLedger: async () => state.ledger, isGuardVault: async () => published, retryMs: 1,
    readInvoice: async () => (state.missed-- > 0 ? null : state.invoice),
    async registerInvoice(call) {
      assert.equal(++state.active, 1, 'The merchant account signs one transaction at a time.');
      state.calls.push(call);
      await new Promise(setImmediate);
      state.active--;
      if (call.purposeHashHex !== approved(buyerSku)) return { ok: false, error: 'MandateMismatch' };
      return { ok: true, invoiceId: String(state.calls.length).padStart(64, '0') };
    },
    ...api,
  });
  return { shop, state };
}

test('the shop invoices the item in its own catalog', async () => {
  const { shop, state } = desk();
  // The order's SKU, price or merchant would be ignored even if a buyer sent them.
  const result = await shop.issue({ ...request, sku: 'gold-bar', amount: '0.0000001' });
  assert.deepEqual(result, { ok: true, invoiceId: '1'.padStart(64, '0'), sku: 'daily-signal', amountStroops: '15000000', expiryLedger: 1720 });
  const [{ contractId, amount, expiryLedger, mandateId, purposeHashHex }] = state.calls;
  assert.deepEqual({ contractId, amount, expiryLedger, mandateId, purposeHashHex },
    { contractId: vault, amount: '1.5', expiryLedger: 1720, mandateId: request.mandateId, purposeHashHex: approved('daily-signal') });
});

test('another item at the same URL and price is refused by the vault', async () => {
  assert.deepEqual(await desk({ sku: 'weekly-signal' }).shop.issue(request), { ok: false, code: 'MandateMismatch' });
});

test('the merchant never signs for a contract with other code', async () => {
  const { shop, state } = desk({ published: false });
  assert.deepEqual(await shop.issue(request), { ok: false, code: 'UnknownVault' });
  assert.deepEqual(state.calls, []);
  assert.equal(await isGuardVault(vault, async () => vaultCode(true)), true);
  assert.equal(await isGuardVault(vault, async () => vaultCode(false)), false);
  assert.equal(await isGuardVault(vault, async () => Response.json({ result: { entries: [] } })), false);
  await assert.rejects(isGuardVault(vault, async () => Response.json({ error: { code: -1 } })));
});

test('bad requests stop before any network call', async () => {
  const offline = async () => assert.fail('Unexpected network call');
  const { shop } = desk({ latestLedger: offline, isGuardVault: offline });
  for (const [change, code] of [
    [{ vault: merchant }, 'InvalidRequest'], [{ mandateId: 'x' }, 'InvalidRequest'], [{ url: 'nope' }, 'InvalidRequest'],
    [{ amountBoundStroops: 20000000 }, 'InvalidRequest'], [{ expiryLedger: '4294967296' }, 'InvalidRequest'],
    [{ url: url + '&c=3' }, 'UnknownProduct'], [{ url: url.replace('shop.', 'other.') }, 'UnknownProduct'],
    [{ amountBoundStroops: '14999999' }, 'QuoteAmountExceeded'],
  ]) assert.deepEqual(await shop.issue({ ...request, ...change }), { ok: false, code });
  assert.deepEqual(await shop.issue(null), { ok: false, code: 'InvalidRequest' });
});

test('repeated and parallel requests share one unpaid invoice', async () => {
  const { shop, state } = desk();
  const [first, second] = await Promise.all([shop.issue(request), shop.issue(request)]);
  assert.equal(second.invoiceId, first.invoiceId);
  assert.equal(state.calls.length, 1);
  state.invoice = { used: true, cancelled: false };
  assert.notEqual((await shop.issue(request)).invoiceId, first.invoiceId);
  state.invoice = { used: false, cancelled: false };
  state.ledger = 1700; // The second invoice is about to expire.
  assert.equal((await shop.issue(request)).expiryLedger, 2420);
  state.ledger = 2999;
  assert.deepEqual(await shop.issue(request), { ok: false, code: 'MandateExpired' });
});

test('near the end of the approval the shop does not register a second invoice', async () => {
  const { shop, state } = desk();
  state.ledger = 2990;
  const first = await shop.issue(request);
  assert.equal(first.expiryLedger, 3000);
  assert.deepEqual(await shop.issue(request), first);
  state.ledger = 2999; // Too late for a new invoice, but this one can still be paid.
  assert.deepEqual(await shop.issue(request), first);
  state.ledger = 3000;
  assert.deepEqual(await shop.issue(request), { ok: false, code: 'MandateExpired' });
  assert.equal(state.calls.length, 1);
});

test('a slow Testnet read never leads to a second invoice', async () => {
  const { shop, state } = desk();
  const first = await shop.issue(request);
  state.missed = 2;
  assert.deepEqual(await shop.issue(request), first);
  state.missed = 99;
  await assert.rejects(shop.issue(request), /already registered/);
  state.missed = 0;
  assert.deepEqual(await shop.issue(request), first);
  assert.equal(state.calls.length, 1);
});

test('the catalog rejects prices the ledger cannot represent, and Testnet reads time out', () => {
  for (const price of ['1.50000006', '0', '-1', 'free', undefined, String(2n ** 127n)]) {
    assert.throws(() => createInvoiceDesk({ merchantKeypair, catalog: [{ url, sku: 'a', price, asset }] }), /positive price/);
  }
  assert.equal(rpc.httpClient.defaults.timeout, 30_000);
});

test('registering an invoice simulates once, then submits that transaction', async t => {
  const sim = { _parsed: true, latestLedger: 1000, events: [], minResourceFee: '100', transactionData: new SorobanDataBuilder(),
    result: { auth: [], retval: xdr.ScVal.scvVoid() } };
  t.mock.method(rpc, 'getAccount', async () => new Account(merchant, '1'));
  const simulate = t.mock.method(rpc, 'simulateTransaction', async () => sim);
  t.mock.method(rpc, 'sendTransaction', async () => ({ status: 'PENDING', hash: 'ef'.repeat(32) }));
  t.mock.method(rpc, 'getTransaction', async () => ({ status: 'SUCCESS', returnValue: nativeToScVal(Buffer.alloc(32, 7)) }));
  const result = await registerInvoice({ contractId: vault, merchantKeypair, amount: '1.5', purposeHashHex: 'ab'.repeat(32),
    expiryLedger: 2000, nonce: 1, mandateId: 'cd'.repeat(32) });
  assert.deepEqual(result, { ok: true, invoiceId: '07'.repeat(32), txHash: 'ef'.repeat(32) });
  assert.equal(simulate.mock.callCount(), 1);
});

test('a failed registration does not block the queue, and the queue has a limit', async () => {
  let fail = true;
  const { shop } = desk({ isGuardVault: async () => { if (fail) throw new Error('rpc down'); return true; } });
  await assert.rejects(shop.issue(request), /rpc down/);
  fail = false;
  const results = await Promise.all(Array.from({ length: 10 }, () => shop.issue(request)));
  assert.equal(results.filter(r => r.ok).length, 8);
  assert.equal(results.filter(r => r.code === 'Busy').length, 2);
});

test('a direct invoice request with a lost reply also protects the next merchant sequence', async t => {
  let now = Date.now(), attempts = 0;
  t.mock.method(Date, 'now', () => now);
  const { shop } = desk({ async registerInvoice() {
    if (++attempts === 1) throw new Error('lost reply');
    return { ok: true, invoiceId: 'ab'.repeat(32) };
  } });
  const failed = assert.rejects(shop.issue(request), /lost reply/);
  const queued = assert.rejects(shop.issue(request), FeePayerBusy);
  await Promise.all([failed, queued]);
  await assert.rejects(acquireFeePayer(TESTNET_CAIP2, merchant), FeePayerBusy);
  assert.equal(attempts, 1);
  now += 122_000;
  assert.equal((await shop.issue(request)).ok, true);
});

async function invoiceRoute(t, invoices, recipient = merchant) {
  const server = await startLocalMppChargeServer({
    feePayerSecret: Keypair.random().secret(), recipient, currency: asset, amountStroops: '15000000', invoices,
  });
  t.after(server.close);
  return (body, headers = { 'content-type': 'application/json' }) =>
    fetch(new URL(INVOICE_PATH, server.url), { method: 'POST', headers, body, signal: AbortSignal.timeout(3000) });
}

test('a shop wrapper can make parallel requests without registering an invoice twice', async t => {
  const { shop, state } = desk();
  const post = await invoiceRoute(t, { path: shop.path, async issue(body) {
    const [invoice] = await Promise.all([shop.issue(body), shop.issue(body)]);
    return invoice;
  } });
  assert.equal((await post(JSON.stringify(request))).status, 200);
  assert.equal(state.calls.length, 1);
});

for (const step of ['latestLedger', 'isGuardVault', 'getAccount', 'simulateTransaction', 'ERROR', 'TRY_AGAIN_LATER', 'FAILED', 'send', 'confirm']) {
  test('the invoice route protects the merchant sequence after an RPC failure at ' + step, async t => {
    const seller = Keypair.random();
    let fault = step, sends = 0, now = 1_900_000_000_250, maxTime;
    t.mock.method(Date, 'now', () => now);
    const check = name => { if (fault === name) throw new Error('RPC disconnected'); };
    const invoices = createInvoiceDesk({ merchantKeypair: seller, catalog: [{ url, sku: 'daily-signal', price: '1.5', asset }] }, {
      async latestLedger() { check('latestLedger'); return 1000; },
      async isGuardVault() { check('isGuardVault'); return true; },
      registerInvoice,
    });
    t.mock.method(rpc, 'getAccount', async address => { check('getAccount'); return new Account(address, '1'); });
    t.mock.method(rpc, 'simulateTransaction', async () => {
      check('simulateTransaction');
      return { _parsed: true, latestLedger: 1000, events: [], minResourceFee: '100', transactionData: new SorobanDataBuilder(),
        result: { auth: [], retval: xdr.ScVal.scvVoid() } };
    });
    t.mock.method(rpc, 'sendTransaction', async tx => {
      sends++;
      maxTime = Number(tx.timeBounds.maxTime);
      check('send');
      return { status: ['ERROR', 'TRY_AGAIN_LATER'].includes(fault) ? fault : 'PENDING', hash: 'ef'.repeat(32) };
    });
    t.mock.method(rpc, 'getTransaction', async () => {
      check('confirm');
      check('TRY_AGAIN_LATER');
      return { status: fault === 'FAILED' ? 'FAILED' : 'SUCCESS', returnValue: nativeToScVal(Buffer.alloc(32, 7)) };
    });
    // A shop may translate an exception into an error response.
    const route = step === 'confirm' ? {
      path: INVOICE_PATH, issue: body => invoices.issue(body).catch(() => ({ ok: false, code: 'InvoiceNotConfirmed' })),
    } : invoices;
    const post = await invoiceRoute(t, route, seller.publicKey());
    assert.equal((await (await post(JSON.stringify(request))).json()).code, 'InvoiceNotConfirmed');
    fault = null;
    const next = JSON.stringify({ ...request, mandateId: 'cd'.repeat(32) });
    if (step === 'send' || step === 'confirm') {
      now = maxTime * 1000 + 999;
      assert.equal((await (await post(next)).json()).code, 'Busy');
      assert.equal(sends, 1);
      now += 1;
    }
    assert.equal((await post(next)).status, 200);
    assert.equal(sends, ['ERROR', 'TRY_AGAIN_LATER', 'FAILED', 'send', 'confirm'].includes(step) ? 2 : 1);
  });
}

test('the example server exposes the invoice route only when the shop issues invoices', async t => {
  const start = invoices => invoiceRoute(t, invoices);
  const replies = [{ ok: true, invoiceId: 'cd'.repeat(32) }, { ok: false, code: 'MandateMismatch' }];
  const post = await start({ path: INVOICE_PATH, issue: async () => replies.shift() ?? Promise.reject(new Error('secret detail')) });
  const good = await post(JSON.stringify(request));
  assert.deepEqual([good.status, await good.json()], [200, { ok: true, invoiceId: 'cd'.repeat(32) }]);
  assert.equal((await post(JSON.stringify(request))).status, 409);
  const failed = await post(JSON.stringify(request));
  assert.deepEqual([failed.status, await failed.json()], [503, { ok: false, code: 'InvoiceNotConfirmed' }]);
  const broken = await post('{');
  assert.deepEqual([broken.status, await broken.json()], [400, { ok: false, code: 'InvalidRequest' }]);
  assert.equal((await (await start())('{}')).status, 404);
});
