import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { canonicalizeQuery, computePurchaseCommitment, serializePurchaseCommitment } from '../sdk/purchase-commitment.mjs';
import { computeX402SigningDigest, decodeX402AuthProofScVal } from '../x402/vault-signer.mjs';

const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const vectors = read('../testdata/vectors-v64.json');
const evidence = read('../docs/evidence-v64-flagship.json');
const sdk = createRequire(new URL('../x402/package.json', import.meta.url))('@stellar/stellar-sdk');
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const hex = (value) => Buffer.from(value).toString('hex');

for (const [index, [query, expected]] of vectors.queries.entries()) {
  test('canonical query vector ' + (index + 1), () => {
    if (expected === null) assert.throws(() => canonicalizeQuery(query), TypeError);
    else assert.equal(canonicalizeQuery(query), expected);
  });
}
for (const [index, { overrides, preimage, sha256: expected }] of vectors.commitments.entries()) {
  test('purchase commitment vector ' + (index + 1), () => {
    const descriptor = { ...vectors.descriptor, ...overrides };
    assert.equal(serializePurchaseCommitment(descriptor), preimage);
    assert.equal(computePurchaseCommitment(descriptor), expected);
  });
}

test('version, query semantics and SKU produce the expected hash relationships', () => {
  const hashes = vectors.commitments.map((vector) => vector.sha256);
  assert.notEqual(hashes[0], hashes[1]);
  assert.deepEqual(hashes.slice(1, 4), evidence.comparison.cases.map((item) => item.hash));
  assert.equal(hashes[4], hashes[5]);
  assert.equal(hashes[6], hashes[7]);
  assert.notEqual(hashes[7], hashes[8]);
  assert.notEqual(hashes[9], hashes[10]);
});

for (const { key, envelopeXdr, preimageHex, sha256: expected } of vectors.ids) {
  test(key + ' matches the Rust XDR recipe and recorded ID', () => {
    const tx = new sdk.Transaction(envelopeXdr, evidence.network);
    assert.equal(hex(tx.hash()), evidence.txs[key]);
    const call = tx.operations[0].func.value;
    const xdr = (scVal) => scVal.toXdr();
    const bytes = (scVal) => sdk.scValToNative(scVal);
    const contract = sdk.Address.fromScAddress(call.contractAddress).toScVal();
    const args = call.args;
    let parts;
    if (key === 'registerMandate') {
      const [merchant, purpose, amount, expiry, nonce] = args;
      parts = [Buffer.from('agentpay-mandate'), xdr(new sdk.Address(tx.source).toScVal()),
        xdr(merchant), bytes(purpose), xdr(amount), xdr(expiry), xdr(nonce), xdr(contract)];
      assert.equal(expected, evidence.mandate.mandateId);
    } else {
      const [merchant, amount, purpose, expiry, nonce, mandate] = args;
      parts = [xdr(merchant), xdr(amount), bytes(purpose), xdr(expiry), xdr(nonce),
        bytes(mandate), xdr(contract)];
      assert.equal(expected, evidence.invoices.kept.invoiceId);
    }
    const preimage = Buffer.concat(parts);
    assert.equal(hex(preimage), preimageHex);
    assert.equal(sha256(preimage), expected);
  });
}

test('CAP-71 authorization digest validates the recorded zero-balance agent signature', () => {
  const fixture = vectors.x402;
  const proof = evidence.httpX402UsdcVault;
  const envelope = sdk.xdr.TransactionEnvelope.fromXdr(fixture.envelopeXdr, 'base64');
  const networkId = sdk.hash(Buffer.from(evidence.network));
  const outerPreimage = new sdk.xdr.TransactionSignaturePayload({
    networkId: sdk.xdr.Hash.fromXdr(networkId),
    taggedTransaction: sdk.xdr.TransactionSignaturePayloadTaggedTransaction.envelopeTypeTxFeeBump(envelope.value.tx),
  });
  assert.equal(sha256(outerPreimage.toXdr()), proof.settleTxHash);
  const entry = new sdk.FeeBumpTransaction(fixture.envelopeXdr, evidence.network)
    .innerTransaction.operations[0].auth[0];
  assert.equal(entry.credentials.type, 'sorobanCredentialsAddressV2');
  const creds = entry.credentials.addressV2;
  assert.equal(sdk.Address.fromScAddress(creds.address).toString(), proof.contractId);
  const preimage = sdk.xdr.HashIdPreimage.envelopeTypeSorobanAuthorizationWithAddress(
    new sdk.xdr.HashIdPreimageSorobanAuthorizationWithAddress({
      networkId, nonce: creds.nonce, invocation: entry.rootInvocation,
      address: creds.address, signatureExpirationLedger: creds.signatureExpirationLedger,
    }),
  ).toXdr();
  assert.equal(hex(preimage), fixture.authPreimageHex);
  const payloadHash = sdk.hash(preimage);
  assert.equal(hex(payloadHash), fixture.authPayloadHash);
  const decoded = decodeX402AuthProofScVal(creds.signature);
  assert.equal(decoded.invoiceIdHex, proof.invoiceId);
  assert.equal(decoded.invoiceIdHex, fixture.invoiceId);
  const digest = computeX402SigningDigest(payloadHash, fixture.invoiceId);
  assert.equal(hex(digest), fixture.signingDigest);
  const agent = sdk.Keypair.fromPublicKey(proof.zeroBalanceAgentPublicKey);
  const signature = Buffer.from(decoded.signatureHex, 'hex');
  assert.equal(hex(agent.rawPublicKey()), proof.zeroBalanceAgentEd25519Hex);
  assert.equal(agent.verify(digest, signature), true);
  const otherInvoice = evidence.invoices.kept.invoiceId;
  assert.equal(agent.verify(computeX402SigningDigest(payloadHash, otherInvoice), signature), false);
});
