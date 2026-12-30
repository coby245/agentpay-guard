import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { Socket } from 'node:net';
import test, { after, mock } from 'node:test';
import * as sdk from '../x402/node_modules/@stellar/stellar-sdk/lib/esm/index.js';
import { createMppStellarChargeChallenge, serializeMppChallenge, serializeMppReceipt } from '../sdk/mpp-wire.mjs';
import { computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';
import { run } from '../cli/commands/pay.mjs';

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
let currentSequence = ledger;
for (const lib of new Set([sdk, requireX402('@stellar/stellar-sdk')])) {
  const rpc = lib.rpc.Server.prototype;
  mock.method(rpc, 'getNetwork', async () => ({ passphrase }));
  mock.method(rpc, 'getLatestLedger', async () => ({ sequence: currentSequence }));
  mock.method(rpc, 'prepareTransaction', async tx => {
    const env = tx.toEnvelope();
    env.value.tx.operations[0].body.value.auth = [lib.xdr.SorobanAuthorizationEntry.fromXdr(entry().toXdr())];
    return new lib.Transaction(env.toXDR('base64'), passphrase);
  });
  mock.method(rpc, 'simulateTransaction', async tx => ({
    _parsed: true, latestLedger: currentSequence, events: [], minResourceFee: '20590',
    transactionData: new lib.SorobanDataBuilder(recorded.toEnvelope().value.tx.ext.value),
    result: { auth: tx.operations[0].auth.length ? tx.operations[0].auth : [entry()], retval: lib.xdr.ScVal.scvVoid() },
  }));
  mock.method(lib.Horizon.Server.prototype, 'ledgers', () => ({
    limit() { return this; }, order() { return this; }, async call() { return { records: [] }; },
  }));
}

function purchase(protocol, reply, expireWhileWaiting = false) {
  currentSequence = ledger;
  const invoiceExpiry = ledger + 2;
  const events = [];
  const values = { order: protocol + '.json', source: 'fixture', invoice: invoiceId };
  const io = {
    now: Date.now, note() {},
    stellar: {
      async publicKey() { return agent.publicKey(); },
      async invoke({ fn }) {
        if (fn === 'get_agent_signer') return Buffer.from(agent.rawPublicKey()).toString('hex');
        assert.equal(fn, 'get_invoice');
        return { merchant, amount, mandate_id: mandateId, purpose_hash: purposeHash,
          used: false, cancelled: false, expiry_ledger: invoiceExpiry };
      },
      async secret() {
        events.push('key');
        if (expireWhileWaiting) currentSequence = invoiceExpiry + 1;
        return agent.secret();
      },
    },
    async fetchImpl(target, init) {
      if (target === 'https://soroban-testnet.stellar.org') {
        return Response.json({ result: { sequence: currentSequence } });
      }
      assert.equal(target, url);
      if (init.headers) {
        events.push('signed');
        return reply(protocol === 'mpp' ? mHeader : xHeader);
      }
      const headers = protocol === 'mpp'
        ? { 'www-authenticate': serializeMppChallenge(createMppStellarChargeChallenge({
          amountStroops: amount, currency: asset, recipient: merchant, feePayer: true,
        })) }
        : { 'payment-required': encode({ x402Version: 2, resource: { url }, accepts: [offer] }) };
      return new Response(null, { status: 402, headers });
    },
  };
  return { events, result: run({ values, positionals: [url], io }) };
}

for (const protocol of ['x402', 'mpp']) {
  const delivered = headers => Response.json({ item: 'signal' }, { headers });
  test(protocol + ' delivers the purchased item once while the invoice is live', async () => {
    const { events, result } = purchase(protocol, delivered);
    assert.deepEqual((await result).data.body, { item: 'signal' });
    assert.deepEqual(events, ['key', 'signed']);
  });

  test(protocol + ' refuses an invoice that expired during key retrieval before sending payment', async () => {
    const { events, result } = purchase(protocol, delivered, true);
    const error = await result.then(() => null, e => e);
    assert.deepEqual(events, ['key']);
    assert.equal(error?.code, 'InvoiceExpired');
  });

  for (const status of [200, 202, 204]) {
    test(protocol + ' HTTP ' + status + ' receipt without purchased data keeps the transaction but fails delivery', async () => {
      const { events, result } = purchase(protocol, headers => new Response(null, { status, headers }));
      await assert.rejects(result, {
        code: 'DeliveryVerificationFailed', details: { status, txHash, invoiceId }, hint: /Do not pay again/,
      });
      assert.deepEqual(events, ['key', 'signed']);
    });
  }

  test(protocol + ' interrupted body after first bytes preserves the receipt and never retries', async () => {
    const { events, result } = purchase(protocol, headers => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('{"item":')); },
      pull(controller) { controller.error(new Error('fixture stream disconnected')); },
    }), { headers }));
    await assert.rejects(result, {
      exitCode: 4, details: { status: 200, txHash, invoiceId }, hint: /Do not pay again/,
    });
    assert.deepEqual(events, ['key', 'signed']);
  });
}
