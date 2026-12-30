// Preload for the two Markdown examples. Use the real MPP signer with the transfer fixture from cli-pay.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module';
import { Socket } from 'node:net';
import { createCallTool } from '../mcp/server.mjs';
import { computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';
import { createMppStellarChargeChallenge, deserializeMppCredential, serializeMppChallenge, serializeMppReceipt } from '../sdk/mpp-wire.mjs';
import { RPC_URL } from '../src/contract.mjs';

const sdk = createRequire(new URL('../x402/package.json', import.meta.url))('@stellar/stellar-sdk');
const { x402 } = JSON.parse(fs.readFileSync('../testdata/vectors-v64.json'));
const passphrase = sdk.Networks.TESTNET;
const op = new sdk.FeeBumpTransaction(x402.envelopeXdr, passphrase).innerTransaction.operations[0];
const [vault, merchant, amount] = op.func.value.args.map(sdk.scValToNative);
const asset = sdk.Address.fromScAddress(op.func.value.contractAddress).toString();
const network = 'stellar:testnet', mandateId = 'cd'.repeat(32), invoiceId = 'ab'.repeat(32);
const descriptor = { version: 2, merchant, asset, network, method: 'GET', origin: 'https://shop.invalid',
  path: '/api/forecast', query: 'city=Hue', sku: 'forecast-v1', bodyHash: '', amountBoundStroops: String(amount), expiryLedger: '3000' };
const purposeHash = computePurchaseCommitment(descriptor);
const order = { schema: 'agentpay-guard/order/1', network, protocol: 'mpp', vault, mandateId,
  descriptor, purposeHash, maxTotalStroops: String(amount) };
const read = fs.readFileSync;
fs.readFileSync = (file, ...args) => file === 'order.json' ? JSON.stringify(order) : read(file, ...args);
syncBuiltinESMExports();
Socket.prototype.connect = () => assert.fail('Unexpected network connection');

const used = process.argv[4] === 'used';
let keyRead = false, checked = false, mcp = false, challenge, gets = 0, signed = 0;
globalThis.stellar = {
  async invoke(call) {
    assert.deepEqual(call, { contractId: vault, source: merchant, fn: 'get_invoice', args: { invoice_id: invoiceId }, readOnly: true });
    checked = true;
    return { merchant, amount: String(amount), mandate_id: mandateId, purpose_hash: purposeHash,
      used, cancelled: false, expiry_ledger: 1500 };
  },
  async secret(name) {
    keyRead = true;
    assert.ok(checked);
    assert.equal(name, 'agent');
    return sdk.Keypair.random().secret();
  },
};
globalThis.offlineTools = options => createCallTool({
  ...options,
  loadDeploymentImpl: () => ({ agent: merchant, network }),
  readMandateImpl: async (contract, source, id) => {
    assert.equal(contract, vault);
    assert.equal(id, mandateId);
    return { merchant, purposeHashHex: purposeHash, latestLedger: 1000, expiryLedger: 3000, remaining: 100 };
  },
  readContractStateImpl: async () => ({ paused: false, remainingTodayXLM: 100, perTxCapXLM: 100 }),
});
registerHooks({
  resolve(name, context, next) {
    if (name === '../mcp/server.mjs') {
      mcp = true;
      return { shortCircuit: true, url: 'data:text/javascript,export const createCallTool = globalThis.offlineTools' };
    }
    if (name === './buy.mjs') return { shortCircuit: true, url: new URL('../examples/buy.mjs', import.meta.url).href };
    return next(name, context);
  },
  load(url, context, next) {
    let source;
    if (url.endsWith('/examples/buy.mjs')) {
      source = read('../skills/agentpay-guard/SKILL.md', 'utf8').match(/```js\r?\n([\s\S]+?)\r?\n```/)[1];
    } else if (url.endsWith('/cli/lib/stellar.mjs')) source = 'export const createStellar = () => globalThis.stellar';
    else return next(url, context);
    return { shortCircuit: true, format: 'module', source };
  },
});
const rpc = sdk.rpc.Server.prototype;
rpc.getNetwork = async () => ({ passphrase });
rpc.getLatestLedger = async () => ({ sequence: 1000 });
rpc.prepareTransaction = async tx => {
  const env = tx.toEnvelope();
  const entry = sdk.xdr.SorobanAuthorizationEntry.fromXdr(op.auth[0].toXdr());
  entry.credentials.addressV2.signature = sdk.xdr.ScVal.scvVoid();
  env.value.tx.operations[0].body.value.auth = [entry];
  return new sdk.Transaction(env.toXDR('base64'), passphrase);
};
globalThis.fetch = async (url, init) => {
  if (url === RPC_URL) return Response.json({ result: { sequence: 1000 } });
  assert.equal(url, 'https://shop.invalid/api/forecast?city=Hue');
  const header = new Headers(init.headers).get('authorization');
  if (!header) {
    gets++;
    challenge = createMppStellarChargeChallenge({ amountStroops: amount, currency: asset, recipient: merchant });
    return new Response(null, { status: 402, headers: { 'WWW-Authenticate': serializeMppChallenge(challenge) } });
  }
  assert.ok(checked);
  assert.equal(++signed, 1);
  const credential = deserializeMppCredential(header);
  assert.equal(credential.challenge.id, challenge.id);
  const tx = new sdk.Transaction(credential.payload.transaction, passphrase);
  const proof = sdk.scValToNative(tx.operations[0].auth[0].credentials.addressV2.signature);
  assert.equal(Buffer.from(proof.invoice_id).toString('hex'), invoiceId);
  if (process.argv[4] === 'no-receipt') return Response.json({ sku: descriptor.sku });
  const receipt = { method: 'stellar', status: 'success', reference: 'ef'.repeat(32), timestamp: new Date().toISOString() };
  return Response.json({ sku: descriptor.sku }, { headers: { 'Payment-Receipt': serializeMppReceipt(receipt) } });
};
process.on('exit', () => {
  assert.equal(gets, mcp ? 2 : 1);
  assert.equal(checked, true);
  assert.equal(keyRead, !used);
  assert.equal(signed, used ? 0 : 1);
});
