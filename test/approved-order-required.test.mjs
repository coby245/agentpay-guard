import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';
import { createMppStellarChargeChallenge } from '../sdk/mpp-wire.mjs';
import { createVaultMppCredential, payMppFromVault } from '../x402/vault-mpp.mjs';
import { payHttp402FromVault } from '../x402/vault-x402.mjs';

const sdk = createRequire(new URL('../x402/vault-mpp.mjs', import.meta.url))('@stellar/stellar-sdk');
const commitment = {
  network: 'stellar:testnet',
  merchant: 'GDGRPC4HVVMT2NHASQPAKC6PL74QELRVNPNHPFUPGZM26JS4SNMFPC3G',
  asset: sdk.Asset.native().contractId(sdk.Networks.TESTNET),
  method: 'GET', origin: 'https://merchant.example', path: '/api/signal', query: '',
  sku: 'premium-market-signal', bodyHash: '', amountBoundStroops: '30000000', expiryLedger: '7275845',
};
const approvedCommitmentHash = computePurchaseCommitment(commitment);

test('MPP refuses credentialTypes that do not list a transaction before accessing the signer', async () => {
  const challenge = createMppStellarChargeChallenge({
    currency: commitment.asset, recipient: commitment.merchant, amountStroops: '1',
  });
  for (const credentialTypes of ['transaction', 'transaction-hash', ['hash']]) {
    challenge.request.methodDetails.credentialTypes = credentialTypes;
    await assert.rejects(createVaultMppCredential({ challenge }), /credentialTypes/);
  }
});

for (const [name, pay] of [['MPP', payMppFromVault], ['x402', payHttp402FromVault]]) {
  const attempt = (order) => {
    const calls = [];
    const promise = pay({
      url: 'https://merchant.example/api/signal',
      vaultContractId: commitment.asset,
      agentSecret: sdk.Keypair.random().secret(),
      invoiceId: 'b'.repeat(64),
      fetchImpl: async (url) => { calls.push(url); return new Response('', { status: 500 }); },
      ...order,
    });
    return { calls, promise };
  };

  for (const [label, order, message] of [
    ['no order at all', {}, /MandateMissing: commitment and approvedCommitmentHash required/],
    ['order without the approved hash', { commitment }, /MandateMissing: approvedCommitmentHash required/],
    ['approved hash without the order', { approvedCommitmentHash }, /MandateMissing: commitment required/],
    ['malformed approved hash', { commitment, approvedCommitmentHash: 'c94c' }, /MandateMissing: approvedCommitmentHash must be/],
    ['opt-out does not hide a half-supplied order', { approvedCommitmentHash, allowUnapprovedOrder: true }, /MandateMissing: commitment required/],
    ['truthy opt-out is not enough', { allowUnapprovedOrder: 'yes' }, /MandateMissing/],
    ['a different approved hash', { commitment, approvedCommitmentHash: 'a'.repeat(64) }, /MandateMismatch/],
  ]) {
    test(`${name} refuses before any request or signature: ${label}`, async (t) => {
      const sign = t.mock.method(sdk.Keypair.prototype, 'sign', () => assert.fail('Signature generated'));
      const { calls, promise } = attempt(order);
      await assert.rejects(promise, message);
      assert.equal(calls.length, 0);
      assert.equal(sign.mock.callCount(), 0);
    });
  }

  test(`${name} contacts the merchant once the order and its hash match`, async () => {
    const { calls, promise } = attempt({ commitment, approvedCommitmentHash });
    await assert.rejects(promise, /Expected HTTP 402, received HTTP 500/);
    assert.equal(calls.length, 1);
  });
}
