import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';

const requireFromRoot = createRequire(new URL('../package.json', import.meta.url));
const requireFromX402 = createRequire(import.meta.url);
const { Address, Keypair, Networks, StrKey, hash, xdr } = requireFromRoot('@stellar/stellar-sdk');

let cachedModernSdk = null;
function loadModernSdk() {
  if (!cachedModernSdk) {
    cachedModernSdk = requireFromX402('@stellar/stellar-sdk');
  }
  return cachedModernSdk;
}

function invoiceBytes(value) {
  if (typeof value !== 'string' || value.length !== 64 || /[^0-9a-f]/i.test(value)) {
    throw new TypeError('Invoice ID must be a 64-character hexadecimal string');
  }
  return Buffer.from(value, 'hex');
}

export function buildX402AuthProofScVal({ invoiceIdHex, signature }) {
  const invoice = invoiceBytes(invoiceIdHex);
  if (!(signature instanceof Uint8Array) || signature.length !== 64) {
    throw new TypeError('Signature must be a Buffer or Uint8Array of 64 bytes');
  }
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('invoice_id'), val: xdr.ScVal.scvBytes(invoice) }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('signature'),
      val: xdr.ScVal.scvBytes(Buffer.from(signature)),
    }),
  ]);
}

const xdrType = (v) => (typeof v?.switch === 'function' ? v.switch().name : v?.type);
const xdrField = (obj, k) => (typeof obj?.[k] === 'function' ? obj[k]() : obj?.[k]);
const xdrBytes = (v) => {
  const raw = xdrField(v, 'bytes') ?? v;
  if (raw instanceof Uint8Array) return raw;
  if (raw?.value instanceof Uint8Array) return raw.value;
  return null;
};
const setXdrField = (obj, k, val) => {
  if (typeof obj?.[k] === 'function') obj[k](val);
  else obj[k] = val;
};

export function decodeX402AuthProofScVal(scVal) {
  let proof = scVal;
  if (!(proof instanceof xdr.ScVal)) {
    try {
      proof = xdr.ScVal.fromXDR(scVal.toXDR());
    } catch {
      throw new TypeError('X402AuthProof must be a valid ScVal');
    }
  }
  const fields = xdrType(proof) === 'scvMap'
    ? xdrField(proof, 'map')
    : null;
  if (fields?.length !== 2) {
    throw new TypeError('X402AuthProof must be an ScMap with exactly two fields');
  }
  const [invoiceIdHex, signatureHex] = [['invoice_id', 32], ['signature', 64]].map(
    ([name, length], index) => {
      const key = xdrField(fields[index], 'key');
      const value = xdrField(fields[index], 'val');
      const valBytes = xdrType(value) === 'scvBytes' ? xdrBytes(value) : null;
      if (xdrType(key) !== 'scvSymbol' || String(xdrField(key, 'sym')) !== name ||
          valBytes?.length !== length) {
        throw new TypeError(`Invalid X402AuthProof field at index ${index}: expected ${name} as ${length} bytes`);
      }
      return Buffer.from(valBytes).toString('hex');
    },
  );
  return { invoiceIdHex, signatureHex };
}

function addressCredentials(entry) {
  const credentials = xdrField(entry, 'credentials');
  if (xdrType(credentials) !== 'sorobanCredentialsAddress') {
    throw new TypeError('Expected Soroban address credentials');
  }
  return xdrField(credentials, 'address');
}

function networkId(passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new TypeError('Network passphrase must be a non-empty string');
  }
  return Buffer.from(hash(Buffer.from(passphrase, 'utf8')));
}

function authorizationPayload(entry, validUntilLedgerSeq, passphrase) {
  if (!Number.isInteger(validUntilLedgerSeq) || validUntilLedgerSeq < 1 ||
      validUntilLedgerSeq > 0xffffffff) {
    throw new RangeError('Authorization expiration must be a positive uint32 ledger sequence');
  }
  const credentials = addressCredentials(entry);
  setXdrField(credentials, 'signatureExpirationLedger', validUntilLedgerSeq);
  return Buffer.from(hash(xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
    new xdr.HashIdPreimageSorobanAuthorization({
      networkId: networkId(passphrase),
      nonce: xdrField(credentials, 'nonce'),
      signatureExpirationLedger: xdrField(credentials, 'signatureExpirationLedger'),
      invocation: xdrField(entry, 'rootInvocation'),
    }),
  ).toXDR()));
}

const X402_SIGNING_DOMAIN = Buffer.from('agentpay-x402-v1', 'utf8');

export function computeSorobanAuthPayloadHash(entry, validUntilLedgerSeq, networkPassphrase) {
  const clone = xdr.SorobanAuthorizationEntry.fromXDR(entry.toXDR());
  return authorizationPayload(clone, validUntilLedgerSeq, networkPassphrase);
}

export function computeX402SigningDigest(authPayloadHash, invoiceIdHex) {
  if (!(authPayloadHash instanceof Uint8Array) || authPayloadHash.length !== 32) {
    throw new TypeError('Auth payload hash must be 32 bytes');
  }
  const invoice = invoiceBytes(invoiceIdHex);
  return Buffer.from(hash(Buffer.concat([X402_SIGNING_DOMAIN, Buffer.from(authPayloadHash), invoice])));
}

export function createVaultSmartSigner({
  vaultContractId, agentSecret, invoiceId, networkPassphrase = Networks.TESTNET, lockNetwork = false,
}) {
  if (typeof vaultContractId !== 'string' || !vaultContractId.startsWith('C') ||
      !StrKey.isValidContract(vaultContractId)) {
    throw new TypeError('Vault contract ID must be a valid Stellar C-address');
  }
  if (typeof agentSecret !== 'string' || !StrKey.isValidEd25519SecretSeed(agentSecret)) {
    throw new TypeError('Agent secret must be a valid Stellar Ed25519 secret seed');
  }
  const normalizedInvoiceId = invoiceBytes(invoiceId).toString('hex');
  const keypair = Keypair.fromSecret(agentSecret);
  networkId(networkPassphrase);

  return {
    address: vaultContractId,
    agentPublicKey: keypair.publicKey(),
    invoiceId: normalizedInvoiceId,

    // The wallet callback returns a raw signature. Contract proof encoding uses authorizeEntry.
    async signAuthEntry(authEntry, options = {}) {
      if (options.address !== undefined && options.address !== vaultContractId) {
        throw new TypeError('Requested signer address does not match the vault');
      }
      const preimage = xdr.HashIdPreimage.fromXDR(authEntry, 'base64');
      if (xdrType(preimage) !== 'envelopeTypeSorobanAuthorization') {
        throw new TypeError('Expected a Soroban authorization preimage');
      }
      const preAuth = xdrField(preimage, 'sorobanAuthorization');
      const netBytes = xdrBytes(xdrField(preAuth, 'networkId'));
      if (lockNetwork && options.networkPassphrase !== undefined && options.networkPassphrase !== networkPassphrase) {
        throw new TypeError('Call network passphrase conflicts with locked vault signer network passphrase');
      }
      if (!netBytes || !networkId(options.networkPassphrase ?? networkPassphrase)
        .equals(Buffer.from(netBytes))) {
        throw new TypeError('Authorization preimage does not match the network passphrase');
      }
      const payload = hash(preimage.toXDR());
      return { signedAuthEntry: Buffer.from(keypair.sign(payload)).toString('base64'), signerAddress: keypair.publicKey() };
    },

    async authorizeEntry(entry, _signAuthEntry, validUntilLedgerSeq, passphrase = networkPassphrase) {
      if (!Number.isInteger(validUntilLedgerSeq) || validUntilLedgerSeq < 1 ||
          validUntilLedgerSeq > 0xffffffff) {
        throw new RangeError('Authorization expiration must be a positive uint32 ledger sequence');
      }
      networkId(passphrase);
      if (lockNetwork && passphrase !== networkPassphrase) {
        throw new TypeError('Call network passphrase conflicts with locked vault signer network passphrase');
      }

      // Protocol 30 / CAP-71 `sorobanCredentialsAddressV2` entries use `WithAddress` preimage.
      const rawCreds = xdrField(entry, 'credentials');
      if (xdrType(rawCreds) === 'sorobanCredentialsAddressV2') {
        const sdk17 = loadModernSdk();
        const normalizedEntry = entry instanceof sdk17.xdr.SorobanAuthorizationEntry
          ? entry
          : sdk17.xdr.SorobanAuthorizationEntry.fromXDR(entry.toXDR());
        return sdk17.authorizeEntry(
          normalizedEntry,
          async (_preimage, payloadBytes) => {
            const signingDigest = computeX402SigningDigest(payloadBytes, normalizedInvoiceId);
            const proofVal = buildX402AuthProofScVal({
              invoiceIdHex: normalizedInvoiceId,
              signature: keypair.sign(signingDigest),
            });
            return {
              signatureScVal: proofVal instanceof sdk17.xdr.ScVal
                ? proofVal
                : sdk17.xdr.ScVal.fromXDR(proofVal.toXDR()),
              address: vaultContractId,
            };
          },
          validUntilLedgerSeq,
          passphrase,
          vaultContractId,
        );
      }

      // `sorobanCredentialsAddress` (V1) XDR path (dual SDK 14 + SDK 17).
      const clone = xdr.SorobanAuthorizationEntry.fromXDR(entry.toXDR());
      const credentials = addressCredentials(clone);
      if (Address.fromScAddress(xdrField(credentials, 'address')).toString() !== vaultContractId) {
        throw new TypeError('Authorization entry address does not match the vault');
      }
      const payload = authorizationPayload(clone, validUntilLedgerSeq, passphrase);
      const signingDigest = computeX402SigningDigest(payload, normalizedInvoiceId);
      setXdrField(credentials, 'signature', buildX402AuthProofScVal({
        invoiceIdHex: normalizedInvoiceId,
        signature: keypair.sign(signingDigest),
      }));
      return entry instanceof xdr.SorobanAuthorizationEntry
        ? clone
        : entry.constructor.fromXDR(clone.toXDR());
    },
  };
}
