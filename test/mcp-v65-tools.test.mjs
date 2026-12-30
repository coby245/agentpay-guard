import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Account, StrKey, xdr } from '@stellar/stellar-sdk';
import { TOOLS, createCallTool, validateWebhookEndpoint } from '../mcp/server.mjs';
import { computePurchaseCommitment, premiumSignalCommitment } from '../sdk/purchase-commitment.mjs';
import { rpc } from '../src/contract.mjs';

const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 1));
const SOURCE = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 2));
const MERCHANT = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 3));
const ASSET = StrKey.encodeContract(Buffer.alloc(32, 4));
const INVOICE = 'ab'.repeat(32);
const TX = 'cd'.repeat(32);
const MANDATE = 'ef'.repeat(32);
const LOCAL_ORDER = 'a9e96175-b7d3-4667-849e-6416563fac48';
const EXPIRY = 7_000_000;
const ORIGIN = 'https://market.example.test';
const COMMITMENT = premiumSignalCommitment({
  origin: ORIGIN, merchant: MERCHANT, asset: ASSET,
  expiryLedger: EXPIRY, amountBoundStroops: '20000000', query: 'tier=basic',
});
const PURCHASE = {
  url: `${ORIGIN}/api/merchant/data?tier=basic`,
  maxAmount: 2, quotedAmount: 1.5, mandateId: MANDATE, commitment: COMMITMENT,
};
const MANDATE_STATE = {
  merchant: MERCHANT, purposeHashHex: computePurchaseCommitment(COMMITMENT),
  expiryLedger: EXPIRY, latestLedger: EXPIRY - 1, remaining: 2, revoked: false,
};
const VAULT_STATE = { paused: false, remainingTodayXLM: 2.5, perTxCapXLM: 2 };
const REFUND = { status: 'pending', txHash: '11'.repeat(32) };

function setup(overrides = {}) {
  return createCallTool({
    loadDeploymentImpl: () => ({ contractId: CONTRACT, agent: SOURCE }),
    readMandateImpl: async () => MANDATE_STATE,
    readContractStateImpl: async () => VAULT_STATE,
    localCheckoutUrl: '',
    webhook: '',
    payAdapter: () => assert.fail('payment adapter must not run'),
    fetchImpl: () => assert.fail('HTTP must not run'),
    ...overrides,
  });
}

async function listen(t, handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const request = { path: req.url, method: req.method, body: raw ? JSON.parse(raw) : null };
    requests.push(request);
    handler(request, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => {
    server.close((err) => err ? reject(err) : resolve());
    server.closeAllConnections();
  }));
  return { origin: `http://127.0.0.1:${server.address().port}`, requests };
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

test('new tools advertise read-only and require their identifiers', () => {
  const check = TOOLS.find(({ name }) => name === 'check_purchase');
  const verify = TOOLS.find(({ name }) => name === 'verify_receipt');
  assert.equal(check.annotations.readOnlyHint, true);
  assert.equal(verify.annotations.readOnlyHint, true);
  assert.deepEqual(check.inputSchema.required, ['url', 'maxAmount', 'mandateId', 'commitment']);
  assert.deepEqual(verify.inputSchema.anyOf, [{ required: ['invoiceId'] }, { required: ['txHash'] }]);
});

test('check_purchase reads the requested contract and normalizes the mandate lookup', async () => {
  const calls = [];
  const explicitContract = StrKey.encodeContract(Buffer.alloc(32, 5));
  const callTool = setup({
    readMandateImpl: async (...args) => { calls.push(args); return MANDATE_STATE; },
    readContractStateImpl: async (...args) => { calls.push(args); return VAULT_STATE; },
  });
  const result = await callTool('check_purchase', {
    ...PURCHASE, contractId: explicitContract, mandateId: MANDATE.toUpperCase(), quotedAmount: '2.0000000',
  });
  assert.deepEqual(calls, [[explicitContract, SOURCE, MANDATE], [explicitContract, SOURCE]]);
  assert.deepEqual(result, {
    eligible: true, commitmentHash: MANDATE_STATE.purposeHashHex, mandateId: MANDATE.toUpperCase(),
    contractId: explicitContract, reasons: [],
    limits: { maxAmount: 2, mandateRemaining: 2, vaultRemainingToday: 2.5, perTxCap: 2 },
  });
});

test('check_purchase without a quote can report capacity below the caller budget', async () => {
  const { quotedAmount, ...args } = PURCHASE;
  const result = await setup()('check_purchase', { ...args, maxAmount: 5 });
  assert.equal(result.eligible, true);
  assert.equal(result.limits.mandateRemaining, 2);
});

test('check_purchase and guarded_fetch both require GET without a body', async () => {
  for (const bodyHash of ['', 'a'.repeat(64)]) {
    const commitment = { ...COMMITMENT, bodyHash };
    const args = { ...PURCHASE, commitment };
    let gets = 0;
    const call = setup({
      readMandateImpl: () => ({ ...MANDATE_STATE, purposeHashHex: computePurchaseCommitment(commitment) }),
      fetchImpl: () => { gets++; return Response.json({ ok: true }); },
    });
    const check = await call('check_purchase', args);
    const result = await call('guarded_fetch', { ...args, purpose: 'premium' });
    assert.equal(check.eligible, !bodyHash);
    assert.equal(result.decision, bodyHash ? 'reject' : 'allow');
    assert.equal(gets, bodyHash ? 0 : 1);
    if (bodyHash) {
      assert.equal(result.code, 'MandateMismatch');
      assert.match(result.reason, /GET.*without a body/i);
      assert.deepEqual(check.reasons, [result.reason]);
    }
  }
});

test('a stored Unicode path matches the HTTP pathname without changing its approved hash', async () => {
  const commitment = { ...COMMITMENT, path: '/free/cà phê' };
  const hash = computePurchaseCommitment(commitment);
  const args = { ...PURCHASE, url: `${ORIGIN}${commitment.path}?tier=basic`, commitment };
  const requests = [];
  const call = setup({
    readMandateImpl: () => ({ ...MANDATE_STATE, purposeHashHex: hash }),
    fetchImpl: url => { requests.push(url); return Response.json({ ok: true }); },
  });
  const check = await call('check_purchase', args);
  assert.equal(check.eligible, true);
  assert.equal(check.commitmentHash, hash);
  const result = await call('guarded_fetch', { ...args, purpose: 'premium' });
  assert.equal(result.decision, 'allow');
  assert.equal(result.commitmentHash, hash);
  assert.deepEqual(requests, [new URL(args.url).href]);
  assert.equal((await call('check_purchase', { ...args, url: PURCHASE.url })).eligible, false);
});

for (const [label, overrides, patch, reason] of [
  ['changed query', {}, { url: `${PURCHASE.url}&rush=1` }, /url query/],
  ['revoked mandate', { readMandateImpl: () => ({ ...MANDATE_STATE, revoked: true }) }, {}, /revoked/],
  ['expired mandate', { readMandateImpl: () => ({ ...MANDATE_STATE, latestLedger: EXPIRY }) }, {}, /expired/],
  ['paused vault', { readContractStateImpl: () => ({ ...VAULT_STATE, paused: true }) }, {}, /paused/],
  ['invalid cap data', { readContractStateImpl: () => ({ ...VAULT_STATE, perTxCapXLM: null }) }, {}, /perTxCap is unavailable/],
  ['exhausted daily cap', { readContractStateImpl: () => ({ ...VAULT_STATE, remainingTodayXLM: 0 }) }, {}, /vaultRemainingToday is exhausted/],
  ['mandate cap', { readMandateImpl: () => ({ ...MANDATE_STATE, remaining: 1.4999999 }) }, {}, /exceeds mandateRemaining/],
  ['daily cap', { readContractStateImpl: () => ({ ...VAULT_STATE, remainingTodayXLM: 1.4999999 }) }, {}, /exceeds vaultRemainingToday/],
  ['per-transaction cap', { readContractStateImpl: () => ({ ...VAULT_STATE, perTxCapXLM: 1.4999999 }) }, {}, /exceeds perTxCap/],
  ['caller budget', {}, { maxAmount: '1.4999999' }, /exceeds maxAmount/],
  ['commitment bound', {}, { maxAmount: 3, quotedAmount: '2.0000001' }, /exceeds commitment amountBoundStroops/],
  ['sub-stroop quote', {}, { quotedAmount: '1.00000001' }, /at most seven decimal places/],
  ['null quote', {}, { quotedAmount: null }, /quotedAmount must be positive/],
  ['unavailable RPC', { readMandateImpl: () => { throw new Error('RPC offline'); } }, {}, /mandate read failed.*RPC offline/],
]) {
  test(`check_purchase rejects ${label}`, async () => {
    const result = await setup(overrides)('check_purchase', { ...PURCHASE, ...patch });
    assert.equal(result.eligible, false);
    assert.match(result.reasons.join(' '), reason);
  });
}

test('check_purchase rejects an invalid mandate id without chain reads or payment', async () => {
  const callTool = setup({
    readMandateImpl: () => assert.fail('mandate read'),
    readContractStateImpl: () => assert.fail('vault read'),
  });
  const result = await callTool('check_purchase', { ...PURCHASE, mandateId: 'bad' });
  assert.equal(result.eligible, false);
  assert.match(result.reasons.join(' '), /64-hex/);
});

test('check_purchase compares large decimal limits to the stroop', async () => {
  const cap = '900719925.4740993';
  const commitment = { ...COMMITMENT, amountBoundStroops: '9007199254740993' };
  const callTool = setup({
    readMandateImpl: () => ({ ...MANDATE_STATE, purposeHashHex: computePurchaseCommitment(commitment), remaining: cap }),
    readContractStateImpl: () => ({ ...VAULT_STATE, perTxCapXLM: cap, remainingTodayXLM: cap }),
  });
  assert.equal((await callTool('check_purchase', { ...PURCHASE, commitment, maxAmount: cap, quotedAmount: cap })).eligible, true);
  const result = await callTool('check_purchase', {
    ...PURCHASE, commitment, maxAmount: cap, quotedAmount: '900719925.4740994',
  });
  assert.equal(result.eligible, false);
  assert.equal(result.reasons.length, 5);
});

test('verify_receipt performs a real loopback POST on the checkout origin and returns released data', async (t) => {
  const body = { invoiceId: LOCAL_ORDER, txHash: TX, delivery: 'released', data: { signal: 'premium' } };
  const server = await listen(t, (_, res) => sendJson(res, 200, body));
  const callTool = setup({ localCheckoutUrl: `${server.origin}/checkout/start?mode=pay`, fetchImpl: globalThis.fetch });
  const result = await callTool('verify_receipt', { invoiceId: LOCAL_ORDER, txHash: TX.toUpperCase() });
  assert.deepEqual(server.requests, [{
    path: '/api/merchant/receipt', method: 'POST', body: { invoiceId: LOCAL_ORDER, txHash: TX },
  }]);
  assert.deepEqual(result.localReceipt, { status: 200, body });
  assert.equal(result.alreadySettled, true);
  assert.equal(result.safeToRetryWithoutPaying, true);
});

test('verify_receipt uses explicit receipt URL and returns refund details on 503', async (t) => {
  const server = await listen(t, (_, res) => sendJson(res, 503, {
    invoiceId: LOCAL_ORDER, txHash: TX, refund: REFUND,
  }));
  const result = await setup({ fetchImpl: globalThis.fetch })('verify_receipt', {
    txHash: TX, localReceiptUrl: `${server.origin}/receipts`,
  });
  assert.equal(server.requests[0].path, '/receipts');
  assert.equal(result.alreadySettled, true);
  assert.equal(result.safeToRetryWithoutPaying, true);
  assert.deepEqual(result.localReceipt.body.refund, REFUND);
});

test('verify_receipt blocks a real redirect without sending receipt identifiers to the redirect target', async (t) => {
  const server = await listen(t, (_, res) => res.writeHead(307, { location: '/other' }).end());
  const result = await setup({ fetchImpl: globalThis.fetch })('verify_receipt', {
    txHash: TX, localReceiptUrl: `${server.origin}/lookup`,
  });
  assert.equal(result.alreadySettled, false);
  assert.equal(result.safeToRetryWithoutPaying, false);
  assert.equal(server.requests.length, 1);
  assert.match(result.reasons.join(' '), /local receipt lookup failed/);
});

for (const endpoint of ['https://example.test/receipt', 'http://127.1/receipt', 'http://localhost@127.0.0.1/receipt', 'http://localhost/receipt#']) {
  test(`verify_receipt rejects invalid loopback endpoint ${endpoint}`, async () => {
    await assert.rejects(setup()('verify_receipt', { txHash: TX, localReceiptUrl: endpoint }), /must be a loopback HTTP/);
  });
}

test('verify_receipt rejects missing and malformed identifiers before looking up anything', async () => {
  const callTool = setup({ loadDeploymentImpl: () => assert.fail('deployment read') });
  await assert.rejects(callTool('verify_receipt'), /requires invoiceId or txHash/);
  await assert.rejects(callTool('verify_receipt', { txHash: 'bad' }), /64-hex/);
  await assert.rejects(callTool('verify_receipt', { invoiceId: ' ' }), /nonempty/);
});

for (const [status, body] of [
  [404, { error: 'not found', invoiceId: LOCAL_ORDER, txHash: TX }],
  [202, { invoiceId: LOCAL_ORDER, txHash: TX, paymentState: 'submitted' }],
  [200, { invoiceId: 'other', txHash: TX, delivery: 'released' }],
]) {
  test(`verify_receipt requires settlement evidence and matching IDs for HTTP ${status} ${body.paymentState ?? body.invoiceId}`, async () => {
    const callTool = setup({ fetchImpl: async () => Response.json(body, { status }) });
    const result = await callTool('verify_receipt', {
      invoiceId: LOCAL_ORDER, txHash: TX, localReceiptUrl: 'http://localhost/receipt',
    });
    assert.equal(result.alreadySettled, false);
    assert.equal(result.safeToRetryWithoutPaying, false);
    if (body.invoiceId === 'other') assert.equal(result.localReceipt, null);
  });
}

test('verify_receipt queries local and chain evidence independently with normalized IDs', async () => {
  const explicitContract = StrKey.encodeContract(Buffer.alloc(32, 6));
  const calls = [];
  const callTool = setup({
    localCheckoutUrl: 'http://[::1]:9000/checkout',
    fetchImpl: async (url, init) => {
      assert.equal(url, 'http://[::1]:9000/api/merchant/receipt');
      assert.equal(init.redirect, 'error');
      assert.deepEqual(JSON.parse(init.body), { invoiceId: INVOICE, txHash: null });
      throw new Error('local checkout offline');
    },
    readInvoiceFlagsImpl: async (...args) => {
      calls.push(args);
      return { refunded: true, cancelled: false };
    },
  });
  const result = await callTool('verify_receipt', { invoiceId: INVOICE.toUpperCase(), contractId: explicitContract });
  assert.deepEqual(calls, [[explicitContract, SOURCE, INVOICE]]);
  assert.deepEqual(result.onChain, { refunded: true, cancelled: false });
  assert.equal(result.localReceipt, null);
  assert.equal(result.alreadySettled, true);
  assert.equal(result.safeToRetryWithoutPaying, true);
  assert.match(result.reasons.join(' '), /local checkout offline/);
});

test('verify_receipt returns cancelled and unknown flags without authorizing a retry', async () => {
  const callTool = setup({ readInvoiceFlagsImpl: async () => ({
    refunded: null, cancelled: true, reasons: ['is_refunded unavailable'],
  }) });
  const result = await callTool('verify_receipt', { invoiceId: INVOICE });
  assert.deepEqual(result.onChain, { refunded: null, cancelled: true });
  assert.equal(result.alreadySettled, false);
  assert.equal(result.safeToRetryWithoutPaying, false);
  assert.match(result.reasons.join(' '), /is_refunded unavailable/);
});

test('default invoice flag reader simulates both Soroban views without signing', async (t) => {
  t.mock.method(rpc, 'getAccount', async (source) => {
    assert.equal(source, SOURCE);
    return new Account(SOURCE, '100');
  });
  const views = [];
  t.mock.method(rpc, 'simulateTransaction', async (tx) => {
    assert.equal(tx.signatures.length, 0);
    assert.equal(tx.operations.length, 1);
    const fn = tx.operations[0].func;
    const invoke = typeof fn.invokeContract === 'function' ? fn.invokeContract() : (fn.invokeContract ?? fn.value);
    const args = typeof invoke.args === 'function' ? invoke.args() : invoke.args;
    const argBytes = typeof args[0].bytes === 'function' ? args[0].bytes() : (args[0].bytes?.value ?? args[0].bytes);
    assert.equal(Buffer.from(argBytes).toString('hex'), INVOICE);
    const view = String(typeof invoke.functionName === 'function' ? invoke.functionName() : invoke.functionName);
    views.push(view);
    return { result: { retval: xdr.ScVal.scvBool(view === 'is_refunded') } };
  });
  t.mock.method(rpc, 'sendTransaction', () => assert.fail('read-only tools must not submit transactions'));
  const result = await setup()('verify_receipt', { invoiceId: INVOICE });
  assert.deepEqual(views.sort(), ['is_cancelled', 'is_refunded'], result.reasons.join(' '));
  assert.deepEqual(result.onChain, { refunded: true, cancelled: false });
  assert.equal(result.alreadySettled, true);
});

for (const [rail, body, expected] of [
  ['localCheckoutUrl', { error: 'Order unavailable after payment', invoiceId: LOCAL_ORDER, txHash: TX, refund: REFUND },
    { invoiceId: LOCAL_ORDER, txHash: TX, refund: REFUND }],
  ['webhook', { receipt: { invoiceId: LOCAL_ORDER, txHash: TX, refund: REFUND, note: 'keep original' } },
    { invoiceId: LOCAL_ORDER, txHash: TX, refund: REFUND, note: 'keep original' }],
  ['localCheckoutUrl', { refund: REFUND }, { invoiceId: null, txHash: null, refund: REFUND }],
]) {
  test(`guarded_fetch preserves HTTP 503 evidence through ${rail} (${Object.keys(body).join(', ')})`, async (t) => {
    const server = await listen(t, ({ path }, res) => {
      if (path === '/pay') sendJson(res, 503, body);
      else sendJson(res, 402, { priceXLM: 1.5 });
    });
    const commitment = { ...COMMITMENT, origin: server.origin };
    const callTool = setup({
      [rail]: `${server.origin}/pay`,
      payAdapter: undefined,
      fetchImpl: undefined,
      readMandateImpl: () => ({ ...MANDATE_STATE, purposeHashHex: computePurchaseCommitment(commitment) }),
    });
    const result = await callTool('guarded_fetch', {
      ...PURCHASE, commitment, url: `${server.origin}/api/merchant/data?tier=basic`, purpose: 'premium',
    });
    assert.equal(result.decision, 'reject');
    assert.equal(result.paymentUncertain, true);
    assert.deepEqual(result.receipt, expected);
    assert.match(result.reason, /HTTP 503.*before retrying/i);
    assert.deepEqual(server.requests.map(({ path, method }) => [path, method]), [
      ['/api/merchant/data?tier=basic', 'GET'], ['/pay', 'POST'],
    ]);
  });
}

test('guarded_fetch loses the connection after checkout receives the POST', async (t) => {
  const server = await listen(t, (_, res) => res.destroy());
  const result = await setup({
    localCheckoutUrl: `${server.origin}/pay`,
    payAdapter: undefined,
    fetchImpl: (url, init) => url === PURCHASE.url ? Response.json({ priceXLM: 1.5 }, { status: 402 }) : fetch(url, init),
  })('guarded_fetch', { ...PURCHASE, purpose: 'premium' });
  assert.deepEqual(server.requests.map(r => r.method), ['POST']);
  assert.equal(result.code, 'PaymentOutcomeUncertain');
  assert.equal(result.status, 504);
  assert.equal(result.paymentUncertain, true);
  assert.equal(result.problemDetails.signedStroops, 'unknown_reconcile_before_retry');
});

const pending = { invoiceId: INVOICE, status: 'pending' };
const settlementPending = { success: false, transaction: TX, network: 'stellar:testnet', errorReason: 'settlement_pending' };
for (const [label, response, uncertain, receipt = null] of [
  ['HTTP 503 without a receipt', Response.json({ error: 'unavailable' }, { status: 503 }), true],
  ['HTTP 504 with an uncertainty flag', Response.json({ paymentUncertain: true }, { status: 504 }), true],
  ['HTTP 503 with just an invoice ID', Response.json({ invoiceId: INVOICE }, { status: 503 }), true, { invoiceId: INVOICE, txHash: null }],
  ['HTTP 202 pending', Response.json({ paymentUncertain: true, receipt: pending }, { status: 202 }), true, pending],
  ['HTTP 202 without a flag', Response.json({ receipt: { invoiceId: INVOICE } }, { status: 202 }), true, { invoiceId: INVOICE }],
  ['HTTP 200 pending', Response.json({ receipt: pending }), true, pending],
  ['HTTP 200 submitted', Response.json({ paymentState: 'SUBMITTED', receipt: { txHash: TX } }), true, { txHash: TX }],
  ['HTTP 200 with an uncertainty flag', Response.json({ paymentUncertain: true, receipt: { txHash: TX } }), true, { txHash: TX }],
  ['HTTP 200 without a receipt', Response.json({ amount: 1 }), true],
  ['malformed JSON', new Response('not JSON'), true],
  ['truncated JSON', new Response('{"receipt":'), true],
  ['oversized JSON', new Response('{}'.padEnd(1_048_577)), true],
  ['missing body', new Response(null, { status: 204 }), true],
  ['broken stream', new Response(new ReadableStream({ start(c) { c.error(new Error('disconnected')); } })), true],
  ['HTTP 409 submitted', Response.json({ paymentState: 'submitted' }, { status: 409 }), true],
  ['HTTP 409 submitted with a separate hash', Response.json({ paymentState: 'submitted', txHash: TX,
    receipt: { invoiceId: INVOICE } }, { status: 409 }), true, { invoiceId: INVOICE, txHash: TX }],
  ['HTTP 402 raw settlement pending', Response.json(settlementPending, { status: 402 }), true, settlementPending],
  ['HTTP 200 truncated after confirmation', new Response(JSON.stringify({ paymentState: 'confirmed', txHash: TX }).slice(0, -1)),
    true, { txHash: TX, invoiceId: null }],
  ['HTTP 422 truncated JSON', new Response('{"paymentUn', { status: 422 }), true],
  ['HTTP 422 broken stream', new Response(new ReadableStream({ start(c) { c.error(new Error('disconnected')); } }), { status: 422 }), true],
  ['HTTP 200 unsigned', Response.json({ success: false, signedStroops: '0' }), false],
  ['HTTP 422 unsigned with invoice ID', Response.json({ success: false, paymentUncertain: false, invoiceId: INVOICE }, { status: 422 }), false],
  ['HTTP 422 refusal', Response.json({ error: 'invalid order' }, { status: 422 }), false],
  ['HTTP 422 refusal with order ID', Response.json({ error: 'invalid order', invoiceId: INVOICE }, { status: 422 }), false],
  ['HTTP 422 after signing', Response.json({ signedStroops: '15000000' }, { status: 422 }), true],
  ['HTTP 422 plain-text refusal', new Response('invalid order', { status: 422 }), false],
  ['HTTP 422 with an uncertainty flag', Response.json({ paymentUncertain: true }, { status: 422 }), true],
  ['socket reset', Object.freeze(Object.assign(new Error('disconnected'), { code: 'ECONNRESET' })), true],
  ['connection refused', new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }), false],
  ['DNS failure', Object.assign(new Error('lookup failed'), { code: 'ENOTFOUND' }), false],
]) {
  test(`guarded_fetch classifies checkout POST with ${label}`, async () => {
    const methods = [];
    const result = await setup({
      localCheckoutUrl: 'http://localhost/pay',
      payAdapter: undefined,
      fetchImpl: async (url, init) => {
        methods.push(init.method ?? 'GET');
        if (url === PURCHASE.url) return Response.json({ priceXLM: 1.5 }, { status: 402 });
        if (response instanceof Error) throw response;
        return response;
      },
    })('guarded_fetch', { ...PURCHASE, purpose: 'premium' });
    assert.deepEqual(methods, ['GET', 'POST']);
    assert.deepEqual(result.receipt, receipt);
    assert.equal(result.code, uncertain ? 'PaymentOutcomeUncertain' : 'PaymentRejected');
    assert.equal(result.status, uncertain ? 504 : 402);
    assert.equal(result.paymentUncertain ?? false, uncertain);
    assert.equal(result.problemDetails.status, result.status);
    assert.equal(result.problemDetails.code, result.code);
    assert.equal(result.problemDetails.paymentUncertain, uncertain);
    assert.equal(result.problemDetails.enforcementLayer, uncertain ? 'settlement_confirmation' : 'layer1_sdk_presign');
    assert.equal(result.problemDetails.signedStroops, uncertain ? 'unknown_reconcile_before_retry' : '0');
    if (uncertain) assert.doesNotMatch(result.reason, /payment blocked|before signing|after payment/i);
  });
}

for (const [label, body] of [
  ['confirmed payment with pending delivery', { paymentState: 'confirmed', status: 'pending', receipt: { invoiceId: INVOICE } }],
  ['confirmed receipt with failed delivery', { success: false, status: 'failed', receipt: { paymentState: 'confirmed', txHash: TX } }],
  ['MPP receipt', { receipt: { method: 'stellar', status: 'success', reference: TX } }],
  ['x402 receipt', { receipt: { success: true, transaction: TX, network: 'stellar:testnet' } }],
  ['transaction receipt', { receipt: { txHash: TX } }],
]) {
  test(`guarded_fetch accepts HTTP 202 with ${label}`, async () => {
    const methods = [];
    const result = await setup({
      webhook: 'http://localhost/pay',
      payAdapter: undefined,
      fetchImpl: async (url, init) => {
        methods.push(init.method ?? 'GET');
        if (url !== PURCHASE.url) return Response.json(body, { status: 202 });
        return methods.length === 1 ? Response.json({ priceXLM: 1.5 }, { status: 402 }) : Response.json({ signal: 'premium' });
      },
    })('guarded_fetch', { ...PURCHASE, purpose: 'premium' });
    assert.deepEqual(methods, ['GET', 'POST', 'GET']);
    assert.equal(result.decision, 'allow');
    assert.deepEqual(result.receipt, body.receipt);
  });
}

for (const [label, payAdapter] of [
  ['lost response', () => { throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_SOCKET' } }); }],
  ['invalid JSON', () => new Response('{"receipt":').json()],
  ['CLI uncertainty', () => { throw Object.assign(new Error('verify settlement'), { code: 'PaymentOutcomeUncertain' }); }],
]) {
  test(`guarded_fetch reports consistent uncertainty on payAdapter ${label}`, async () => {
    const result = await setup({
      payAdapter, fetchImpl: () => Response.json({ priceXLM: 1.5 }, { status: 402 }),
    })('guarded_fetch', { ...PURCHASE, purpose: 'premium' });
    for (const layer of [result, result.problemDetails]) {
      assert.equal(layer.code, 'PaymentOutcomeUncertain');
      assert.equal(layer.status, 504);
      assert.equal(layer.paymentUncertain, true);
      assert.equal(layer.enforcementLayer, 'settlement_confirmation');
    }
    assert.equal(result.problemDetails.signedStroops, 'unknown_reconcile_before_retry');
  });
}

for (const headers of [{ authorization: 'Payment private-credential' }, { 'PAYMENT-SIGNATURE': 'private-credential' }]) {
  test(`guarded_fetch reconciles a lost signed GET with ${Object.keys(headers)[0]}`, async () => {
    const methods = [];
    const result = await setup({
      localCheckoutUrl: 'http://localhost/pay',
      payAdapter: undefined,
      fetchImpl: async (url, init) => {
        methods.push(init.method ?? 'GET');
        if (url !== PURCHASE.url) return Response.json({ headers, receipt: { invoiceId: INVOICE } });
        if (methods.length === 1) return Response.json({ priceXLM: 1.5 }, { status: 402 });
        throw new Error('disconnected');
      },
    })('guarded_fetch', { ...PURCHASE, purpose: 'premium' });
    assert.deepEqual(methods, ['GET', 'POST', 'GET']);
    assert.equal(result.receipt.invoiceId, INVOICE);
    for (const layer of [result, result.problemDetails]) {
      assert.equal(layer.code, 'PaymentOutcomeUncertain');
      assert.equal(layer.paymentUncertain, true);
      assert.equal(layer.signedStroops, 'unknown_reconcile_before_retry');
      assert.equal(layer.invoiceId, INVOICE);
    }
    assert.doesNotMatch(JSON.stringify(result), /private-credential/);
  });
}

test('guarded_fetch keeps a settled receipt when delivery fails', async () => {
  const receipt = { method: 'stellar', status: 'success', reference: TX };
  let gets = 0;
  const result = await setup({
    localCheckoutUrl: 'http://localhost/pay',
    payAdapter: undefined,
    fetchImpl: async (url) => url === PURCHASE.url
      ? Response.json({ priceXLM: 1.5 }, { status: ++gets === 1 ? 402 : 503 })
      : Response.json({ receipt }),
  })('guarded_fetch', { ...PURCHASE, purpose: 'premium' });
  assert.equal(gets, 2);
  assert.deepEqual(result.receipt, receipt);
  assert.equal(result.code, 'DeliveryVerificationFailed');
  assert.equal(result.problemDetails.paymentUncertain, false);
  assert.equal(result.problemDetails.signedStroops, 'settled_see_receipt');
});

for (const kind of ['malformed', 'oversized', 'redirected']) {
  test(`guarded_fetch discards ${kind} checkout error bodies`, async () => {
    let cancelled = false;
    const response = kind === 'malformed'
      ? new Response('{"receipt":', { status: 503 })
      : new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(65_537));
        },
        cancel() { cancelled = true; },
      }), { status: kind === 'redirected' ? 307 : 503 });
    const result = await setup({
      localCheckoutUrl: 'http://localhost/pay',
      payAdapter: undefined,
      fetchImpl: async (url) => url === PURCHASE.url ? Response.json({ priceXLM: 1.5 }, { status: 402 }) : response,
    })('guarded_fetch', { ...PURCHASE, purpose: 'premium' });
    assert.equal(result.decision, 'reject');
    assert.equal(result.receipt, null);
    if (kind !== 'malformed') assert.equal(cancelled, true);
  });
}

test('guarded_fetch reads a 503 JSON response at the exact 65,536-byte boundary', async () => {
  const prefix = JSON.stringify({ txHash: TX });
  const body = prefix.padEnd(65_536, ' ');
  const result = await setup({
    localCheckoutUrl: 'http://localhost/pay',
    payAdapter: undefined,
    fetchImpl: async (url) => url === PURCHASE.url
      ? Response.json({ priceXLM: 1.5 }, { status: 402 })
      : new Response(body, { status: 503 }),
  })('guarded_fetch', { ...PURCHASE, purpose: 'premium' });
  assert.deepEqual(result.receipt, { txHash: TX, invoiceId: null });
  assert.equal(result.paymentUncertain, true);
});

test('guarded_fetch cancels a stalled 503 error stream at the payment deadline', async () => {
  let cancelled = false;
  const result = await setup({
    webhook: 'http://localhost/pay',
    payAdapter: undefined,
    fetchImpl: async (url) => url === PURCHASE.url
      ? Response.json({ priceXLM: 1.5 }, { status: 402 })
      : new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 503 }),
  })('guarded_fetch', { ...PURCHASE, purpose: 'premium', timeoutMs: 100 });
  assert.equal(cancelled, true);
  assert.equal(result.receipt, null);
  assert.equal(result.paymentUncertain, true);
});

test('webhook validation blocks NAT64 and ORCHIDv2 while accepting public IPv6', () => {
  for (const address of ['64:ff9b::7f00:1', '64:ff9b:1:ffff::1', '2001:20::1', '2001:2f:ffff::1']) {
    assert.throws(() => validateWebhookEndpoint(`https://[${address}]/pay`), /public HTTPS URL/);
  }
  assert.equal(validateWebhookEndpoint('https://[2606:4700::1111]/pay'), 'https://[2606:4700::1111]/pay');
});
