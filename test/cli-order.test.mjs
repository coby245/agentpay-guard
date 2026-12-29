import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StrKey } from '@stellar/stellar-sdk';
import { computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';
import { createMppStellarChargeChallenge, serializeMppChallenge } from '../sdk/mpp-wire.mjs';
import { buildDescriptor, checkOrder, readOrder, writeOrder } from '../cli/lib/order.mjs';
import { run as approve } from '../cli/commands/approve.mjs';
import { run as check } from '../cli/commands/check.mjs';

const url = 'https://SHOP.example:443/signal?z=red+fox&a=1&a=2';
const canonical = 'https://shop.example/signal?a=1&a=2&z=red%20fox';
const vault = StrKey.encodeContract(Buffer.alloc(32, 1));
const asset = StrKey.encodeContract(Buffer.alloc(32, 2));
const payTo = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 3));
const network = 'stellar:testnet';
const offer = { scheme: 'exact', network, asset, payTo, amount: '15000000' };
const quote = { protocol: 'x402', url, status: 402, offers: [offer] };
const params = { url, offer, sku: 'signal-β', amountBoundStroops: '15000000', expiryLedger: 19500 };
const descriptor = buildDescriptor(params);
const order = {
  schema: 'agentpay-guard/order/1', network, vault, mandateId: 'ab'.repeat(32), descriptor,
  purposeHash: computePurchaseCommitment(descriptor), maxTotalStroops: '30000000', protocol: 'x402',
};

function fixture(t, offers = [offer], state = { token: asset, invoice_only: true }) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'agentpay order '));
  t.after(() => dir.remove());
  const out = join(dir.path, 'my order.json');
  const calls = [], notes = [];
  const io = {
    now: () => Date.UTC(2026, 0, 1), note: line => notes.push(line),
    async fetchImpl(target, init) {
      if (init.method === 'POST') {
        assert.equal(target, 'https://soroban-testnet.stellar.org');
        assert.equal(JSON.parse(init.body).method, 'getLatestLedger');
        return Response.json({ result: { sequence: 2220 } });
      }
      assert.equal(init.method, 'GET');
      return Response.json({ x402Version: 2, accepts: offers.map((o) => ({ maxTimeoutSeconds: 60, extra: { areFeesSponsored: true }, ...o })) }, { status: 402 });
    },
    stellar: {
      async invoke(call) {
        calls.push(call);
        if (call.fn === 'get_state') {
          assert.equal(call.readOnly, true);
          return state;
        }
        assert.equal(call.fn, 'register_mandate');
        assert.ok(notes.some(line => line.includes(params.sku)));
        return order.mandateId;
      },
    },
  };
  const values = { vault, source: 'owner', sku: params.sku, out };
  const checkArgs = { positionals: [canonical], values: { order: out }, io };
  return { out, io, calls, approveArgs: { positionals: [url], values, io }, checkArgs };
}

test('descriptor uses the v2 GET fields and stable duplicate query keys', () => {
  assert.deepEqual(descriptor, {
    version: 2, network, asset, merchant: payTo, method: 'GET', origin: 'https://shop.example',
    path: '/signal', query: 'a=1&a=2&z=red%20fox', sku: params.sku, bodyHash: '',
    amountBoundStroops: '15000000', expiryLedger: '19500',
  });
  assert.deepEqual(buildDescriptor({ ...params, url: canonical }), descriptor);
  for (const bad of ['file:///data', 'https://user:pass@shop.example/', url + '%FF']) {
    assert.throws(() => buildDescriptor({ ...params, url: bad }), { exitCode: 2 });
  }
});

test('orders round-trip, require explicit replacement and reject malformed files and hash changes', t => {
  const { out } = fixture(t);
  writeOrder(out, order);
  assert.deepEqual(readOrder(out), order);
  assert.throws(() => writeOrder(out, order), /already exists/);
  writeOrder(out, { ...order, protocol: 'mpp' }, { force: true });
  assert.equal(readOrder(out).protocol, 'mpp');
  for (const change of [
    ...Object.keys(order).map(key => ({ [key]: undefined })), { extra: 'unexpected' }, { network: 'other' },
    { purposeHash: '0'.repeat(64) }, { descriptor: { ...descriptor, sku: 'swap' } },
    { descriptor: { ...descriptor, bodyHash: undefined } }, { maxTotalStroops: '0' }, { mandateId: 'bad' },
  ]) {
    writeFileSync(out, JSON.stringify({ ...order, ...change }));
    assert.throws(() => readOrder(out), { exitCode: 3 });
  }
  writeFileSync(out, '{');
  assert.throws(() => readOrder(out), /JSON/);
  assert.throws(() => writeOrder(out, { ...order, secret: 'unexpected' }, { force: true }), { exitCode: 3 });
  assert.equal(readFileSync(out, 'utf8'), '{');
});

test('one offer must satisfy every field and both limits without rounding', () => {
  const verify = (offers, target = order) => checkOrder(target, { url: canonical, quote: { ...quote, offers } });
  const other = { ...offer, asset: vault }, costly = { ...offer, amount: '15000001' };
  assert.deepEqual(verify([other, costly, offer]), { ok: true, offer, reasons: [] });
  assert.equal(verify([other, costly]).ok, false);
  for (const [change, reason] of [
    [{ network: 'other' }, /network/], [{ payTo: vault }, /merchant/], [other, /asset/],
    [costly, /max-price/], [{ amount: '-1' }, /amount/], [{ amount: '1e5' }, /amount/],
    [{ scheme: 'other' }, /scheme/], [{ expires: '2000-01-01T00:00:00Z' }, /expiry/],
    [{ expires: '2099-02-30T00:00:00Z' }, /expiry/],
  ]) assert.match(verify([{ ...offer, ...change }]).reasons.join(' '), reason);
  assert.match(verify([offer], { ...order, maxTotalStroops: '14999999' }).reasons.join(' '), /max-total/);
  assert.equal(checkOrder(order, { url, quote: { ...quote, url: url + '&extra=yes' } }).ok, false);
  assert.equal(checkOrder(order, { url, quote: { ...quote, protocol: 'mpp' } }).ok, false);
  assert.equal(checkOrder(order, { url, quote: { ...quote, status: 200 } }).ok, false);
});

test('approve previews, registers the matching offer and saves the arguments used on chain', async t => {
  const { calls, approveArgs, checkArgs, out } = fixture(t, [{ ...offer, asset: vault }, offer]);
  Object.assign(approveArgs.values, { 'max-price': '1.5000001', 'max-total': '900719925.4740993', 'expires-in': '100' });
  const { data } = await approve(approveArgs);
  const saved = readOrder(out);
  assert.equal(saved.descriptor.amountBoundStroops, '15000001');
  assert.equal(saved.mandateId, data.mandateId);
  assert.deepEqual(calls[1], {
    contractId: vault, source: 'owner', fn: 'register_mandate', args: {
      merchant: payTo, purpose_hash: saved.purposeHash, max_amount: '9007199254740993',
      expiry_ledger: 2320, nonce: calls[1].args.nonce,
    },
  });
  assert.match(calls[1].args.nonce, /^\d+$/);
  assert.equal((await check(checkArgs)).data.matches, true);
  await assert.rejects(approve(approveArgs), /already exists/);
  assert.equal(calls.length, 2);
  approveArgs.values.force = true;
  assert.equal((await approve(approveArgs)).data.mandateId, order.mandateId);
});

test('a price that expires during the ledger read is not approved', async t => {
  const { approveArgs, calls } = fixture(t, [{ ...offer, expires: '2026-01-01T00:00:01Z' }]);
  const { io } = approveArgs, { fetchImpl } = io;
  io.fetchImpl = async (target, init) => {
    if (init.method === 'POST') io.now = () => Date.UTC(2026, 0, 1) + 2_000;
    return fetchImpl(target, init);
  };
  await assert.rejects(approve(approveArgs), { exitCode: 3, message: /expiry/ });
  assert.deepEqual(calls.map(call => call.fn), ['get_state']);
});

test('after the ledger read only an equivalent live quote can replace a stale one', async t => {
  const stale = { ...offer, expires: '2026-01-01T00:00:01Z' };
  for (const dryRun of [false, true]) {
    for (const next of [offer, { ...offer, amount: '1' }, { ...offer, payTo: vault }]) {
      const { approveArgs, calls } = fixture(t, [stale, next]);
      approveArgs.values['dry-run'] = dryRun;
      const { io } = approveArgs, { fetchImpl } = io;
      io.fetchImpl = async (target, init) => {
        if (init.method === 'POST') io.now = () => Date.UTC(2026, 0, 1) + 2_000;
        return fetchImpl(target, init);
      };
      if (next === offer) assert.equal((await approve(approveArgs)).data.purposeHash, order.purposeHash);
      else await assert.rejects(approve(approveArgs), { exitCode: 3, message: /expiry/ });
      assert.equal(calls.length, next === offer && !dryRun ? 2 : 1);
    }
  }
});

test('dry run defaults to the price and 17280 ledgers with no registration or file', async t => {
  const { approveArgs, out, calls } = fixture(t);
  approveArgs.values['dry-run'] = true;
  const { data } = await approve(approveArgs);
  assert.equal(data.purposeHash, order.purposeHash);
  assert.equal(data.maxTotalStroops, offer.amount);
  assert.equal(data.dryRun, true);
  assert.equal(existsSync(out), false);
  assert.deepEqual(calls.map(c => c.fn), ['get_state']);
});

test('an output collision after registration preserves both orders without retrying', async t => {
  const { approveArgs, io, out, calls } = fixture(t);
  const { invoke } = io.stellar;
  io.stellar.invoke = async call => {
    const result = await invoke(call);
    if (call.fn === 'register_mandate') writeFileSync(out, 'existing file');
    return result;
  };
  await assert.rejects(approve(approveArgs), error => {
    assert.equal(error.exitCode, 1);
    assert.ok(error.message.includes(order.mandateId));
    assert.deepEqual(JSON.parse(error.hint.split('\n')[1]), { ...order, maxTotalStroops: offer.amount });
    return true;
  });
  assert.equal(readFileSync(out, 'utf8'), 'existing file');
  assert.equal(calls.length, 2);
});

test('invalid input, over-budget offers and bad ledger responses cannot register', async t => {
  const { approveArgs, io, out, calls } = fixture(t);
  for (const [name, value, exitCode] of [
    ['max-price', '0.00000001', 2], ['expires-in', '1.5', 2], ['expires-in', '4294967294', 2],
    ['max-total', '0', 2], ['max-price', '1.4999999', 3], ['max-total', '1', 3],
  ]) await assert.rejects(approve({ ...approveArgs, values: { ...approveArgs.values, [name]: value } }), { exitCode });
  const fetch = io.fetchImpl;
  io.fetchImpl = (target, init) => init.method === 'POST' ? Response.json({}) : fetch(target, init);
  await assert.rejects(approve(approveArgs), /ledger/);
  assert.ok(calls.every(call => call.readOnly));
  assert.equal(existsSync(out), false);
});

test('check names URL differences before GET and rejects a different merchant without signing', async t => {
  const { out, io, checkArgs } = fixture(t, [{ ...offer, payTo: vault }]);
  writeOrder(out, order);
  io.stellar = null;
  await assert.rejects(check(checkArgs), { exitCode: 3, message: /merchant/ });
  io.fetchImpl = () => new Response(null, { status: 200 });
  await assert.rejects(check(checkArgs), { exitCode: 3, message: /200/ });
  io.fetchImpl = () => assert.fail('Unexpected GET');
  for (const [bad, message] of [
    [url.replace('SHOP', 'other'), /origin/], [url.replace('signal', 'other'), /path/],
    [url.replace('a=1&a=2', 'a=2&a=1'), /query/], [url.replace('+', '%2B'), /query/],
  ]) await assert.rejects(check({ ...checkArgs, positionals: [bad] }), { exitCode: 3, message });
});

test('MPP charge checks the canonical URL and expires against the injected clock', async t => {
  const { out, io, checkArgs } = fixture(t);
  writeOrder(out, { ...order, protocol: 'mpp' });
  const header = serializeMppChallenge(createMppStellarChargeChallenge({
    amountStroops: offer.amount, currency: asset, recipient: payTo, expires: new Date(io.now() + 1000),
  }));
  io.fetchImpl = () => new Response(null, { status: 402, headers: { 'www-authenticate': header } });
  assert.equal((await check(checkArgs)).data.protocol, 'mpp');
  io.now = () => Date.UTC(2026, 0, 2);
  await assert.rejects(check(checkArgs), { exitCode: 3, message: /expiry/ });
});

test('approve refuses a quote or a vault that could not enforce the order', async t => {
  const unsponsored = fixture(t, [{ ...offer, extra: {} }]);
  await assert.rejects(approve(unsponsored.approveArgs), { exitCode: 3, message: /sponsors the network fee/ });
  const open = fixture(t, [offer], { token: asset, invoice_only: false });
  await assert.rejects(approve(open.approveArgs), { exitCode: 3, message: /without an invoice/ });
  for (const { calls } of [unsponsored, open]) assert.ok(calls.every(call => call.readOnly));
});

test('approve finds an unusable file name or lifetime before it touches the vault', async t => {
  const { approveArgs, calls, out } = fixture(t);
  const bad = [[{ out: join(out, '..', 'missing', 'o.json') }, 1], [{ out: join(out, '..', 'x'.repeat(300)) }, 1],
    [{ out: out + '\u200e' }, 2], [{ 'expires-in': '3' }, 2]];
  for (const [change, exitCode] of bad) {
    await assert.rejects(approve({ ...approveArgs, values: { ...approveArgs.values, ...change } }), { exitCode });
  }
  assert.deepEqual(calls, []);
});
