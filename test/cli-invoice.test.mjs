import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { parseArgs } from 'node:util';
import { StrKey } from '@stellar/stellar-sdk/base';
import { options, run, summary, usage } from '../cli/commands/invoice.mjs';
import { refused } from '../cli/lib/errors.mjs';
import { computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';
import { vaultCode } from './vault-code-fixture.mjs';

const merchant = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 1));
const vault = StrKey.encodeContract(Buffer.alloc(32, 2));
const network = 'stellar:testnet';
const invoiceId = 'ab'.repeat(32);
const descriptor = {
  version: 2, network, asset: StrKey.encodeContract(Buffer.alloc(32, 3)), merchant,
  method: 'GET', origin: 'https://shop.example', path: '/signal', query: 'a=1&a=2&z=red%20fox',
  sku: 'signal-β', bodyHash: '', amountBoundStroops: '20000000', expiryLedger: '3000',
};
const order = {
  schema: 'agentpay-guard/order/1', network, vault, mandateId: 'cd'.repeat(32), descriptor,
  purposeHash: computePurchaseCommitment(descriptor), maxTotalStroops: '60000000', protocol: 'mpp',
};

function fixture(t, file = 'private/shop/my order.json') {
  const saved = structuredClone(order);
  const read = fs.readFileSync;
  const mock = t.mock.method(fs, 'readFileSync', (path, ...args) =>
    path === file ? JSON.stringify(saved) : read(path, ...args));
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });

  const calls = [], requests = [], identities = [];
  const io = {
    note() {},
    async fetchImpl(url, init) {
      if (JSON.parse(init.body).method === 'getLedgerEntries') return vaultCode();
      requests.push({ url, init });
      return Response.json({ result: { sequence: 1000 } });
    },
    stellar: {
      async publicKey(name) { identities.push(name); return merchant; },
      async invoke(call) {
        calls.push(call);
        if (call.args.purpose_hash !== saved.purposeHash) {
          throw refused('Contract rejected the item.', { code: 'MandateMismatch' });
        }
        return invoiceId.toUpperCase();
      },
    },
  };
  const defaults = { order: file, source: 'my-shop', amount: '1.5' };
  const issue = (values, positionals = []) => run({ values: { ...defaults, ...values }, positionals, io });
  return { file, saved, calls, requests, identities, io, issue };
}

test('invoice registers the exact price, original commitment and a 720-ledger expiry', async t => {
  const { file, io, calls, requests, identities } = fixture(t);
  assert.doesNotMatch(summary, /\n/);
  assert.match(usage, /stellar agentpay invoice/);
  const args = ['--source', 'my-shop', '--amount', '1.5', '--order', file];
  const { data, text } = await run({ ...parseArgs({ args, options }), io });
  assert.deepEqual(identities, ['my-shop']);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://soroban-testnet.stellar.org');
  assert.equal(requests[0].init.method, 'POST');
  assert.equal(requests[0].init.redirect, 'error');
  assert.equal(JSON.parse(requests[0].init.body).method, 'getLatestLedger');
  const { nonce } = calls[0].args;
  assert.match(nonce, /^\d+$/);
  assert.ok(BigInt(nonce) < 2n ** 64n);
  assert.deepEqual(calls, [{
    contractId: vault, source: 'my-shop', fn: 'register_invoice',
    args: {
      merchant, amount: '15000000', purpose_hash: order.purposeHash,
      expiry_ledger: 1720, nonce, mandate_id: order.mandateId,
    },
  }]);
  assert.equal(data.invoiceId, invoiceId);
  assert.equal(data.payCommand, "stellar agentpay pay 'https://shop.example/signal?a=1&a=2&z=red%20fox' " +
    `--order '${file}' --invoice ${invoiceId} --source agent`);
  assert.ok(text.includes(data.payCommand));
  assert.ok(text.some(line => line.startsWith('Invoice ID') && line.includes(invoiceId)));
  assert.doesNotMatch(JSON.stringify({ data, text }).replaceAll(file, ''), /private|my-shop|in the order folder/);
});

test('equivalent URLs match, and the invoice lifetime never extends the order', async t => {
  const { issue, calls, saved } = fixture(t);
  saved.protocol = 'x402';
  const url = 'https://SHOP.example:443/signal?z=red+fox&a=1&a=2';
  await issue({ url, sku: descriptor.sku, 'expires-in': '25', amount: '0.0000001' });
  await issue({ 'expires-in': '9999' });
  assert.equal(calls[0].args.expiry_ledger, 1025);
  assert.equal(calls[0].args.amount, '1');
  assert.equal(calls[1].args.expiry_ledger, 3000);
  assert.notEqual(calls[0].args.nonce, calls[1].args.nonce);
});

test('the buyer command quotes literal apostrophes and shell punctuation', async t => {
  const { saved, issue } = fixture(t, "shop/O'Brien & Co.json");
  saved.descriptor.path = "/today's/$stock";
  saved.descriptor.query = '';
  saved.purposeHash = computePurchaseCommitment(saved.descriptor);
  const { data } = await issue();
  const quote = process.platform === 'win32' ? "''" : `'"'"'`;
  assert.equal(data.payCommand, `stellar agentpay pay 'https://shop.example/today${quote}s/$stock' ` +
    `--order 'shop/O${quote}Brien & Co.json' --invoice ${invoiceId} --source agent`);
});

test('changed items reach the contract with their own hash and propagate MandateMismatch', async t => {
  const { issue, calls } = fixture(t);
  for (const [values, change] of [
    [{ sku: 'other' }, { sku: 'other' }],
    [{ url: 'https://shop.example/signal?a=2&a=1&z=red+fox' }, { query: 'a=2&a=1&z=red%20fox' }],
    [{ url: 'https://other.example/item' }, { origin: 'https://other.example', path: '/item', query: '' }],
  ]) {
    await assert.rejects(issue(values), { exitCode: 3, code: 'MandateMismatch', message: 'Contract rejected the item.' });
    const args = calls.at(-1).args;
    assert.equal(args.purpose_hash, computePurchaseCommitment({ ...descriptor, ...change }));
    assert.equal(args.amount, '15000000');
    assert.equal(args.mandate_id, order.mandateId);
  }
  assert.equal(calls.length, 3);
});

test('large prices stay exact and both buyer limits apply before registration', async t => {
  const { issue, saved, calls } = fixture(t);
  saved.descriptor.amountBoundStroops = '9007199254740993';
  saved.purposeHash = computePurchaseCommitment(saved.descriptor);
  const amount = '900719925.4740993';
  await assert.rejects(issue({ amount }), { exitCode: 3, code: 'MandateExceeded' });
  saved.maxTotalStroops = '9007199254740995';
  await assert.rejects(issue({ amount: '900719925.4740994' }), { exitCode: 3, code: 'QuoteAmountExceeded' });
  await issue({ amount });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.amount, '9007199254740993');
});

test('invalid arguments do not trigger RPC or identity lookup', async t => {
  const { issue, requests, identities, calls } = fixture(t);
  for (const values of [
    { order: '' }, { source: ' ' }, { sku: ' ' }, { url: 'file:///item' }, { url: 'https://user:pass@shop.example/' },
    ...[undefined, '0', '-1', '1.00000001', '1e2', '9'.repeat(40)].map(amount => ({ amount })),
    ...['-1', '1.2', '0', '1', '4294967296'].map(n => ({ 'expires-in': n })),
  ]) await assert.rejects(issue(values), { exitCode: 2 });
  await assert.rejects(issue({}, ['extra']), { exitCode: 2 });
  assert.deepEqual([requests, identities, calls], [[], [], []]);
});

test('tampering, wrong shop, failed ledger reads and expired orders prevent registration', async t => {
  const { issue, io, calls, saved } = fixture(t);
  saved.descriptor.sku = 'edited';
  await assert.rejects(issue(), { exitCode: 3 });
  saved.descriptor.sku = descriptor.sku;
  const lookup = io.stellar.publicKey;
  io.stellar.publicKey = async () => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 4));
  await assert.rejects(issue(), { exitCode: 3, code: 'MandateMismatch' });
  io.stellar.publicKey = lookup;
  const onLedger = reply => async (url, init) => JSON.parse(init.body).method === 'getLedgerEntries' ? vaultCode() : reply();
  for (const sequence of [0, '1000', 1.5, 2 ** 32]) {
    io.fetchImpl = onLedger(() => Response.json({ result: { sequence } }));
    await assert.rejects(issue(), { exitCode: 1, message: /latest Stellar Testnet ledger/ });
  }
  io.fetchImpl = onLedger(() => { throw new Error('raw diagnostic'); });
  await assert.rejects(issue(), { exitCode: 1, message: 'Could not read the latest Stellar Testnet ledger.' });
  io.fetchImpl = onLedger(() => Response.json({ result: { sequence: 3000 } }));
  await assert.rejects(issue(), { exitCode: 3, code: 'MandateExpired' });
  assert.equal(calls.length, 0);
});

test('an invalid result after invocation is uncertain and is never retried', async t => {
  const { issue, io } = fixture(t);
  let count = 0;
  io.stellar.invoke = async () => { count++; return 'invalid'; };
  await assert.rejects(issue(), { exitCode: 4, hint: /Check the vault/ });
  assert.equal(count, 1);
});

test('invoice never signs for a contract that is not the published vault', async t => {
  const { io, calls, issue } = fixture(t);
  io.fetchImpl = async () => vaultCode(false);
  await assert.rejects(issue(), { exitCode: 3, code: 'UnknownVault' });
  io.fetchImpl = async () => { throw new Error('raw diagnostic'); };
  await assert.rejects(issue(), { exitCode: 1, message: /Nothing was signed/ });
  assert.deepEqual(calls, []);
});
