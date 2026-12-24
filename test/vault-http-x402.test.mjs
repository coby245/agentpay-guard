import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import * as sdk from '../x402/node_modules/@stellar/stellar-sdk/lib/esm/index.js';
import { computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';
import { payOnceFromVault } from '../x402/agent.mjs';
import { runVaultDemo } from '../x402/demo.mjs';
import { computeX402SigningDigest, decodeX402AuthProofScVal } from '../x402/vault-signer.mjs';
import {
  createVaultX402Client, normalizeSponsoredPayloadFee, payHttp402FromVault, startLocalX402Facilitator,
} from '../x402/vault-x402.mjs';

const requireX402 = createRequire(new URL('../x402/package.json', import.meta.url));
const { encodePaymentRequiredHeader, decodePaymentSignatureHeader, encodePaymentResponseHeader } =
  requireX402('@x402/core/http');
const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const evidence = read('../docs/evidence-v64-flagship.json');
const proof = evidence.httpX402UsdcVault;
const vectors = read('../testdata/vectors-v64.json');
const networkPassphrase = evidence.network;
const recorded = new sdk.FeeBumpTransaction(vectors.x402.envelopeXdr, networkPassphrase).innerTransaction;
const agent = sdk.Keypair.random();
const options = {
  url: 'http://merchant.invalid/premium',
  vaultContractId: proof.contractId,
  agentSecret: agent.secret(),
  invoiceId: proof.invoiceId,
  allowUnapprovedOrder: true, // These cases cover quotes and transport, not the buyer's approval.
};
const requirement = {
  scheme: 'exact', network: 'stellar:testnet', amount: '100000', asset: proof.tokenSac,
  payTo: evidence.vault.merchant, maxTimeoutSeconds: 60, extra: { areFeesSponsored: true },
};
const quote = (accepts) => ({
  x402Version: 2, resource: { url: options.url, description: 'Signal', mimeType: 'text/plain' },
  accepts,
});
const quoteHeaders = (accepts) => ({ 'PAYMENT-REQUIRED': encodePaymentRequiredHeader(quote(accepts)) });
const quoted = (accepts) => new Response('Payment required', { status: 402, headers: quoteHeaders(accepts) });
const hex = (value) => Buffer.from(value).toString('hex');

test('client payer is the vault and the fresh agent key only signs authorization', () => {
  const { signer } = createVaultX402Client(options);
  assert.equal(signer.address, proof.contractId);
  assert.equal(signer.agentPublicKey, agent.publicKey());
  assert.equal(signer.invoiceId, proof.invoiceId);
  assert.equal(signer.signTransaction, undefined);
  assert.throws(() => createVaultX402Client({ ...options, networkPassphrase: 'wrong' }), /passphrase/);
});

test('over-cap quote on the supported network fails before simulation and retry', async (t) => {
  const rpc = t.mock.method(sdk.rpc.Server.prototype, 'getLatestLedger', () => assert.fail('RPC called'));
  let requests = 0;
  await assert.rejects(payOnceFromVault({
    ...options, maxAmountAtomic: '99999',
    fetchImpl: async (_url, init) => {
      requests++;
      assert.equal(init.headers, undefined);
      return quoted([{ ...requirement, network: 'eip155:1', amount: '1' }, requirement]);
    },
  }), /exceeds maxAmountAtomic/);
  assert.equal(requests, 1);
  assert.equal(rpc.mock.callCount(), 0);
});

test('rejects malformed atomic amount without going to RPC', async () => {
  await assert.rejects(payHttp402FromVault({
    ...options, fetchImpl: async () => quoted([{ ...requirement, amount: '1e5' }]),
  }), /Invalid amount|non-negative integer/);
});

test('refuses to sign when a non-402 response carries a payment quote', async () => {
  await assert.rejects(payHttp402FromVault({
    ...options, fetchImpl: async () => new Response('failure', { status: 500, headers: quoteHeaders([requirement]) }),
  }), /Expected HTTP 402, received HTTP 500/);
});

test('rejects unsafe URL and invalid cap before fetching', async () => {
  for (const url of ['file:///tmp/quote', 'https://user:secret@merchant.invalid']) {
    await assert.rejects(payHttp402FromVault({ ...options, url }), /HTTP\(S\)/);
  }
  await assert.rejects(payHttp402FromVault({
    ...options, maxAmountAtomic: Number.MAX_SAFE_INTEGER + 1, fetchImpl: () => assert.fail('fetch called'),
  }), /maxAmountAtomic/);
});

test('fee normalization preserves CAP-71 auth, resource data, and source without mutating the payload', () => {
  const original = recorded.toXDR();
  const payload = { x402Version: 2, accepted: requirement, payload: { transaction: original } };
  const normalized = normalizeSponsoredPayloadFee(payload, networkPassphrase);
  const tx = new sdk.Transaction(normalized.payload.transaction, networkPassphrase);
  const sorobanData = recorded.toEnvelope().value.tx.ext.value;
  assert.equal(BigInt(tx.fee) - sorobanData.resourceFee, 1n);
  assert.equal(hex(tx.toEnvelope().value.tx.ext.value.toXdr()), hex(sorobanData.toXdr()));
  assert.equal(hex(tx.operations[0].auth[0].toXdr()), hex(recorded.operations[0].auth[0].toXdr()));
  assert.equal(tx.source, recorded.source);
  assert.equal(tx.sequence, recorded.sequence);
  assert.equal(payload.payload.transaction, original);
  assert.equal(normalized.accepted, payload.accepted);
});

test('fee normalization leaves a classic transaction without Soroban data alone', () => {
  const transaction = new sdk.TransactionBuilder(new sdk.Account(agent.publicKey(), '0'), {
    fee: '100', networkPassphrase,
  }).addOperation(sdk.Operation.payment({
    destination: requirement.payTo, asset: sdk.Asset.native(), amount: '1',
  })).setTimeout(30).build().toXDR();
  const payload = { payload: { transaction } };
  assert.equal(normalizeSponsoredPayloadFee(payload, networkPassphrase), payload);
});

test('local facilitator advertises the official exact Stellar scheme and sponsorship', async (t) => {
  const key = sdk.Keypair.random();
  const local = await startLocalX402Facilitator({ facilitatorSecret: key.secret() });
  t.after(local.close);
  const response = await fetch(local.url + '/supported');
  assert.equal(response.status, 200);
  const supported = await response.json();
  assert.equal(local.address, key.publicKey());
  assert.deepEqual(supported.kinds, [{
    x402Version: 2, scheme: 'exact', network: requirement.network, extra: { areFeesSponsored: true },
  }]);
  assert.deepEqual(supported.signers['stellar:*'], [local.address]);
});

for (const action of ['verify', 'settle']) {
  test('local facilitator rejects malformed ' + action + ' requests as JSON', async (t) => {
    const local = await startLocalX402Facilitator({ facilitatorSecret: sdk.Keypair.random().secret() });
    t.after(local.close);
    for (const body of ['{', '{}', JSON.stringify({ paymentPayload: { x402Version: 2 } })]) {
      const response = await fetch(local.url + '/' + action, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body,
      });
      assert.equal(response.status, 400);
      assert.match((await response.json()).error, /Invalid/);
    }
  });
}

test('local facilitator applies the configured ceiling to the simulated settlement fee', async (t) => {
  const sim = t.mock.method(sdk.rpc.Server.prototype, 'simulateTransaction', async () => ({
    _parsed: true, minResourceFee: '20490', events: [],
    transactionData: new sdk.SorobanDataBuilder(recorded.toEnvelope().value.tx.ext.value),
    result: { auth: recorded.operations[0].auth, retval: sdk.xdr.ScVal.scvVoid() },
  }));
  const local = await startLocalX402Facilitator({
    facilitatorSecret: sdk.Keypair.random().secret(), maxTransactionFeeStroops: 20589,
  });
  t.after(local.close);
  const payload = normalizeSponsoredPayloadFee({
    x402Version: 2, accepted: requirement, resource: quote([requirement]).resource,
    payload: { transaction: recorded.toXDR() },
  }, networkPassphrase);
  const response = await fetch(local.url + '/verify', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ paymentPayload: payload, paymentRequirements: requirement }),
  });
  assert.equal(response.status, 200);
  const verdict = await response.json();
  assert.equal(verdict.isValid, false);
  assert.equal(verdict.invalidReason, 'invalid_exact_stellar_payload_fee_exceeds_maximum');
  assert.equal(verdict.payer, proof.contractId);
  assert.equal(sim.mock.callCount(), 1);
});

test('recorded HTTP settlement is a sponsored USDC transfer from the vault', () => {
  assert.deepEqual([proof.unpaidHttpStatus, proof.paidHttpStatus, proof.replayHttpStatus], [402, 200, 402]);
  assert.equal(proof.zeroBalanceConfirmedBeforeAndAfter, true);
  assert.equal(proof.settleTxHash, evidence.txs.httpX402UsdcSmartAccountSettle);
  assert.equal(proof.settlePayer, proof.contractId);
  assert.notEqual(recorded.source, proof.zeroBalanceAgentPublicKey);
  const invocation = recorded.operations[0].func.value;
  assert.equal(invocation.functionName.toString(), 'transfer');
  assert.equal(sdk.Address.fromScAddress(invocation.contractAddress).toString(), proof.tokenSac);
  assert.deepEqual(invocation.args.map(sdk.scValToNative), [proof.contractId, requirement.payTo, 100000n]);
});

test('local HTTP 402-to-200 round trip uses a signed CAP-71 transfer and reports settlement', async (t) => {
  const entry = sdk.xdr.SorobanAuthorizationEntry.fromXdr(recorded.operations[0].auth[0].toXdr());
  const creds = entry.credentials.addressV2;
  creds.signature = sdk.xdr.ScVal.scvVoid();
  const ledger = creds.signatureExpirationLedger - 10;
  t.mock.method(sdk.rpc.Server.prototype, 'getLatestLedger', async () => ({ sequence: ledger }));
  t.mock.method(sdk.Horizon.Server.prototype, 'ledgers', () => ({
    limit() { return this; }, order() { return this; }, async call() { return { records: [] }; },
  }));
  const account = t.mock.method(sdk.rpc.Server.prototype, 'getAccount', () => assert.fail('Account lookup'));
  const sim = t.mock.method(sdk.rpc.Server.prototype, 'simulateTransaction', async (tx) => ({
    _parsed: true, latestLedger: ledger, events: [],
    transactionData: new sdk.SorobanDataBuilder(recorded.toEnvelope().value.tx.ext.value),
    minResourceFee: '20590',
    result: { auth: tx.operations[0].auth.length ? tx.operations[0].auth : [entry], retval: sdk.xdr.ScVal.scvVoid() },
  }));
  const settle = { success: true, payer: proof.contractId, transaction: proof.settleTxHash, network: requirement.network };
  const received = [];
  const server = createServer((req, res) => {
    received.push(req.headers['payment-signature']);
    if (!req.headers['payment-signature']) {
      res.writeHead(402, quoteHeaders([requirement])).end('Payment required');
    } else {
      res.writeHead(200, { 'PAYMENT-RESPONSE': encodePaymentResponseHeader(settle) }).end('Premium signal');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const result = await runVaultDemo({
    ...options, url: 'http://127.0.0.1:' + server.address().port, maxAmountAtomic: 100000n,
  });
  assert.deepEqual([result.unpaidStatus, result.status, result.body], [402, 200, 'Premium signal']);
  assert.equal(result.payer, proof.contractId);
  assert.deepEqual(result.settle, settle);
  assert.deepEqual(result.paymentRequired.accepts, [requirement]);
  assert.equal(received.length, 2);
  assert.equal(received[0], undefined);
  assert.equal(received[1], result.headers['PAYMENT-SIGNATURE']);
  assert.equal(account.mock.callCount(), 0);
  assert.equal(sim.mock.callCount(), 2);

  const payload = decodePaymentSignatureHeader(received[1]);
  assert.deepEqual(payload.accepted, requirement);
  const tx = new sdk.Transaction(payload.payload.transaction, networkPassphrase);
  const auth = tx.operations[0].auth[0];
  assert.equal(auth.credentials.type, 'sorobanCredentialsAddressV2');
  const signed = auth.credentials.addressV2;
  const preimage = sdk.xdr.HashIdPreimage.envelopeTypeSorobanAuthorizationWithAddress(
    new sdk.xdr.HashIdPreimageSorobanAuthorizationWithAddress({
      networkId: sdk.hash(Buffer.from(networkPassphrase)), nonce: signed.nonce,
      signatureExpirationLedger: signed.signatureExpirationLedger,
      invocation: auth.rootInvocation, address: signed.address,
    }),
  ).toXdr();
  const { invoiceIdHex, signatureHex } = decodeX402AuthProofScVal(signed.signature);
  assert.equal(invoiceIdHex, options.invoiceId);
  assert.equal(agent.verify(computeX402SigningDigest(sdk.hash(preimage), invoiceIdHex),
    Buffer.from(signatureHex, 'hex')), true);
  assert.equal(BigInt(tx.fee) - tx.toEnvelope().value.tx.ext.value.resourceFee, 1n);
});

test('truncated paid response body preserves decoded PAYMENT-RESPONSE receipt on the thrown error', async (t) => {
  const entry = sdk.xdr.SorobanAuthorizationEntry.fromXdr(recorded.operations[0].auth[0].toXdr());
  const creds = entry.credentials.addressV2;
  creds.signature = sdk.xdr.ScVal.scvVoid();
  const ledger = creds.signatureExpirationLedger - 10;
  t.mock.method(sdk.rpc.Server.prototype, 'getLatestLedger', async () => ({ sequence: ledger }));
  t.mock.method(sdk.Horizon.Server.prototype, 'ledgers', () => ({
    limit() { return this; }, order() { return this; }, async call() { return { records: [] }; },
  }));
  t.mock.method(sdk.rpc.Server.prototype, 'simulateTransaction', async (tx) => ({
    _parsed: true, latestLedger: ledger, events: [],
    transactionData: new sdk.SorobanDataBuilder(recorded.toEnvelope().value.tx.ext.value),
    minResourceFee: '20590',
    result: { auth: tx.operations[0].auth.length ? tx.operations[0].auth : [entry], retval: sdk.xdr.ScVal.scvVoid() },
  }));
  const settle = { success: true, payer: proof.contractId, transaction: proof.settleTxHash, network: requirement.network };
  const server = createServer((req, res) => {
    if (!req.headers['payment-signature']) {
      res.writeHead(402, quoteHeaders([requirement])).end('Payment required');
    } else {
      res.writeHead(200, { 'Content-Length': '100', 'PAYMENT-RESPONSE': encodePaymentResponseHeader(settle) });
      res.end('partial');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const err = await runVaultDemo({
    ...options, url: 'http://127.0.0.1:' + server.address().port, maxAmountAtomic: 100000n,
  }).then(() => assert.fail('Expected truncated body error'), (e) => e);
  assert.deepEqual(err.settle, settle);
  assert.deepEqual(err.receipt, settle);
  assert.equal(err.status, 200);
  assert.equal(err.payer, proof.contractId);
});

test('an approved order can use its own token and price, beyond the x402 client default of USDC up to $1', async (t) => {
  const reached = new Error('signing reached');
  for (const method of ['getLatestLedger', 'getAccount', 'simulateTransaction']) {
    t.mock.method(sdk.rpc.Server.prototype, method, async () => { throw reached; });
  }
  const xlm = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
  for (const [asset, amount] of [[xlm, '15000000'], [proof.tokenSac, '50000000']]) {
    const commitment = {
      version: 2, merchant: requirement.payTo, network: requirement.network, asset, method: 'GET',
      origin: 'http://merchant.invalid', path: '/premium', query: '', sku: 'signal', bodyHash: '',
      amountBoundStroops: amount, expiryLedger: '7000000',
    };
    const pay = (extra, price = amount) => payHttp402FromVault({
      ...options, fetchImpl: async () => quoted([{ ...requirement, asset, amount: price }]), ...extra,
    });
    const approved = { allowUnapprovedOrder: false, commitment, approvedCommitmentHash: computePurchaseCommitment(commitment) };
    await assert.rejects(pay(approved), (error) => !/spendControls|Quote/.test(error.message) && /signing reached/.test(error.stack + error.cause?.message));
    await assert.rejects(pay(approved, String(BigInt(amount) + 1n)), /spendControls|exceeds/);
    await assert.rejects(pay({}), /spendControls/); // Without an approved order the client default still applies.
  }
});
