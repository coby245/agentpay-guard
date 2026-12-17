import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Address, Keypair, Networks, StrKey, authorizeEntry, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import {
  buildX402AuthProofScVal,
  computeSorobanAuthPayloadHash,
  computeX402SigningDigest,
  createVaultSmartSigner,
  decodeX402AuthProofScVal,
} from '../x402/vault-signer.mjs';

const evidence = JSON.parse(readFileSync(new URL('../docs/evidence-v63-flagship.json', import.meta.url)));
const agent = Keypair.random();
const vaultContractId = StrKey.encodeContract(Buffer.alloc(32, 5));
const invoiceId = 'aB'.repeat(32);
const expiration = 6280600;
const config = { vaultContractId, agentSecret: agent.secret(), invoiceId };

const xdrField = (obj, k) => (typeof obj?.[k] === 'function' ? obj[k]() : obj?.[k]);
const setXdrField = (obj, k, val) => {
  if (typeof obj?.[k] === 'function') obj[k](val);
  else obj[k] = val;
};

function transferEntry({
  vault = vaultContractId, token = evidence.vault.token, merchant = evidence.vault.merchant,
  amount = 15000000n,
} = {}) {
  const address = Address.fromString(vault).toScAddress();
  const nonceVal = typeof xdr.Int64?.fromString === 'function' ? xdr.Int64.fromString('12345678901') : 12345678901n;
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
      address,
      nonce: nonceVal,
      signatureExpirationLedger: 0,
      signature: xdr.ScVal.scvVoid(),
    })),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(token).toScAddress(),
        functionName: 'transfer',
        args: [
          xdr.ScVal.scvAddress(address),
          nativeToScVal(Address.fromString(merchant)),
          nativeToScVal(amount, { type: 'i128' }),
        ],
      })),
      subInvocations: [],
    }),
  });
}

test('proof map contains two sorted symbol keys and round-trips through XDR', () => {
  const signature = new Uint8Array(64).fill(171);
  const proof = buildX402AuthProofScVal({ invoiceIdHex: invoiceId, signature });
  assert.deepEqual(xdrField(proof, 'map').map(field => String(xdrField(xdrField(field, 'key'), 'sym'))), ['invoice_id', 'signature']);
  signature.fill(0);
  assert.deepEqual(decodeX402AuthProofScVal(xdr.ScVal.fromXDR(proof.toXDR())), {
    invoiceIdHex: invoiceId.toLowerCase(),
    signatureHex: 'ab'.repeat(64),
  });
});

test('proof builder rejects malformed invoice IDs and signatures', () => {
  for (const invoiceIdHex of [null, 'a'.repeat(63), 'g'.repeat(64), invoiceId + '\n']) {
    assert.throws(() => buildX402AuthProofScVal({ invoiceIdHex, signature: Buffer.alloc(64) }), /Invoice ID/);
  }
  for (const signature of [Buffer.alloc(63), Buffer.alloc(65), new Int8Array(64), Array(64).fill(0)]) {
    assert.throws(() => buildX402AuthProofScVal({ invoiceIdHex: invoiceId, signature }), /Signature/);
  }
});

test('proof decoder rejects malformed field names, order, types and lengths', () => {
  const [invoice, signature] = xdrField(buildX402AuthProofScVal({ invoiceIdHex: invoiceId, signature: Buffer.alloc(64) }), 'map');
  for (const proof of [
    null, xdr.ScVal.scvVoid(), xdr.ScVal.scvMap([invoice]),
    xdr.ScVal.scvMap([signature, invoice]), xdr.ScVal.scvMap([invoice, invoice]),
    xdr.ScVal.scvMap([invoice, new xdr.ScMapEntry({ key: xdrField(signature, 'key'), val: xdr.ScVal.scvVoid() })]),
    xdr.ScVal.scvMap([invoice, new xdr.ScMapEntry({
      key: xdrField(signature, 'key'), val: xdr.ScVal.scvBytes(Buffer.alloc(63)),
    })]),
  ]) {
    assert.throws(() => decodeX402AuthProofScVal(proof), /X402AuthProof/);
  }
});

test('payload hash matches the SDK authorization preimage without mutating the entry', async () => {
  const entry = transferEntry();
  const original = entry.toXDR('base64');
  const payload = computeSorobanAuthPayloadHash(entry, expiration, Networks.TESTNET);
  await authorizeEntry(entry, async preimage => {
    assert.deepEqual(payload, createHash('sha256').update(preimage.toXDR()).digest());
    return { signature: agent.sign(payload), publicKey: agent.publicKey() };
  }, expiration, Networks.TESTNET);
  assert.equal(entry.toXDR('base64'), original);
});

test('authorizeEntry signs as the agent and attaches the vault proof to a new entry', async () => {
  const signer = createVaultSmartSigner(config);
  const entry = transferEntry();
  const original = entry.toXDR('base64');
  const signed = await signer.authorizeEntry(entry, () => assert.fail('Unexpected wallet callback'), expiration);
  assert.equal(signer.address, vaultContractId);
  assert.equal(signer.agentPublicKey, agent.publicKey());
  assert.equal(signer.invoiceId, invoiceId.toLowerCase());
  assert.equal(xdrField(xdrField(xdrField(signed, 'credentials'), 'address'), 'signatureExpirationLedger'), expiration);
  assert.equal(entry.toXDR('base64'), original);
  assert.equal(xdrField(signed, 'rootInvocation').toXDR('base64'), xdrField(entry, 'rootInvocation').toXDR('base64'));
  const proof = decodeX402AuthProofScVal(xdrField(xdrField(xdrField(signed, 'credentials'), 'address'), 'signature'));
  assert.equal(proof.invoiceIdHex, signer.invoiceId);
  assert.ok(Keypair.fromPublicKey(signer.agentPublicKey).verify(
    computeX402SigningDigest(
      computeSorobanAuthPayloadHash(entry, expiration, Networks.TESTNET),
      signer.invoiceId,
    ),
    Buffer.from(proof.signatureHex, 'hex'),
  ));
});

test('signature binds network, expiration, invocation amount, and invoice ID', async () => {
  const signer = createVaultSmartSigner(config);
  const entry = transferEntry();
  const signed = await signer.authorizeEntry(entry, undefined, expiration, Networks.PUBLIC);
  const proof = decodeX402AuthProofScVal(xdrField(xdrField(xdrField(signed, 'credentials'), 'address'), 'signature'));
  const signature = Buffer.from(proof.signatureHex, 'hex');
  const pubHash = computeSorobanAuthPayloadHash(entry, expiration, Networks.PUBLIC);
  assert.ok(agent.verify(computeX402SigningDigest(pubHash, signer.invoiceId), signature));
  assert.equal(agent.verify(computeX402SigningDigest(pubHash, 'cd'.repeat(32)), signature), false);
  assert.equal(agent.verify(
    computeX402SigningDigest(computeSorobanAuthPayloadHash(entry, expiration, Networks.TESTNET), signer.invoiceId),
    signature,
  ), false);
  assert.equal(agent.verify(
    computeX402SigningDigest(computeSorobanAuthPayloadHash(entry, expiration + 1, Networks.PUBLIC), signer.invoiceId),
    signature,
  ), false);
  assert.equal(agent.verify(
    computeX402SigningDigest(
      computeSorobanAuthPayloadHash(transferEntry({ amount: 1n }), expiration, Networks.PUBLIC),
      signer.invoiceId,
    ),
    signature,
  ), false);
});

test('signAuthEntry returns the SDK wallet callback format for an authorization preimage', async () => {
  const signer = createVaultSmartSigner(config);
  const entry = transferEntry();
  await authorizeEntry(entry, async preimage => {
    const encoded = preimage.toXDR('base64');
    const result = await signer.signAuthEntry(encoded, { address: vaultContractId });
    assert.equal(result.signerAddress, agent.publicKey());
    const signature = Buffer.from(result.signedAuthEntry, 'base64');
    assert.equal(signature.length, 64);
    assert.ok(agent.verify(computeSorobanAuthPayloadHash(entry, expiration, Networks.TESTNET), signature));
    await assert.rejects(signer.signAuthEntry(encoded, { networkPassphrase: Networks.PUBLIC }), /network passphrase/);
    return { signature, publicKey: result.signerAddress };
  }, expiration, Networks.TESTNET);
});

test('factory rejects classic accounts, malformed contracts, secrets and invoice IDs', () => {
  for (const invalid of [agent.publicKey(), 'C'.repeat(56)]) {
    assert.throws(() => createVaultSmartSigner({ ...config, vaultContractId: invalid }), /C-address/);
  }
  assert.throws(() => createVaultSmartSigner({ ...config, agentSecret: agent.publicKey() }), /secret seed/);
  assert.throws(() => createVaultSmartSigner({ ...config, invoiceId: '0'.repeat(63) }), /Invoice ID/);
  assert.throws(() => createVaultSmartSigner({ ...config, invoiceId: 'z'.repeat(64) }), /Invoice ID/);
});

test('authorizeEntry rejects foreign and source credentials and invalid expiration ledgers', async () => {
  const signer = createVaultSmartSigner(config);
  const unrelated = transferEntry({ vault: evidence.vault.contractId });
  await assert.rejects(signer.authorizeEntry(unrelated, undefined, expiration), /does not match the vault/);
  const entry = transferEntry();
  for (const invalid of [0, 1.5, 0x100000000]) {
    await assert.rejects(signer.authorizeEntry(entry, undefined, invalid), /expiration/);
  }
  setXdrField(entry, 'credentials', xdr.SorobanCredentials.sorobanCredentialsSourceAccount());
  await assert.rejects(signer.authorizeEntry(entry, undefined, expiration), /address credentials/);
});

test('public flagship evidence supplies a consistent vault, agent key and x402 invoice fixture', async () => {
  const { vault, network, invoices, txs } = evidence;
  const recordedInvoice = invoices.x402SmartAccount;
  assert.equal(network, Networks.TESTNET);
  assert.equal(recordedInvoice.transferTxHash, txs.x402SmartAccountTransfer);
  assert.equal(Buffer.from(Keypair.fromPublicKey(vault.agent).rawPublicKey()).toString('hex'), vault.agentEd25519PubHex);
  const signer = createVaultSmartSigner({
    ...config, vaultContractId: vault.contractId, invoiceId: recordedInvoice.invoiceId, networkPassphrase: network,
  });
  const entry = transferEntry({ vault: vault.contractId, amount: BigInt(recordedInvoice.amountXLM * 10000000) });
  const signed = await signer.authorizeEntry(entry, undefined, expiration);
  const signedAddrCreds = xdrField(xdrField(signed, 'credentials'), 'address');
  const proof = decodeX402AuthProofScVal(xdrField(signedAddrCreds, 'signature'));
  assert.equal(Address.fromScAddress(xdrField(signedAddrCreds, 'address')).toString(), vault.contractId);
  assert.equal(proof.invoiceIdHex, recordedInvoice.invoiceId);
  assert.ok(agent.verify(
    computeX402SigningDigest(
      computeSorobanAuthPayloadHash(entry, expiration, network),
      recordedInvoice.invoiceId,
    ),
    Buffer.from(proof.signatureHex, 'hex'),
  ));
});
