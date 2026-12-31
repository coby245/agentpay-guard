import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { Socket } from 'node:net';
import test, { after, mock } from 'node:test';
import * as sdk from '../x402/node_modules/@stellar/stellar-sdk/lib/esm/index.js';
import { createMppStellarChargeChallenge, serializeMppChallenge, serializeMppReceipt } from '../sdk/mpp-wire.mjs';
import { computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';
import { run } from '../cli/commands/pay.mjs';
import { payHttp402FromVault } from '../x402/vault-x402.mjs';
import { INVOICE_PATH } from '../sdk/merchant-invoices.mjs';

const { x402 } = JSON.parse(fs.readFileSync(new URL('../testdata/vectors-v64.json', import.meta.url)));
const passphrase = sdk.Networks.TESTNET;
const recorded = new sdk.FeeBumpTransaction(x402.envelopeXdr, passphrase).innerTransaction;
const op = recorded.operations[0];
const [vault, merchant, atomic] = op.func.value.args.map(sdk.scValToNative);
const asset = sdk.Address.fromScAddress(op.func.value.contractAddress).toString();
const amount = String(atomic);
const ledger = op.auth[0].credentials.addressV2.signatureExpirationLedger - 10;
const network = 'stellar:testnet';
const url = 'https://shop.invalid/signal?tier=basic';
const agent = sdk.Keypair.random();
const invoiceId = 'ab'.repeat(32), mandateId = 'cd'.repeat(32), txHash = 'ef'.repeat(32);
const descriptor = {
  version: 2, merchant, network, asset, method: 'GET', origin: 'https://shop.invalid', path: '/signal',
  query: 'tier=basic', sku: 'signal', bodyHash: '', amountBoundStroops: amount, expiryLedger: String(ledger + 500),
};
const purposeHash = computePurchaseCommitment(descriptor);
const order = { schema: 'agentpay-guard/order/1', network, vault, mandateId, descriptor, purposeHash, maxTotalStroops: amount };
const offer = { scheme: 'exact', network, asset, payTo: merchant, amount, maxTimeoutSeconds: 60, extra: { areFeesSponsored: true } };
const encode = obj => Buffer.from(JSON.stringify(obj)).toString('base64');
const xHeader = { 'payment-response': encode({ success: true, transaction: txHash, payer: vault, network }) };
const mHeader = { 'payment-receipt': serializeMppReceipt({
  method: 'stellar', status: 'success', reference: txHash, timestamp: new Date().toISOString(),
}) };

// Keep orders in memory and exercise both SDK signing paths without a network connection.
const read = fs.readFileSync;
mock.method(fs, 'readFileSync', (file, ...args) => {
  if (file === 'x402.json' || file === 'mpp.json') return JSON.stringify({ ...order, protocol: file.split('.')[0] });
  return read(file, ...args);
});
syncBuiltinESMExports();
mock.method(Socket.prototype, 'connect', () => assert.fail('Unexpected network connection'));
after(() => { mock.restoreAll(); syncBuiltinESMExports(); });

function entry() {
  const auth = sdk.xdr.SorobanAuthorizationEntry.fromXdr(op.auth[0].toXdr());
  auth.credentials.addressV2.signature = sdk.xdr.ScVal.scvVoid();
  return auth;
}

const requireX402 = createRequire(new URL('../x402/package.json', import.meta.url));
for (const lib of new Set([sdk, requireX402('@stellar/stellar-sdk')])) {
  const rpc = lib.rpc.Server.prototype;
  mock.method(rpc, 'getNetwork', async () => ({ passphrase }));
  mock.method(rpc, 'getLatestLedger', async () => ({ sequence: ledger }));
  mock.method(rpc, 'prepareTransaction', async tx => {
    const env = tx.toEnvelope();
    env.value.tx.operations[0].body.value.auth = [lib.xdr.SorobanAuthorizationEntry.fromXdr(entry().toXdr())];
    return new lib.Transaction(env.toXDR('base64'), passphrase);
  });
  mock.method(rpc, 'simulateTransaction', async tx => ({
    _parsed: true, latestLedger: ledger, events: [], minResourceFee: '20590',
    transactionData: new lib.SorobanDataBuilder(recorded.toEnvelope().value.tx.ext.value),
    result: { auth: tx.operations[0].auth.length ? tx.operations[0].auth : [entry()], retval: lib.xdr.ScVal.scvVoid() },
  }));
  mock.method(lib.Horizon.Server.prototype, 'ledgers', () => ({
    limit() { return this; }, order() { return this; }, async call() { return { records: [] }; },
  }));
}

function attempt({ protocol = 'x402', invoice, args, target = url, change, reply, bodyQuote = false, feePayer = true, signer = agent, offers, shop, quoteStatus, quoteError, onSigned } = {}) {
  const events = [];
  const values = { order: protocol + '.json', invoice: invoiceId.toUpperCase(), source: 'agent', ...args };
  const io = {
    now: () => Date.UTC(2026, 0, 1) + (events.includes('invoice') ? 2_000 : 0) + (events.includes('key') ? 2_000 : 0), note() {},
    stellar: {
      async publicKey(name) {
        assert.equal(name, 'agent');
        return agent.publicKey();
      },
      async invoke(call) {
        if (call.fn === 'get_agent_signer') return Buffer.from(signer.rawPublicKey()).toString('hex');
        events.push('invoice');
        assert.deepEqual(call, { contractId: vault, source: merchant, fn: 'get_invoice', args: { invoice_id: invoiceId }, readOnly: true });
        return invoice === null ? null : { merchant, amount, mandate_id: mandateId, purpose_hash: purposeHash,
          used: false, cancelled: false, expiry_ledger: ledger + 50, ...invoice };
      },
      async secret(name) {
        events.push('key');
        assert.equal(name, 'agent');
        return agent.secret();
      },
    },
    async fetchImpl(request, init) {
      if (request === 'https://soroban-testnet.stellar.org') return Response.json({ result: { sequence: ledger } });
      if (shop && request === 'https://shop.invalid' + INVOICE_PATH) {
        events.push('request');
        assert.equal(init.redirect, 'manual');
        assert.deepEqual(JSON.parse(init.body),
          { vault, mandateId, url, amountBoundStroops: amount, expiryLedger: descriptor.expiryLedger });
        return shop();
      }
      assert.equal(request, url);
      assert.equal(init.redirect, 'manual');
      assert.equal(init.method, 'GET');
      const mpp = protocol === 'mpp';
      if (init.headers) {
        events.push('signed');
        const header = new Headers(init.headers).get(mpp ? 'authorization' : 'payment-signature');
        const { payload, accepted } = JSON.parse(Buffer.from(header.replace(/^Payment /, ''), 'base64url'));
        const signed = new sdk.Transaction(payload.transaction, passphrase);
        onSigned?.(accepted, signed.operations[0].auth[0].credentials.addressV2.signatureExpirationLedger);
        const proof = sdk.scValToNative(signed.operations[0].auth[0].credentials.addressV2.signature);
        assert.equal(Buffer.from(proof.invoice_id).toString('hex'), invoiceId);
        return reply ? reply() : Response.json({ item: 'signal' }, { status: 201, headers: mpp ? mHeader : xHeader });
      }
      events.push('quote');
      if (quoteError) throw quoteError;
      if (quoteStatus) return new Response(null, { status: quoteStatus });
      const doc = mpp ? createMppStellarChargeChallenge({ amountStroops: amount, currency: asset, recipient: merchant, feePayer })
        : { x402Version: 2, resource: { url }, accepts: offers ?? [{ ...offer, asset: vault }, { ...offer, ...change }] };
      if (bodyQuote) return Response.json(doc, { status: 402 });
      const headers = mpp ? { 'www-authenticate': serializeMppChallenge(doc) } : { 'payment-required': encode(doc) };
      return new Response(null, { status: 402, headers });
    },
  };
  return { events, result: run({ values, positionals: [target], io }) };
}

test('bad arguments and a different URL stop before the quote and key lookup', async () => {
  for (const args of [{ invoice: 'bad' }, { invoice: 'x'.repeat(64) }, { source: '' }, { order: '' }]) {
    const { result, events } = attempt({ args });
    await assert.rejects(result, { exitCode: 2 });
    assert.deepEqual(events, []);
  }
  const { result, events } = attempt({ target: url + '&extra=1' });
  await assert.rejects(result, { exitCode: 3, message: /query/ });
  assert.deepEqual(events, []);
});

test('a price that expires while the key is read is replaced by the one still valid', async t => {
  t.mock.method(Date, 'now', () => Date.UTC(2026, 0, 1) + 4_000);
  const at = ms => new Date(Date.UTC(2026, 0, 1) + ms).toISOString();
  let signed;
  const { result } = attempt({
    offers: [{ ...offer, expires: at(3_000) }, { ...offer, expires: at(60_000) }], onSigned: accepted => { signed = accepted; },
  });
  await result;
  assert.equal(signed.expires, at(60_000));
});

test('an array is not a timestamp and cannot hide a later payable price', async () => {
  const bad = { ...offer, expires: [4070908800] };
  const live = { ...offer, expires: 4070908800 };
  const rejected = attempt({ offers: [bad] });
  await assert.rejects(rejected.result, { exitCode: 3, message: /expiry/ });
  assert.deepEqual(rejected.events, ['quote']);
  for (const offers of [[bad, live], [live, bad]]) {
    const paid = attempt({ offers, onSigned: accepted => assert.equal(accepted.expires, live.expires) });
    await paid.result;
    assert.deepEqual(paid.events, ['quote', 'invoice', 'key', 'signed']);
  }
});

const badTimeouts = [undefined, null, 'bad', '60', 0, -1].map(maxTimeoutSeconds => ({ ...offer, maxTimeoutSeconds }));

test('x402 CLI skips invalid maxTimeoutSeconds and stops before key lookup if none are valid', async () => {
  const rejected = attempt({ offers: badTimeouts });
  await assert.rejects(rejected.result, { exitCode: 3, message: /maxTimeoutSeconds/ });
  assert.deepEqual(rejected.events, ['quote']);
  const paid = attempt({ offers: [...badTimeouts, offer], onSigned: accepted => assert.deepEqual(accepted, offer) });
  await paid.result;
  assert.deepEqual(paid.events, ['quote', 'invoice', 'key', 'signed']);
});

test('x402 CLI and vault preserve positive finite maxTimeoutSeconds when signing', async () => {
  for (const maxTimeoutSeconds of [60.5, 2 ** 53, Number.MAX_VALUE]) {
    const quoted = { ...offer, maxTimeoutSeconds };
    const { result, events } = attempt({ offers: [quoted], onSigned(accepted, expiration) {
      assert.deepEqual(accepted, quoted);
      if (maxTimeoutSeconds > 2 ** 32) assert.equal(expiration, Number(descriptor.expiryLedger));
    } });
    await result;
    assert.deepEqual(events, ['quote', 'invoice', 'key', 'signed']);
  }
});

test('x402 vault skips invalid maxTimeoutSeconds and never signs a zero timeout', async t => {
  const sign = t.mock.method(createRequire(import.meta.url)('@stellar/stellar-sdk').Keypair.prototype, 'sign');
  const pay = accepts => payHttp402FromVault({
    url, vaultContractId: vault, agentSecret: agent.secret(), invoiceId,
    commitment: descriptor, approvedCommitmentHash: purposeHash,
    fetchImpl: async (_, init) => init.headers ? new Response(null, { headers: xHeader })
      : new Response(null, { status: 402, headers: { 'payment-required': encode({ x402Version: 2, accepts }) } }),
  });
  for (const bad of badTimeouts) await assert.rejects(pay([bad]), /maxTimeoutSeconds/);
  assert.equal(sign.mock.callCount(), 0);
  const { headers } = await pay([...badTimeouts, offer]);
  assert.deepEqual(JSON.parse(Buffer.from(headers['PAYMENT-SIGNATURE'], 'base64')).accepted, offer);
  assert.equal(sign.mock.callCount(), 1);
});

test('a malformed URL and a shop outage are not reported as a mismatch', async () => {
  for (const [options, expected, seen] of [
    [{ target: 'not-a-url' }, { exitCode: 2 }, []],
    [{ quoteStatus: 503 }, { exitCode: 1, code: 'HTTP_503' }, ['quote']],
    [{ quoteStatus: 408 }, { exitCode: 1, code: 'HTTP_408' }, ['quote']],
    [{ quoteStatus: 429 }, { exitCode: 1, code: 'HTTP_429' }, ['quote']],
    [{ quoteStatus: 200 }, { exitCode: 3, code: 'MandateMismatch' }, ['quote']],
  ]) {
    const { result, events } = attempt(options);
    await assert.rejects(result, expected);
    assert.deepEqual(events, seen);
  }
});

test('pay reports a stopped shop before signing a payment', async () => {
  const cause = Object.assign(new Error('private diagnostic'), { code: 'ECONNREFUSED' });
  const error = new TypeError('fetch failed', { cause });
  for (const options of [{ quoteError: error }, { args: { invoice: undefined }, shop: () => { throw error; } }]) {
    const { result, events } = attempt(options);
    await assert.rejects(result, { exitCode: 1, code: 'ECONNREFUSED', hint: /address.*port.*shop is running/i });
    assert.deepEqual(events, options.shop ? ['quote', 'request'] : ['quote']);
  }
});

test('long numbers in plain text are shown as sent, and an unclear payment names its invoice', async () => {
  const number = '12345678901234567890';
  for (const protocol of ['x402', 'mpp']) {
    const headers = protocol === 'mpp' ? mHeader : xHeader;
    const { data, text } = await attempt({ protocol, reply: () => new Response(number, { headers }) }).result;
    assert.equal(data.body, number);
    assert.equal(text.at(-1), JSON.stringify(number));
    await assert.rejects(attempt({ protocol, reply: () => { throw new Error('lost'); } }).result,
      error => error.exitCode === 4 && error.hint.includes(invoiceId) && error.details.invoiceId === invoiceId);
  }
});

test('quote and invoice refusals never read the agent key', async () => {
  for (const change of [{ amount: String(atomic + 1n) }, { network: 'other' }, { payTo: vault }, { asset: vault }]) {
    const { result, events } = attempt({ change });
    await assert.rejects(result, { exitCode: 3 });
    assert.deepEqual(events, ['quote']);
  }
  for (const invoice of [null, { used: true }, { cancelled: true }, { mandate_id: txHash }, { purpose_hash: txHash },
    { merchant: vault }, { amount: '1' }, { expiry_ledger: ledger }]) {
    const { result, events } = attempt({ invoice });
    await assert.rejects(result, { exitCode: 3 });
    assert.deepEqual(events, ['quote', 'invoice']);
  }
  const other = attempt({ signer: sdk.Keypair.random() });
  await assert.rejects(other.result, { exitCode: 3, message: /not the agent registered/ });
  assert.deepEqual(other.events, ['quote', 'invoice']);
  const { result, events } = attempt({ protocol: 'mpp', feePayer: false });
  await assert.rejects(result, { exitCode: 3 });
  assert.deepEqual(events, ['quote']);
  const stale = attempt({ change: { expires: '2026-01-01T00:00:01Z' } });
  await assert.rejects(stale.result, { exitCode: 3, message: /expiry/ });
  assert.deepEqual(stale.events, ['quote', 'invoice']);
});

for (const protocol of ['mpp', 'x402']) {
  test(protocol + ' sends one signed request and prints the receipt, link and content', async () => {
    for (const bodyQuote of [false, true]) {
      const { result, events } = attempt({ protocol, bodyQuote });
      const { data, text } = await result;
      assert.deepEqual(events, ['quote', 'invoice', 'key', 'signed']);
      assert.deepEqual(data, { protocol, network, status: 201, txHash, invoiceId,
        explorer: 'https://stellar.expert/explorer/testnet/tx/' + txHash, body: { item: 'signal' } });
      assert.ok(text.includes(data.explorer) && text.join(' ').includes('signal'));
    }
  });

  test(protocol + ' preserves the transaction on stream failure and never retries a lost reply', async () => {
    for (const broken of [true, false]) {
      const { result, events } = attempt({ protocol, reply() {
        if (!broken) throw new Error('private transport details');
        const stream = new ReadableStream({ pull(controller) { controller.error(new Error('reset')); } });
        return new Response(stream, { headers: protocol === 'mpp' ? mHeader : xHeader });
      } });
      await assert.rejects(result, err => {
        assert.equal(err.exitCode, 4);
        assert.match(err.hint, /ledger.*Do not pay again/);
        assert.equal(err.message.includes(txHash), broken);
        assert.doesNotMatch(err.message, /private transport/);
        return true;
      });
      assert.deepEqual(events, ['quote', 'invoice', 'key', 'signed']);
    }
  });
}

test('a signed response distinguishes uncertainty from failed delivery with a receipt', async () => {
  for (const [status, headers, exitCode] of [[402, {}, 4], [200, {}, 4], [402, xHeader, 1], [503, xHeader, 1]]) {
    const { result } = attempt({ reply: () => new Response('error', { status, headers }) });
    await assert.rejects(result, { exitCode, message: new RegExp('HTTP ' + status), hint: /Do not pay again/ });
  }
  for (const protocol of ['mpp', 'x402']) {
    const { result } = attempt({ protocol, reply: () => Response.json({ paymentUncertain: true, txHash }, { status: 504 }) });
    await assert.rejects(result, { exitCode: 4, message: new RegExp(txHash), hint: /ledger.*Do not pay again/,
      details: { status: 504, txHash, invoiceId } });
  }
});

test('reports the actual HTTP status even if receipt parsing fails or the merchant reports failure', async () => {
  const malformed = attempt({ protocol: 'mpp', reply: () => new Response('OK', { headers: { 'payment-receipt': '!' } }) });
  await assert.rejects(malformed.result, { exitCode: 4, message: /HTTP 200/ });
  const headers = { 'payment-response': encode({ success: false, network, transaction: '' }) };
  await assert.rejects(attempt({ reply: () => new Response('OK', { headers }) }).result,
    { exitCode: 4, code: 'PaymentRejected', message: /HTTP 200.*failed payment/ });
});

test('redacts seed-shaped text in merchant content', async () => {
  const { result } = attempt({ reply: () => new Response('S' + 'A'.repeat(55), { headers: xHeader }) });
  const { data, text } = await result;
  assert.ok(data.body === '[redacted]' && text.join(' ').includes('[redacted]'));
});

test('pays the quoted price that matches the invoice, in any order', async () => {
  const cheaper = { ...offer, amount: String(atomic - 1n) };
  for (const offers of [[cheaper, offer], [offer, cheaper]]) await attempt({ offers }).result;
  const { result, events } = attempt({ offers: [cheaper] });
  await assert.rejects(result, { exitCode: 3, code: 'InvoiceMismatch' });
  assert.deepEqual(events, ['quote', 'invoice']);
});

test('text that looks like JSON stays text, and a contradictory MPP settlement is not a success', async () => {
  for (const content of ['{"paymentUncertain":true}', '12345678901234567890']) {
    const { result } = attempt({ protocol: 'mpp', reply: () => Response.json(content, { headers: mHeader }) });
    assert.equal((await result).data.body, content);
  }
  for (const mppSettlement of [{ txHash: 'bc'.repeat(32) }, { txHash, payerVault: merchant }]) {
    const { result } = attempt({ protocol: 'mpp', reply: () => Response.json({ mppSettlement }, { headers: mHeader }) });
    await assert.rejects(result, { exitCode: 4, hint: /Do not pay again/ });
  }
  const lost = attempt({ protocol: 'mpp', reply: () => Response.json({ mppSettlement: { txHash } }) });
  await assert.rejects(lost.result, { exitCode: 4, message: new RegExp(txHash) });
});

for (const protocol of ['x402', 'mpp']) test(`${protocol} pay can ask the shop for the invoice`, async () => {
  const { result, events } = attempt({ protocol, args: { invoice: undefined }, shop: () => Response.json({ ok: true, invoiceId }) });
  assert.equal((await result).data.invoiceId, invoiceId);
  assert.deepEqual(events, ['quote', 'request', 'invoice', 'quote', 'key', 'signed']);
});

test('an invoice from the shop is still checked against the approval', async () => {
  const { result, events } = attempt({
    args: { invoice: undefined }, shop: () => Response.json({ ok: true, invoiceId }), invoice: { purpose_hash: '00'.repeat(32) },
  });
  await assert.rejects(result, { exitCode: 3, code: 'MandateMismatch' });
  assert.deepEqual(events, ['quote', 'request', 'invoice']);
});

test('a shop that refuses or cannot issue an invoice stops the payment before the key is read', async () => {
  const no = (code, status = 409) => () => Response.json({ ok: false, code }, { status });
  for (const [shop, expected] of [
    [no('MandateMismatch'), { exitCode: 3, code: 'MandateMismatch', message: /different item/ }],
    [no('UnknownProduct'), { exitCode: 3, code: 'UnknownProduct' }],
    [no('MandateExceeded'), {
      exitCode: 3, code: 'MandateExceeded', message: /No new payment was sent/, hint: /earlier run may have paid/,
    }],
    [no('\u001b[31mfree text'), { exitCode: 1, message: /^The shop could not issue an invoice/ }],
    [no('constructor'), { exitCode: 1 }],
    [() => new Response('Cannot POST', { status: 404 }), { exitCode: 1, hint: /--invoice/ }],
    [() => new Response(null, { status: 302, headers: { location: 'https://evil.invalid' } }), { exitCode: 1 }],
    [() => Response.json({ ok: true, invoiceId: 'nope' }), { exitCode: 1 }],
    [() => { throw new Error('offline'); }, { exitCode: 1, message: /did not answer/ }],
  ]) {
    const { result, events } = attempt({ args: { invoice: undefined }, shop });
    await assert.rejects(result, expected);
    assert.deepEqual(events, ['quote', 'request']);
  }
});
