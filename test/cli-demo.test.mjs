import assert from 'node:assert/strict';
import test from 'node:test';
import { Keypair, StrKey, scValToNative } from '@stellar/stellar-sdk';
import { run } from '../cli/commands/demo.mjs';
import { CliError } from '../cli/lib/errors.mjs';
import { computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';
import { NATIVE_SAC, RPC_URL } from '../src/contract.mjs';

const vault = StrKey.encodeContract(Buffer.alloc(32, 1));
const mandateId = 'a'.repeat(64), invoiceId = 'b'.repeat(64), txHash = 'c'.repeat(64);
const url = 'http://127.0.0.1:4000/mpp/signal';

function fixture() {
  const log = { funded: [], calls: [], payments: [], invoices: [], notes: [], closed: 0 };
  const io = {
    note: line => log.notes.push(line),
    async fetchImpl(target, init) {
      const req = new URL(target);
      assert.equal(req.origin, 'https://friendbot.stellar.org');
      assert.equal(init.redirect, 'error');
      log.funded.push(req.searchParams.get('addr'));
      return new Response(null);
    },
  };
  const paid = {
    status: 200, challengeId: 'one', txHash,
    receipt: { status: 'success', method: 'stellar', reference: txHash },
    body: { sku: 'daily-signal', mppSettlement: { payerVault: vault, txHash } },
  };
  const replay = {
    status: 402, challengeId: 'two',
    body: { reasonCode: 'verification_failed', detail: 'Soroban enforce simulation rejected transfer: Error(Auth, InvalidAction)' },
  };
  const mpp = {
    async startLocalMppChargeServer({ feePayerSecret, recipient, network, amountStroops, currency, rpcUrl, resourcePayload }) {
      log.shop = { recipient, network, amountStroops, currency, rpcUrl, sku: resourcePayload.sku };
      log.sponsor = Keypair.fromSecret(feePayerSecret).publicKey();
      return { url, close: async () => { log.closed++; } };
    },
    async payMppFromVault({ agentSecret, fetchImpl, ...order }) {
      log.payments.push({ ...order, agent: Keypair.fromSecret(agentSecret).publicKey() });
      return log.payments.length === 1 ? paid : replay;
    },
  };
  const api = {
    loadMpp: async () => mpp,
    async deploy(owner, agent) {
      log.owner = owner.publicKey();
      log.agent = agent.publicKey();
      return { contractId: vault, ledger: 100 };
    },
    async invokeContract({ contractId, signer, method, args }) {
      assert.equal(contractId, vault);
      assert.equal(signer.publicKey(), log.owner);
      log.calls.push([method, ...args.map(arg => scValToNative(arg))]);
      return { txHash: 'd'.repeat(64) };
    },
    async registerMandate({ ownerKeypair, ...approval }) {
      assert.equal(ownerKeypair.publicKey(), log.owner);
      log.approval = approval;
      return { mandateId };
    },
    async readMandate() {
      const maxAmount = Number(log.approval.maxAmount);
      const spent = log.payments.length ? maxAmount : 0;
      return { ...log.approval, maxAmount, spent, remaining: maxAmount - spent, revoked: false };
    },
    async registerInvoice({ merchantKeypair, ...invoice }) {
      log.invoices.push({ ...invoice, merchant: merchantKeypair.publicKey() });
      return invoice.purposeHashHex === log.approval.purposeHashHex
        ? { ok: true, invoiceId }
        : { ok: false, blockedBy: 'soroban-contract', error: 'MandateMismatch' };
    },
    async getTransaction(hash) {
      assert.equal(hash, txHash);
      return { status: 'SUCCESS', ledger: 111 };
    },
    async replayError(...args) {
      log.replayArgs = args;
      return 'InvoiceAlreadyUsed';
    },
  };
  return { api, mpp, io, log, paid, replay, demo: () => run({ values: {}, positionals: [], io }, api) };
}

test('one approval, same-price substitution, confirmed MPP payment and fresh challenge on the same invoice', async () => {
  const { demo, log } = fixture();
  const { data, text } = await demo();
  const merchant = log.shop.recipient;
  assert.deepEqual(log.funded, [log.owner, merchant]);
  assert.equal(new Set([...log.funded, log.agent]).size, 3);
  assert.equal(log.sponsor, merchant);
  assert.deepEqual(log.shop, { recipient: merchant, network: 'stellar:testnet', currency: NATIVE_SAC,
    amountStroops: '15000000', rpcUrl: RPC_URL, sku: 'daily-signal' });
  assert.deepEqual(log.calls.map(c => c[0]), ['add_merchant_with_cap', 'set_agent_signer', 'deposit']);
  assert.deepEqual(Buffer.from(log.calls[1][1]), Buffer.from(StrKey.decodeEd25519PublicKey(log.agent)));
  assert.equal(log.payments.length, 2);
  const [payment, second] = log.payments;
  assert.deepEqual(second, payment);
  assert.equal(payment.invoiceId, invoiceId);
  assert.equal(payment.agent, log.agent);
  assert.equal(payment.url, url);
  assert.equal(payment.vaultContractId, vault);
  assert.equal(payment.maxAmountAtomic, '15000000');
  assert.equal(payment.commitment.version, 2);
  assert.equal(payment.commitment.origin + payment.commitment.path, url);
  assert.equal(payment.approvedCommitmentHash, computePurchaseCommitment(payment.commitment));
  assert.equal(log.approval.purposeHashHex, payment.approvedCommitmentHash);
  assert.equal(log.approval.maxAmount, '1.5');
  assert.deepEqual(log.invoices.map(i => [i.merchant, i.amount, i.mandateId, i.purposeHashHex]), [
    [merchant, '1.5', mandateId, computePurchaseCommitment({ ...payment.commitment, sku: 'weekly-signal' })],
    [merchant, '1.5', mandateId, payment.approvedCommitmentHash],
  ]);
  assert.deepEqual(log.replayArgs, [vault, log.agent, merchant, invoiceId]);
  assert.equal(log.closed, 1);
  assert.equal(data.explorer, 'https://stellar.expert/explorer/testnet/tx/' + txHash);
  assert.equal(data.ledger, 111);
  assert.equal(text.length, 4);
  assert.match(text[1], /MandateMismatch/);
  assert.ok(text[2].includes(data.explorer));
  assert.match(text[3], /InvoiceAlreadyUsed/);
  assert.equal(/S[A-Z2-7]{55}/.test(JSON.stringify([data, text, log.notes])), false);
});

test('invalid arguments and Friendbot failures stop before deployment', async () => {
  const { api, io, log, demo } = fixture();
  await assert.rejects(run({ positionals: ['extra'], io }, api), { exitCode: 2 });
  assert.deepEqual(log.funded, []);
  io.fetchImpl = async () => new Response(null, { status: 503 });
  await assert.rejects(demo(), { exitCode: 1, message: /Friendbot.*503/ });
  assert.equal(log.owner, undefined);
});

for (const [name, change, payments] of [
  ['wrong approval', f => { f.api.readMandate = async () => null; }, 0],
  ['substitute accepted', f => { f.api.registerInvoice = async () => ({ ok: true, invoiceId }); }, 0],
  ['unrelated refusal', f => { f.api.registerInvoice = async () => ({ ok: false, error: 'Paused' }); }, 0],
  ['invalid approved invoice', f => {
    const issue = f.api.registerInvoice;
    f.api.registerInvoice = async args => ({ ...await issue(args), invoiceId: '' });
  }, 0],
  ['incorrect receipt', f => { f.paid.receipt.reference = mandateId; }, 1],
  ['incorrect item', f => { f.paid.body.sku = 'weekly-signal'; }, 1],
  ['failed transaction', f => { f.api.getTransaction = async () => ({ status: 'FAILED' }); }, 1],
  ['no debit', f => {
    const read = f.api.readMandate;
    f.api.readMandate = async () => ({ ...await read(), spent: 0 });
  }, 1],
  ['second payment accepted', f => { Object.assign(f.replay, f.paid); }, 2],
  ['same challenge', f => { f.replay.challengeId = 'one'; }, 2],
  ['unrelated HTTP 402', f => { f.replay.body.detail = 'wrong network'; }, 2],
  ['unrelated contract error', f => { f.api.replayError = async () => 'Paused'; }, 2],
]) {
  test(`${name} fails the demo and closes the shop`, async () => {
    const f = fixture();
    change(f);
    await assert.rejects(f.demo(), err => err instanceof CliError && err.exitCode === 1);
    assert.equal(f.log.payments.length, payments);
    assert.equal(f.log.closed, 1);
  });
}

test('an uncertain signed payment is never replayed', async () => {
  const f = fixture();
  f.paid.paymentUncertain = true;
  await assert.rejects(f.demo(), { exitCode: 4, hint: /Do not pay again.*testnet\/tx\// });
  assert.equal(f.log.payments.length, 1);
  assert.equal(f.log.closed, 1);
});

test('HTTP 503 with a receipt keeps the payment link and stops before replay', async () => {
  const f = fixture();
  Object.assign(f.paid, { status: 503, body: null, txHash: null });
  await assert.rejects(f.demo(), { exitCode: 1, hint: new RegExp('testnet/tx/' + txHash) });
  assert.equal(f.log.payments.length, 1);
});

test('a replay timeout keeps the confirmed purchase separate from the unfinished check', async () => {
  const f = fixture();
  const pay = f.mpp.payMppFromVault;
  f.mpp.payMppFromVault = async args => {
    const result = await pay(args);
    if (result === f.replay) throw Object.assign(new Error('timeout'), { paymentUncertain: true });
    return result;
  };
  await assert.rejects(f.demo(), {
    exitCode: 4, message: /invoice check/i, hint: new RegExp('confirmed.*' + txHash + '.*Do not pay again'),
  });
  assert.equal(f.log.payments.length, 2);
});

test('an adapter error cannot copy its private diagnostic into CLI output', async () => {
  const f = fixture();
  f.mpp.payMppFromVault = async () => { throw new Error('private diagnostic'); };
  await assert.rejects(f.demo(), { exitCode: 1, message: 'Demo failed while paying the approved invoice.' });
  assert.equal(f.log.closed, 1);
});
