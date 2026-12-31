import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { deserializeMppChallenge, serializeMppCredential } from '../sdk/mpp-wire.mjs';
import { createVaultMppCredential, startLocalMppChargeServer } from '../x402/vault-mpp.mjs';

const sdk = createRequire(new URL('../x402/package.json', import.meta.url))('@stellar/stellar-sdk');
const { x402 } = JSON.parse(readFileSync(new URL('../testdata/vectors-v64.json', import.meta.url)));
const passphrase = sdk.Networks.TESTNET;
const sample = new sdk.FeeBumpTransaction(x402.envelopeXdr, passphrase).innerTransaction;
const op = sample.operations[0];
const args = op.func.value.args;
const [vaultContractId, recipient, amount] = args.map(v => sdk.scValToNative(v));
const currency = sdk.Address.fromScAddress(op.func.value.contractAddress).toString();
const ledger = op.auth[0].credentials.addressV2.signatureExpirationLedger - 10;

// Real local HTTP, vault signatures and transaction assembly. Only the ledger is simulated.
function offline(t) {
  const rpc = sdk.rpc.Server.prototype;
  const state = { sequence: 40, sent: [], reads: 0 };
  t.mock.method(rpc, 'getNetwork', async () => ({ passphrase }));
  t.mock.method(rpc, 'getLatestLedger', async () => ({ sequence: ledger }));
  t.mock.method(rpc, 'prepareTransaction', async tx => {
    const env = tx.toEnvelope();
    const entry = sdk.xdr.SorobanAuthorizationEntry.fromXdr(op.auth[0].toXdr());
    entry.credentials.addressV2.signature = sdk.xdr.ScVal.scvVoid();
    env.value.tx.operations[0].body.value.auth = [entry];
    return new sdk.Transaction(env.toXDR('base64'), passphrase);
  });
  t.mock.method(rpc, 'getAccount', async key => {
    state.reads++;
    if (state.offline) throw new Error('Account unavailable');
    return new sdk.Account(key, String(state.sequence));
  });
  t.mock.method(rpc, 'simulateTransaction', async tx => ({
    _parsed: true, latestLedger: ledger, minResourceFee: '20000',
    events: [{ event: {
      type: { name: 'contract' }, contractId: sdk.StrKey.decodeContract(currency),
      body: { v0: { topics: [sdk.xdr.ScVal.scvSymbol('transfer'), args[0], args[1]], data: args[2] } },
    } }],
    transactionData: new sdk.SorobanDataBuilder(sample.toEnvelope().value.tx.ext.value),
    result: { auth: tx.operations[0].auth, retval: sdk.xdr.ScVal.scvVoid() },
  }));
  t.mock.method(rpc, 'sendTransaction', async tx => {
    state.sent.push(tx.sequence);
    return state.send ? state.send(tx) : { status: 'PENDING' };
  });
  t.mock.method(rpc, 'getTransaction', async hash => {
    if (state.confirm) return state.confirm(hash);
    await sleep(30); // The next sequence is visible only after confirmation.
    state.sequence++;
    return { status: 'SUCCESS' };
  });
  const sponsor = sdk.Keypair.random();
  const agentSecret = sdk.Keypair.random().secret();
  let invoice = 0;
  async function shop(options = {}) {
    const server = await startLocalMppChargeServer({
      feePayerSecret: sponsor.secret(), currency, recipient, amountStroops: String(amount), ...options,
    });
    t.after(server.close);
    return server.url;
  }
  async function order(url, maxTime) {
    const quote = await fetch(url);
    await quote.body.cancel();
    const challenge = deserializeMppChallenge(quote.headers.get('www-authenticate'));
    const { credential } = await createVaultMppCredential({
      challenge, vaultContractId, agentSecret, invoiceId: String(++invoice).padStart(64, '0'),
    });
    if (maxTime) {
      const tx = new sdk.Transaction(credential.payload.transaction, passphrase);
      const env = tx.toEnvelope();
      env.value.tx.cond.value.maxTime = BigInt(maxTime);
      credential.payload.transaction = env.toXDR('base64');
    }
    const authorization = serializeMppCredential(credential);
    return async () => {
      const res = await fetch(url, { headers: { authorization } });
      return { status: res.status, body: await res.json() };
    };
  }
  return { state, shop, order };
}

test('parallel MPP orders on two servers sharing a fee payer get distinct sequences and HTTP 200', async t => {
  const { state, shop, order } = offline(t);
  const buy = await Promise.all([order(await shop()), order(await shop())]);
  const results = await Promise.all(buy.map(send => send()));
  assert.deepEqual(results.map(r => r.status), [200, 200]);
  assert.deepEqual(state.sent, ['41', '42']);
});

test('a failed account read and a definitive rejection both release the MPP fee payer', async t => {
  const { state, shop, order } = offline(t);
  const url = await shop();
  const send = await order(url), next = await order(url);
  state.offline = true;
  assert.equal((await send()).status, 502);
  state.offline = false;
  for (const status of ['ERROR', 'TRY_AGAIN_LATER']) {
    state.send = () => ({ status });
    assert.equal((await send()).status, 402);
  }
  state.send = null;
  assert.equal((await next()).status, 200);
  assert.deepEqual(state.sent, ['41', '41', '41']);
});

for (const step of ['send', 'confirm', 'timeout']) {
  test('uncertain MPP ' + step + ' blocks reuse until after maxTime, even on another server', async t => {
    const { state, shop, order } = offline(t);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    if (step === 'timeout') {
      const wait = globalThis.setTimeout;
      t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => wait(fn, ms === 1500 ? 0 : ms, ...args));
      state.confirm = () => ({ status: 'NOT_FOUND' });
    } else {
      state[step] = () => { throw new Error('RPC disconnected'); };
    }
    const first = await order(await shop(), Math.floor(now / 1000) + 20);
    const next = await order(await shop());
    const lost = await first();
    assert.equal(lost.body.paymentUncertain, true);
    assert.match(lost.body.txHash, /^[0-9a-f]{64}$/);
    assert.equal(lost.status, step === 'timeout' ? 504 : 502);
    state.send = state.confirm = null;
    const busy = await next();
    assert.equal(busy.status, 503);
    assert.equal(busy.body.reasonCode, 'fee_payer_busy');
    assert.match(busy.body.detail, /try again later/i);
    assert.ok(!busy.body.paymentUncertain && !busy.body.txHash);
    assert.equal(state.reads, 1);
    assert.deepEqual(state.sent, ['41']);
    const unrelated = await order(await shop({ feePayerSecret: sdk.Keypair.random().secret() }));
    assert.equal((await unrelated()).status, 200);
    now += 21_000;
    assert.equal((await next()).status, 200);
  });
}

for (const result of ['SUCCESS', 'FAILED']) {
  test('MPP releases the payment after a retry confirms ' + result + ' without resubmitting', async t => {
    const { state, shop, order } = offline(t);
    const buy = await order(await shop()), next = await order(await shop());
    state.send = () => { throw new Error('RPC disconnected'); };
    const lost = await buy();
    assert.equal(lost.body.paymentUncertain, true);
    state.send = null;
    state.confirm = hash => {
      assert.equal(hash, lost.body.txHash);
      state.sequence++;
      return { status: result };
    };
    const checked = await buy();
    assert.equal(checked.status, result === 'SUCCESS' ? 200 : 402);
    assert.deepEqual(state.sent, ['41']);
    state.confirm = null;
    assert.equal((await next()).status, 200);
    assert.deepEqual(state.sent, ['41', '42']);
  });
}

test('confirming an older MPP payment leaves a newer pending sequence locked', async t => {
  const { state, shop, order } = offline(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const url = await shop();
  const old = await order(url, Math.floor(now / 1000) + 5);
  const recent = await order(url), next = await order(url);
  state.send = () => { throw new Error('RPC disconnected'); };
  const lost = await old();
  now += 6_000;
  assert.equal((await recent()).body.paymentUncertain, true);
  state.confirm = hash => ({ status: hash === lost.body.txHash ? 'SUCCESS' : 'NOT_FOUND' });
  assert.equal((await old()).status, 200);
  assert.equal((await next()).body.reasonCode, 'fee_payer_busy');
  assert.equal(state.sent.length, 2);
});

for (const expired of ['challenge', 'timeBounds']) {
  test('MPP checks ' + expired + ' again after waiting for the fee payer', async t => {
    const { state, shop, order } = offline(t);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const first = await order(await shop());
    const url = await shop({ challengeTtlMs: expired === 'challenge' ? 10_000 : 180_000 });
    const next = await order(url, expired === 'timeBounds' ? Math.floor(now / 1000) + 10 : null);
    const started = Promise.withResolvers();
    state.confirm = async () => {
      started.resolve();
      await sleep(40);
      now += 11_000;
      return { status: 'SUCCESS' };
    };
    const running = first();
    await started.promise;
    const refused = await next();
    assert.equal((await running).status, 200);
    assert.equal(refused.status, 402);
    assert.match(refused.body.reasonCode, /expired/);
    assert.deepEqual(state.sent, ['41']);
  });
}

test('the invoice route and MPP share the merchant sequence when the merchant sponsors payments', async t => {
  const { state, shop, order } = offline(t);
  const seller = sdk.Keypair.random();
  const registering = Promise.withResolvers();
  // The invoice signer is the recipient, even when this shop uses a separate sponsor.
  const invoiceUrl = await shop({ recipient: seller.publicKey(), invoices: {
    path: '/invoice',
    async issue() {
      registering.resolve();
      await sleep(40);
      state.sequence++;
      return { ok: true, invoiceId: 'ab'.repeat(32) };
    },
  } });
  const pay = await order(await shop({ feePayerSecret: seller.secret() }));
  const issued = fetch(new URL('/invoice', invoiceUrl), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  await registering.promise;
  const [invoice, payment] = await Promise.all([issued, pay()]);
  assert.equal((await invoice.json()).ok, true);
  assert.equal(payment.status, 200);
  assert.deepEqual(state.sent, ['42']);
});
