import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { Socket } from 'node:net';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { main } from '../cli/stellar-agentpay.mjs';
import { createStellar } from '../cli/lib/stellar.mjs';
import { formatUnits } from '../cli/lib/quote.mjs';
import { computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';
import { vaultCode } from './vault-code-fixture.mjs';
import { computeX402SigningDigest } from '../x402/vault-signer.mjs';
import { createMppStellarChargeChallenge, deserializeMppCredential, serializeMppChallenge, serializeMppReceipt } from '../sdk/mpp-wire.mjs';
import * as sdk from '../x402/node_modules/@stellar/stellar-sdk/lib/esm/index.js';

const cjs = createRequire(new URL('../x402/package.json', import.meta.url))('@stellar/stellar-sdk');
const { x402 } = JSON.parse(fs.readFileSync(new URL('../testdata/vectors-v64.json', import.meta.url)));
const network = 'stellar:testnet', passphrase = sdk.Networks.TESTNET;
const sample = new sdk.FeeBumpTransaction(x402.envelopeXdr, passphrase).innerTransaction;
const op = sample.operations[0];
const [vault, merchant, atomic] = op.func.value.args.map(v => sdk.scValToNative(v));
const asset = sdk.Address.fromScAddress(op.func.value.contractAddress).toString();
const amount = String(atomic), price = formatUnits(amount);
const ledger = op.auth[0].credentials.addressV2.signatureExpirationLedger - 10;
const mandateId = 'ab'.repeat(32), invoiceId = 'cd'.repeat(32), txHash = 'ef'.repeat(32);
const encode = data => Buffer.from(JSON.stringify(data)).toString('base64');
const agent = sdk.Keypair.random();
const sku = 'daily-signal', file = 'flow order.json';

function offline(t, url, state) {
  const { fetch } = globalThis, { connect } = Socket.prototype;
  t.mock.method(Socket.prototype, 'connect', function (...args) {
    const opts = Array.isArray(args[0]) ? args[0][0] : args[0];
    assert.equal(`http://${opts.host}:${opts.port}`, new URL(url).origin);
    return connect.apply(this, args);
  });
  t.mock.method(globalThis, 'fetch', (target, init) => {
    if (target === 'https://soroban-testnet.stellar.org') {
      assert.equal(init.method, 'POST');
      const { method } = JSON.parse(init.body);
      if (method === 'getLedgerEntries') return vaultCode();
      assert.equal(method, 'getLatestLedger');
      return Response.json({ result: { sequence: ledger } });
    }
    assert.equal(target, url);
    return fetch(target, init);
  });
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (path, ...args) => path === file ? state.order : read(path, ...args));
  t.mock.method(fs, 'writeFileSync', (path, json, options) => {
    assert.equal(path, file);
    assert.equal(options.flag, 'wx');
    state.order = json;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  // Reuse a public Testnet simulation with its old signature removed.
  for (const lib of new Set([sdk, cjs])) {
    const rpc = lib.rpc.Server.prototype;
    const entry = lib.xdr.SorobanAuthorizationEntry.fromXdr(op.auth[0].toXdr());
    entry.credentials.addressV2.signature = lib.xdr.ScVal.scvVoid();
    t.mock.method(rpc, 'getNetwork', async () => ({ passphrase }));
    t.mock.method(rpc, 'getLatestLedger', async () => ({ sequence: ledger }));
    t.mock.method(rpc, 'prepareTransaction', async tx => {
      const env = tx.toEnvelope();
      env.value.tx.operations[0].body.value.auth = [entry];
      return new lib.Transaction(env.toXDR('base64'), passphrase);
    });
    t.mock.method(rpc, 'simulateTransaction', async tx => ({
      _parsed: true, latestLedger: ledger, events: [], minResourceFee: '20590',
      transactionData: new lib.SorobanDataBuilder(sample.toEnvelope().value.tx.ext.value),
      result: { auth: tx.operations[0].auth.length ? tx.operations[0].auth : [entry], retval: lib.xdr.ScVal.scvVoid() },
    }));
    t.mock.method(lib.Horizon.Server.prototype, 'ledgers', () => ({
      limit() { return this; }, order() { return this; }, async call() { return { records: [] }; },
    }));
  }
}

function fakeStellar(state) {
  return config => createStellar({ ...config, bin: 'fake-stellar', spawnImpl(bin, argv, opts) {
    assert.equal(bin, 'fake-stellar');
    assert.equal(opts.shell, false);
    assert.equal(/S[A-Z2-7]{55}/.test(argv.join(' ')), false);
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    queueMicrotask(() => {
      const finish = (result, error) => {
        child.stdout.end(result);
        child.stderr.end(error);
        child.emit('close', error ? 1 : 0);
      };
      if (argv.join(' ') === 'keys public-key shop') return finish(merchant);
      if (argv.join(' ') === 'keys public-key agent') return finish(agent.publicKey());
      if (argv.join(' ') === 'keys secret agent') {
        state.keys++;
        state.verifier = sdk.Keypair.fromPublicKey(agent.publicKey());
        return finish(agent.secret());
      }
      const get = key => argv[argv.indexOf('--' + key) + 1];
      const fn = argv[argv.indexOf('--') + 1];
      assert.deepEqual(argv.slice(0, 2), ['contract', 'invoke']);
      assert.equal(get('id'), vault);
      assert.equal(get('network'), 'testnet');
      assert.equal(argv.includes('--send=no'), fn.startsWith('get_'));
      assert.equal(get('source-account'), ({ register_invoice: 'shop', get_invoice: merchant, get_agent_signer: merchant })[fn] ?? 'buyer');
      if (fn === 'get_agent_signer') return finish(JSON.stringify(Buffer.from(agent.rawPublicKey()).toString('hex')));
      if (fn === 'get_state') return finish(JSON.stringify({ token: asset, invoice_only: true }));
      if (fn === 'get_invoice') {
        assert.equal(get('invoice_id'), invoiceId);
        return finish(JSON.stringify(state.invoice));
      }
      assert.equal(get('merchant'), merchant);
      if (fn === 'register_mandate') {
        assert.equal(get('max_amount'), amount);
        state.hash = get('purpose_hash');
        return finish(JSON.stringify(mandateId));
      }
      assert.equal(fn, 'register_invoice');
      assert.equal(get('mandate_id'), mandateId);
      assert.equal(get('amount'), amount);
      if (get('purpose_hash') !== state.hash) return finish('', 'Error(Contract, #16)');
      state.invoice = { merchant, amount, mandate_id: mandateId, purpose_hash: state.hash,
        expiry_ledger: Number(get('expiry_ledger')), cancelled: false, used: false };
      finish(JSON.stringify(invoiceId));
    });
    return child;
  } });
}

for (const protocol of ['mpp', 'x402']) test(`${protocol} CLI approval, check, invoice and payment`, async t => {
  const state = { keys: 0, signed: 0, quotes: 0 };
  const mpp = protocol === 'mpp';
  const server = createServer((req, res) => {
    assert.equal(req.method, 'GET');
    assert.equal(req.url, '/signal?tier=daily');
    const header = req.headers[mpp ? 'authorization' : 'payment-signature'];
    if (!header) {
      state.quotes++;
      const offer = { scheme: 'exact', network, amount, asset, payTo: merchant, maxTimeoutSeconds: 60, extra: { areFeesSponsored: true } };
      const challenge = createMppStellarChargeChallenge({ amountStroops: amount, currency: asset, recipient: merchant });
      const headers = mpp ? { 'WWW-Authenticate': serializeMppChallenge(challenge) }
        : { 'Payment-Required': encode({ x402Version: 2, resource: { url }, accepts: [offer] }) };
      return res.writeHead(402, headers).end();
    }
    state.signed++;
    const { payload } = mpp ? deserializeMppCredential(header) : JSON.parse(Buffer.from(header, 'base64'));
    const [transfer] = new sdk.Transaction(payload.transaction, passphrase).operations;
    assert.deepEqual(transfer.func.value.args.map(v => sdk.scValToNative(v)), [vault, merchant, atomic]);
    assert.equal(sdk.Address.fromScAddress(transfer.func.value.contractAddress).toString(), asset);
    const [entry] = transfer.auth;
    const { signature, signatureExpirationLedger } = entry.credentials.addressV2;
    const proof = sdk.scValToNative(signature);
    assert.equal(Buffer.from(proof.invoice_id).toString('hex'), invoiceId);
    const preimage = sdk.buildAuthorizationEntryPreimage(entry, signatureExpirationLedger, passphrase);
    const digest = computeX402SigningDigest(sdk.hash(preimage.toXdr()), invoiceId);
    assert.ok(state.verifier.verify(digest, proof.signature));
    state.invoice.used = true;
    const receipt = { method: 'stellar', status: 'success', reference: txHash, timestamp: new Date().toISOString() };
    const headers = mpp ? { 'Payment-Receipt': serializeMppReceipt(receipt) }
      : { 'Payment-Response': encode({ success: true, transaction: txHash, network, payer: vault }) };
    res.writeHead(200, headers).end(JSON.stringify({ sku }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const url = `http://127.0.0.1:${server.address().port}/signal?tier=daily`;
  offline(t, url, state);
  const cli = async (expected, ...args) => {
    let out = '', notes = '';
    const exit = await main([...args, '--json'], { createStellar: fakeStellar(state),
      stdout: { write(s) { out += s; } }, stderr: { write(s) { notes += s; } } });
    assert.equal(/S[A-Z2-7]{55}/.test(out + notes + state.order), false);
    assert.match(out, /^\{[^\r\n]*\}\n$/);
    const data = JSON.parse(out);
    assert.equal(exit, expected, data.message);
    assert.equal(data.ok, expected === 0);
    if (expected) assert.equal(data.exitCode, expected);
    return data;
  };
  const approved = await cli(0, 'approve', url, '--source', 'buyer', '--vault', vault, '--sku', sku, '--out', file);
  const order = JSON.parse(state.order);
  assert.equal(order.protocol, protocol);
  assert.equal(order.mandateId, mandateId);
  assert.equal(computePurchaseCommitment(order.descriptor), state.hash);
  assert.equal(approved.purposeHash, state.hash);
  assert.equal((await cli(0, 'check', url, '--order', file)).matches, true);
  assert.equal((await cli(3, 'check', url + '&extra=1', '--order', file)).code, 'MandateMismatch');
  const invoice = ['invoice', '--source', 'shop', '--order', file, '--amount', price];
  assert.equal((await cli(3, ...invoice, '--sku', 'weekly-signal')).code, 'MandateMismatch');
  const issued = await cli(0, ...invoice, '--sku', sku, '--url', url);
  assert.equal(issued.purposeHash, state.hash);
  const pay = ['--order', file, '--invoice', issued.invoiceId, '--source', 'agent'];
  assert.equal((await cli(3, 'pay', url + '&extra=1', ...pay)).code, 'MandateMismatch');
  assert.deepEqual([state.quotes, state.keys, state.signed], [2, 0, 0]);
  const paid = await cli(0, 'pay', url, ...pay);
  assert.deepEqual(paid.body, { sku });
  assert.equal(paid.txHash, txHash);
  assert.equal(paid.explorer, 'https://stellar.expert/explorer/testnet/tx/' + txHash);
  assert.equal((await cli(3, 'pay', url, ...pay)).code, 'InvoiceAlreadyUsed');
  assert.deepEqual([state.quotes, state.keys, state.signed], [4, 1, 1]);
});
