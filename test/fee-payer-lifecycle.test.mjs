import assert from 'node:assert/strict';
import { Server } from 'node:http';
import { createRequire } from 'node:module';
import test from 'node:test';
import { acquireFeePayer, FeePayerBusy } from '../x402/fee-payer.mjs';
import { startLocalMppChargeServer, TESTNET_CAIP2 as net } from '../x402/vault-mpp.mjs';
import { startLocalX402Facilitator } from '../x402/vault-x402.mjs';

const require = createRequire(new URL('../x402/package.json', import.meta.url));
const { Keypair } = require('@stellar/stellar-sdk');
const epoch = 1900000000;
function clock(t) {
  let ms = 0;
  t.mock.method(Date, 'now', () => epoch * 1000 + ms);
  return offset => { ms = offset; };
}

test('four queued orders including a late arrival stay FIFO across a rejected job', async t => {
  clock(t);
  const take = () => acquireFeePayer(net, 'fifo');
  const head = await take();
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const trace = [];
  async function run(id) {
    const release = await take();
    trace.push(id);
    try {
      if (id === 1) {
        started.resolve();
        await finish.promise;
        throw new Error('fixture rejected');
      }
    } finally {
      trace.push(-id);
      release();
    }
  }
  const first = assert.rejects(run(1), /fixture rejected/);
  const rest = [run(2), run(3)];
  head();
  await started.promise;
  rest.push(run(4));
  await Promise.resolve();
  assert.deepEqual(trace, [1]);
  finish.resolve();
  await Promise.all([first, ...rest]);
  assert.deepEqual(trace, [1, -1, 2, -2, 3, -3, 4, -4]);
});

test('the entire backlog observes a pending payment through the last millisecond of maxTime', async t => {
  const tick = clock(t);
  const take = () => acquireFeePayer(net, 'pending');
  const release = await take();
  const backlog = Array.from({ length: 6 }, () => assert.rejects(take(), FeePayerBusy));
  release(epoch + 15);
  await Promise.all(backlog);
  tick(15999);
  await assert.rejects(take(), FeePayerBusy);
  tick(16000);
  (await take())();
});

test('one wallet on two networks and a second wallet keep independent lock and expiry states', async t => {
  const tick = clock(t);
  const a = () => acquireFeePayer(net, 'alpha');
  const b = () => acquireFeePayer('stellar:fixture', 'alpha');
  const c = () => acquireFeePayer(net, 'beta');
  const hold = await a();
  const blocked = assert.rejects(a(), FeePayerBusy);
  (await b())(epoch + 30);
  (await c())();
  hold(epoch + 10);
  await blocked;
  (await c())();
  tick(11000);
  (await a())();
  await assert.rejects(b(), FeePayerBusy);
  tick(31000);
  (await b())();
});

// Capture the application handlers without opening a socket or invoking RPC.
async function routes(t, issue) {
  const post = new Map();
  t.mock.method(require('express').application, 'post', (path, ...handlers) => {
    post.set(path, handlers.find(handler => handler.length === 2));
  });
  t.mock.method(Server.prototype, 'listen', (port, host, ready) => ready());
  t.mock.method(Server.prototype, 'address', () => ({ address: '127.0.0.1', port: 0 }));
  const seller = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3));
  await startLocalMppChargeServer({
    feePayerSecret: Keypair.fromRawEd25519Seed(Buffer.alloc(32, 4)).secret(),
    recipient: seller.publicKey(), invoices: { path: '/invoice', issue },
  });
  await startLocalX402Facilitator({ facilitatorSecret: seller.secret() });
  async function request(path, body) {
    const res = {
      setHeader() {}, status(code) { this.code = code; return this; },
      json(value) { this.value = value; },
    };
    await post.get(path)({ body }, res);
    return res.value;
  }
  // Invalid XDR stops at local parsing once the wallet is free.
  const accepted = { scheme: 'exact', network: net, amount: '1', asset: 'fixture', payTo: seller.publicKey() };
  return {
    invoice: id => request('/invoice', { id }),
    settle: () => request('/settle', {
      paymentRequirements: accepted,
      paymentPayload: { x402Version: 2, accepted, payload: { transaction: 'fixture' } },
    }),
  };
}

test('unconfirmed MPP invoice blocks queued x402 and invoices for 120s rounded up, then both recover', async t => {
  const tick = clock(t);
  tick(250);
  let calls = 0;
  const { invoice, settle } = await routes(t, async () => {
    if (++calls === 1) throw new Error('lost reply');
    return { ok: true };
  });
  const [lost, next, queued] = await Promise.all([invoice(1), settle(), invoice(2)]);
  assert.equal(lost.code, 'InvoiceNotConfirmed');
  assert.equal(next.errorReason, 'fee_payer_busy');
  assert.equal(queued.code, 'Busy');
  assert.equal(calls, 1);
  tick(121999);
  assert.equal((await settle()).errorReason, 'fee_payer_busy');
  tick(122000);
  assert.equal((await settle()).errorReason, 'invalid_exact_stellar_payload_malformed');
  assert.deepEqual(await invoice(3), { ok: true });
  assert.equal(calls, 2);
});

test('the invoice desk admits eight requests, releases its capacity and preserves queue order', async t => {
  clock(t);
  const gate = Promise.withResolvers();
  const seen = [];
  const { invoice } = await routes(t, async ({ id }) => {
    seen.push(id);
    await gate.promise;
    return { ok: true, id };
  });
  const batch = Array.from({ length: 8 }, (_, id) => invoice(id));
  assert.equal((await invoice(8)).code, 'Busy');
  assert.deepEqual(seen, [0]);
  gate.resolve();
  assert.equal((await Promise.all(batch)).every(r => r.ok), true);
  assert.deepEqual(await invoice(9), { ok: true, id: 9 });
  assert.deepEqual(seen, [0, 1, 2, 3, 4, 5, 6, 7, 9]);
});
