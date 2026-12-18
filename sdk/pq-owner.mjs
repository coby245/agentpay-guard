// Protocol 30 CAP-0071-02 + CAP-0087 Post-Quantum Owner Smart-Account SDK (`ML-DSA-65`, NIST FIPS 204).
// Requires Node.js >= 24.8.0 (OpenSSL 3.5+) so native `crypto.sign` / `crypto.verify` enforce FIPS 204
// `context` domain separation (`Node 24.6.0–24.7.0` accepted `ml-dsa-65` keys but ignored `context`).
//
// Security note on application pre-hashing (NIST FIPS 204 §5.4):
// Both `PqOwnerAccount` on Soroban and this SDK sign a 32-byte domain-separated SHA-256 preimage digest
// under pure ML-DSA-65 (`ml_dsa_65_verify`) with FIPS 204 context `agentpay-guard-pq-owner-v1`, bounding
// collision resistance of the application pre-hash layer to SHA-256 (~128-bit generic collision resistance,
// 256-bit second-preimage resistance) while providing post-quantum signature unforgeability against Shor's algorithm.

import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';
import * as StellarSdk from '@stellar/stellar-sdk';

const { Address, Networks, StrKey, hash, nativeToScVal, xdr } = StellarSdk;

export const ML_DSA_65_PUBLIC_KEY_BYTES = 1952;
export const ML_DSA_65_SIGNATURE_BYTES = 3309;
// RFC 9881 / NIST id-ml-dsa-65 (OID 2.16.840.1.101.3.4.3.18) SubjectPublicKeyInfo ASN.1 DER header (22 bytes).
export const ML_DSA_65_SPKI_PREFIX = Buffer.from(
  '308207b2300b0609608648016503040312038207a100',
  'hex',
);

export const PQ_FIPS204_CONTEXT = Buffer.from('agentpay-guard-pq-owner-v1', 'utf8');
export const PQ_INIT_POP_TAG = Buffer.from('APG_PQ_INIT_POP_V1', 'utf8');
export const PQ_AUTH_DOMAIN_TAG = Buffer.from('APG_PQ_OWNER_AUTH_V1', 'utf8');
export const PQ_ROTATE_POP_TAG = Buffer.from('APG_PQ_ROTATE_POP_V1', 'utf8');

const MAX_U64 = 0xffff_ffff_ffff_ffffn;
const FIPS204_PROBE_DIGEST = Buffer.alloc(32, 0x5a);
const FIPS204_PROBE_CTX_A = Buffer.from('apg-fips204-runtime-probe-a', 'utf8');
const FIPS204_PROBE_CTX_B = Buffer.from('apg-fips204-runtime-probe-b', 'utf8');
let _defaultRuntimeFips204Verified = false;

/**
 * Self-tests native `ml-dsa-65` AND FIPS 204 `context` domain separation on the active Node.js runtime.
 * Node.js < 24.6 lacks `ml-dsa-65`, and Node.js 24.6.0–24.7.0 silently ignored `{ context }` in
 * `crypto.sign` / `crypto.verify`. Node.js >= 24.8.0 enforces `{ context }` properly.
 */
export function assertNodeFips204ContextSupport({ cryptoImpl = crypto, force = false } = {}) {
  if (cryptoImpl === crypto && _defaultRuntimeFips204Verified && !force) {
    return true;
  }
  let kp;
  try {
    kp = cryptoImpl.generateKeyPairSync('ml-dsa-65');
  } catch (err) {
    throw new Error(
      `ML-DSA-65 post-quantum cryptography requires Node.js >= 24.8.0 with OpenSSL 3.5+ (${err?.message || err})`,
    );
  }
  let sig;
  let okSame = false;
  let okWrong = true;
  try {
    sig = Buffer.from(
      cryptoImpl.sign(null, FIPS204_PROBE_DIGEST, { key: kp.privateKey, context: FIPS204_PROBE_CTX_A }),
    );
    okSame = cryptoImpl.verify(
      null,
      FIPS204_PROBE_DIGEST,
      { key: kp.publicKey, context: FIPS204_PROBE_CTX_A },
      sig,
    );
    okWrong = cryptoImpl.verify(
      null,
      FIPS204_PROBE_DIGEST,
      { key: kp.publicKey, context: FIPS204_PROBE_CTX_B },
      sig,
    );
  } catch (err) {
    throw new Error(
      `ML-DSA-65 FIPS 204 context self-test failed; Node.js >= 24.8.0 (OpenSSL 3.5+) is required (${err?.message || err})`,
    );
  }
  if (sig.length !== ML_DSA_65_SIGNATURE_BYTES || okSame !== true || okWrong !== false) {
    throw new Error(
      'ML-DSA-65 FIPS 204 context domain separation is broken on this runtime (wrong context verified true); Node.js >= 24.8.0 is required',
    );
  }
  if (cryptoImpl === crypto) {
    _defaultRuntimeFips204Verified = true;
  }
  return true;
}

const xdrType = (v) => (typeof v?.switch === 'function' ? v.switch().name : v?.type);
const xdrField = (obj, k) => (typeof obj?.[k] === 'function' ? obj[k]() : obj?.[k]);
const setXdrField = (obj, k, val) => {
  if (typeof obj?.[k] === 'function') obj[k](val);
  else obj[k] = val;
};
const xdrBytes = (v) => {
  const raw = xdrField(v, 'bytes') ?? v;
  if (raw instanceof Uint8Array) return raw;
  if (raw?.value instanceof Uint8Array) return raw.value;
  return null;
};

function normalizeFixedBytes(input, expectedLen, label) {
  let buf;
  if (typeof input === 'string') {
    if (input.length !== expectedLen * 2 || /[^0-9a-f]/i.test(input)) {
      throw new TypeError(`${label} hex string must be exactly ${expectedLen * 2} hex characters`);
    }
    buf = Buffer.from(input, 'hex');
  } else if (input instanceof Uint8Array) {
    buf = Buffer.from(input);
  } else {
    throw new TypeError(`${label} must be a Uint8Array or hex string`);
  }
  if (buf.length !== expectedLen) {
    throw new TypeError(`${label} must be exactly ${expectedLen} bytes (got ${buf.length})`);
  }
  return buf;
}

export function isDegenerateMlDsa65PublicKey(rawPublicKey) {
  const buf = normalizeFixedBytes(rawPublicKey, ML_DSA_65_PUBLIC_KEY_BYTES, 'ML-DSA-65 public key');
  const first = buf[0];
  for (let i = 1; i < buf.length; i += 1) {
    if (buf[i] !== first) return false;
  }
  return true;
}

function normalizeEpochU64(epoch) {
  let n;
  if (typeof epoch === 'bigint') {
    n = epoch;
  } else if (typeof epoch === 'number' && Number.isSafeInteger(epoch)) {
    n = BigInt(epoch);
  } else if (typeof epoch === 'string' && /^\d+$/.test(epoch)) {
    n = BigInt(epoch);
  } else {
    throw new TypeError('keyEpoch must be a non-negative uint64 integer, string, or BigInt');
  }
  if (n < 0n || n > MAX_U64) {
    throw new RangeError('keyEpoch must be within uint64 range [0, 2^64 - 1]');
  }
  return n;
}

function u64BeBytes(epoch) {
  const n = normalizeEpochU64(epoch);
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(n, 0);
  return out;
}

function networkIdBytes(networkPassphrase) {
  if (typeof networkPassphrase !== 'string' || networkPassphrase.length === 0) {
    throw new TypeError('networkPassphrase must be a non-empty string');
  }
  return Buffer.from(hash(Buffer.from(networkPassphrase, 'utf8')));
}

function assertValidStellarAddress(addr, label, { contractOnly = false } = {}) {
  if (typeof addr !== 'string') {
    throw new TypeError(`${label} must be a valid Stellar address string`);
  }
  const isContract = StrKey.isValidContract(addr);
  const isAccount = StrKey.isValidEd25519PublicKey(addr);
  if (contractOnly && !isContract) {
    throw new TypeError(`${label} must be a valid Soroban C-address`);
  }
  if (!isContract && !isAccount) {
    throw new TypeError(`${label} must be a valid Stellar G-address or C-address`);
  }
}

export function addressToScValXdr(addressStr) {
  assertValidStellarAddress(addressStr, 'Address');
  return Buffer.from(nativeToScVal(Address.fromString(addressStr), { type: 'address' }).toXDR());
}

export function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

export function sha256Buffer(bytes) {
  return crypto.createHash('sha256').update(bytes).digest();
}

export function generateMlDsa65Keypair() {
  assertNodeFips204ContextSupport();
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ml-dsa-65');
  const spki = Buffer.from(publicKey.export({ type: 'spki', format: 'der' }));
  if (
    spki.length !== ML_DSA_65_SPKI_PREFIX.length + ML_DSA_65_PUBLIC_KEY_BYTES ||
    !spki.subarray(0, ML_DSA_65_SPKI_PREFIX.length).equals(ML_DSA_65_SPKI_PREFIX)
  ) {
    throw new Error('Unexpected OpenSSL ML-DSA-65 SPKI DER encoding');
  }
  const rawPublicKey = Buffer.from(spki.subarray(ML_DSA_65_SPKI_PREFIX.length));
  if (isDegenerateMlDsa65PublicKey(rawPublicKey)) {
    throw new Error('Generated degenerate ML-DSA-65 public key');
  }
  return {
    algorithm: 'ML-DSA-65',
    standard: 'NIST-FIPS-204 / Stellar-CAP-0087',
    rawPublicKey,
    publicKeyHex: rawPublicKey.toString('hex'),
    publicKeySha256Hex: sha256Hex(rawPublicKey),
    publicKeyObject: publicKey,
    privateKeyObject: privateKey,
  };
}

export function importMlDsa65PublicKey(rawPublicKey) {
  assertNodeFips204ContextSupport();
  const raw = normalizeFixedBytes(rawPublicKey, ML_DSA_65_PUBLIC_KEY_BYTES, 'ML-DSA-65 public key');
  if (isDegenerateMlDsa65PublicKey(raw)) {
    throw new TypeError('Degenerate constant-byte ML-DSA-65 public key rejected');
  }
  const spki = Buffer.concat([ML_DSA_65_SPKI_PREFIX, raw]);
  return crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
}

export function signMlDsa65Digest(digest32, privateKeyObject, context = PQ_FIPS204_CONTEXT) {
  assertNodeFips204ContextSupport();
  const msg = normalizeFixedBytes(digest32, 32, 'Signing digest');
  const ctx = Buffer.from(context);
  if (ctx.length > 255) {
    throw new RangeError('FIPS 204 context must be at most 255 bytes');
  }
  const sig = Buffer.from(crypto.sign(null, msg, { key: privateKeyObject, context: ctx }));
  if (sig.length !== ML_DSA_65_SIGNATURE_BYTES) {
    throw new Error(`Unexpected ML-DSA-65 signature length ${sig.length}`);
  }
  return sig;
}

export function verifyMlDsa65Digest(digest32, signature3309, rawPublicKey1952, context = PQ_FIPS204_CONTEXT) {
  assertNodeFips204ContextSupport();
  const msg = normalizeFixedBytes(digest32, 32, 'Signing digest');
  const sig = normalizeFixedBytes(signature3309, ML_DSA_65_SIGNATURE_BYTES, 'ML-DSA-65 signature');
  const ctx = Buffer.from(context);
  if (ctx.length > 255) {
    throw new RangeError('FIPS 204 context must be at most 255 bytes');
  }
  const pubKeyObj = importMlDsa65PublicKey(rawPublicKey1952);
  return crypto.verify(null, msg, { key: pubKeyObj, context: ctx }, sig);
}

export function computePqInitPopDigest({
  networkPassphrase = Networks.TESTNET,
  recoveryRecipient,
  publicKey,
}) {
  assertValidStellarAddress(recoveryRecipient, 'recoveryRecipient');
  const rawPub = normalizeFixedBytes(publicKey, ML_DSA_65_PUBLIC_KEY_BYTES, 'ML-DSA-65 public key');
  if (isDegenerateMlDsa65PublicKey(rawPub)) {
    throw new TypeError('Degenerate constant-byte ML-DSA-65 public key rejected');
  }
  const pubSha = sha256Buffer(rawPub);
  return sha256Buffer(Buffer.concat([
    PQ_INIT_POP_TAG,
    networkIdBytes(networkPassphrase),
    addressToScValXdr(recoveryRecipient),
    pubSha,
  ]));
}

export function computePqRotatePopDigest({
  networkPassphrase = Networks.TESTNET,
  pqOwnerContractId,
  nextEpoch,
  newPublicKey,
}) {
  assertValidStellarAddress(pqOwnerContractId, 'pqOwnerContractId', { contractOnly: true });
  const rawPub = normalizeFixedBytes(newPublicKey, ML_DSA_65_PUBLIC_KEY_BYTES, 'ML-DSA-65 public key');
  if (isDegenerateMlDsa65PublicKey(rawPub)) {
    throw new TypeError('Degenerate constant-byte ML-DSA-65 public key rejected');
  }
  const pubSha = sha256Buffer(rawPub);
  return sha256Buffer(Buffer.concat([
    PQ_ROTATE_POP_TAG,
    networkIdBytes(networkPassphrase),
    addressToScValXdr(pqOwnerContractId),
    u64BeBytes(nextEpoch),
    pubSha,
  ]));
}

export function computePqAuthSigningDigest({
  networkPassphrase = Networks.TESTNET,
  pqOwnerContractId,
  keyEpoch,
  authPayloadHash,
}) {
  assertValidStellarAddress(pqOwnerContractId, 'pqOwnerContractId', { contractOnly: true });
  const payload = normalizeFixedBytes(authPayloadHash, 32, 'authPayloadHash');
  return sha256Buffer(Buffer.concat([
    PQ_AUTH_DOMAIN_TAG,
    networkIdBytes(networkPassphrase),
    addressToScValXdr(pqOwnerContractId),
    u64BeBytes(keyEpoch),
    payload,
  ]));
}

export function buildPqAuthProofScVal({ keyEpoch, signature }) {
  const epoch = normalizeEpochU64(keyEpoch);
  const sig = normalizeFixedBytes(signature, ML_DSA_65_SIGNATURE_BYTES, 'ML-DSA-65 signature');
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('key_epoch'),
      val: xdr.ScVal.scvU64(xdr.Uint64.fromString(epoch.toString())),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('signature'),
      val: xdr.ScVal.scvBytes(sig),
    }),
  ]);
}

export function decodePqAuthProofScVal(scVal) {
  let proof = scVal;
  if (!(proof instanceof xdr.ScVal)) {
    try {
      proof = xdr.ScVal.fromXDR(scVal.toXDR());
    } catch {
      throw new TypeError('PqAuthProof must be a valid ScVal');
    }
  }
  const fields = xdrType(proof) === 'scvMap' ? xdrField(proof, 'map') : null;
  if (fields?.length !== 2) {
    throw new TypeError('PqAuthProof must be an ScMap with exactly two fields');
  }
  const k0 = xdrField(fields[0], 'key');
  const v0 = xdrField(fields[0], 'val');
  if (xdrType(k0) !== 'scvSymbol' || String(xdrField(k0, 'sym')) !== 'key_epoch' || xdrType(v0) !== 'scvU64') {
    throw new TypeError('Invalid PqAuthProof field 0: expected key_epoch as u64');
  }
  const rawU64 = xdrField(v0, 'u64');
  const keyEpoch = BigInt(typeof rawU64?.toString === 'function' ? rawU64.toString() : String(rawU64));

  const k1 = xdrField(fields[1], 'key');
  const v1 = xdrField(fields[1], 'val');
  const sigBytes = xdrType(v1) === 'scvBytes' ? xdrBytes(v1) : null;
  if (
    xdrType(k1) !== 'scvSymbol' ||
    String(xdrField(k1, 'sym')) !== 'signature' ||
    sigBytes?.length !== ML_DSA_65_SIGNATURE_BYTES
  ) {
    throw new TypeError(`Invalid PqAuthProof field 1: expected signature as ${ML_DSA_65_SIGNATURE_BYTES} bytes`);
  }
  const signature = Buffer.from(sigBytes);
  return {
    keyEpoch,
    signature,
    signatureHex: signature.toString('hex'),
  };
}

function normalizeSorobanAuthEntry(entry) {
  if (entry instanceof xdr.SorobanAuthorizationEntry) {
    return xdr.SorobanAuthorizationEntry.fromXDR(entry.toXDR());
  }
  if (entry && typeof entry === 'object' && typeof entry.toXDR === 'function') {
    try {
      return xdr.SorobanAuthorizationEntry.fromXDR(Buffer.from(entry.toXDR()));
    } catch {
      throw new TypeError('entry.toXDR() did not serialize a valid SorobanAuthorizationEntry');
    }
  }
  if (typeof entry === 'string' && entry.length > 0) {
    return xdr.SorobanAuthorizationEntry.fromXDR(Buffer.from(entry, 'base64'));
  }
  if (entry instanceof Uint8Array) {
    return xdr.SorobanAuthorizationEntry.fromXDR(Buffer.from(entry));
  }
  throw new TypeError('entry must be a SorobanAuthorizationEntry (ESM or CommonJS), Uint8Array, or base64 XDR string');
}

/**
 * Computes the Soroban `HashIdPreimage` payload hash for a single-context `PqOwnerAccount` entry.
 * Note: `validUntilLedgerSeq` is validated as a positive `uint32` (`1..2^32-1`); callers must choose an
 * expiration ledger strictly >= the live network's current ledger sequence and within Soroban's max auth window.
 */
export function computePqSorobanAuthPayloadHash({
  entry,
  pqOwnerContractId,
  validUntilLedgerSeq,
  networkPassphrase = Networks.TESTNET,
}) {
  assertValidStellarAddress(pqOwnerContractId, 'pqOwnerContractId', { contractOnly: true });
  if (
    !Number.isInteger(validUntilLedgerSeq) ||
    validUntilLedgerSeq < 1 ||
    validUntilLedgerSeq > 0xffff_ffff
  ) {
    throw new RangeError('validUntilLedgerSeq must be a positive uint32 ledger sequence');
  }
  const netId = networkIdBytes(networkPassphrase);
  const clone = normalizeSorobanAuthEntry(entry);
  const rootInvocation = xdrField(clone, 'rootInvocation');
  const subInvocations = xdrField(rootInvocation, 'subInvocations') ?? [];
  if (!Array.isArray(subInvocations) || subInvocations.length > 0) {
    throw new TypeError('PqOwnerAccount single-context policy forbids subInvocations in SorobanAuthorizationEntry');
  }
  const creds = xdrField(clone, 'credentials');
  const credType = xdrType(creds);

  if (credType === 'sorobanCredentialsAddressV2') {
    const addrCreds = xdrField(creds, 'addressV2');
    const actualAddr = Address.fromScAddress(xdrField(addrCreds, 'address')).toString();
    if (actualAddr !== pqOwnerContractId) {
      throw new TypeError(`Auth entry address ${actualAddr} does not match PQ owner ${pqOwnerContractId}`);
    }
    setXdrField(addrCreds, 'signatureExpirationLedger', validUntilLedgerSeq);
    const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorizationWithAddress(
      new xdr.HashIdPreimageSorobanAuthorizationWithAddress({
        networkId: netId,
        nonce: xdrField(addrCreds, 'nonce'),
        signatureExpirationLedger: validUntilLedgerSeq,
        address: xdrField(addrCreds, 'address'),
        invocation: xdrField(clone, 'rootInvocation'),
      }),
    ).toXDR();
    return { clone, credType, addrCreds, preimage: Buffer.from(preimage), payloadHash: Buffer.from(hash(preimage)) };
  }

  if (credType === 'sorobanCredentialsAddress') {
    const addrCreds = xdrField(creds, 'address');
    const actualAddr = Address.fromScAddress(xdrField(addrCreds, 'address')).toString();
    if (actualAddr !== pqOwnerContractId) {
      throw new TypeError(`Auth entry address ${actualAddr} does not match PQ owner ${pqOwnerContractId}`);
    }
    setXdrField(addrCreds, 'signatureExpirationLedger', validUntilLedgerSeq);
    const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
      new xdr.HashIdPreimageSorobanAuthorization({
        networkId: netId,
        nonce: xdrField(addrCreds, 'nonce'),
        signatureExpirationLedger: validUntilLedgerSeq,
        invocation: xdrField(clone, 'rootInvocation'),
      }),
    ).toXDR();
    return { clone, credType, addrCreds, preimage: Buffer.from(preimage), payloadHash: Buffer.from(hash(preimage)) };
  }

  throw new TypeError(`Unsupported Soroban credentials type: ${credType}`);
}

export function authorizePqOwnerEntry({
  entry,
  pqOwnerContractId,
  keyEpoch,
  privateKeyObject,
  validUntilLedgerSeq,
  networkPassphrase = Networks.TESTNET,
}) {
  const epoch = normalizeEpochU64(keyEpoch);
  const { clone, addrCreds, preimage, payloadHash } = computePqSorobanAuthPayloadHash({
    entry,
    pqOwnerContractId,
    validUntilLedgerSeq,
    networkPassphrase,
  });
  const signingDigest = computePqAuthSigningDigest({
    networkPassphrase,
    pqOwnerContractId,
    keyEpoch: epoch,
    authPayloadHash: payloadHash,
  });
  const signature = signMlDsa65Digest(signingDigest, privateKeyObject);
  const proofScVal = buildPqAuthProofScVal({ keyEpoch: epoch, signature });
  setXdrField(addrCreds, 'signature', proofScVal);
  return {
    entry: clone,
    keyEpoch: epoch,
    authPreimageHex: preimage.toString('hex'),
    authPayloadHashHex: payloadHash.toString('hex'),
    signingDigestHex: signingDigest.toString('hex'),
    signatureHex: signature.toString('hex'),
  };
}
