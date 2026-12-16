// Canonical purchase commitment (v1) — the value stored on-chain as a
// mandate's `purpose_hash`.
//
// A bare label hash (sha256("premium-market-signal")) binds nothing: the
// same string could be replayed for a different endpoint, SKU, asset or
// price. This module canonicalizes the *whole purchase* the buyer
// authorized — network, asset, merchant, HTTP method, canonical origin,
// path, SKU / request-body hash, per-purchase amount bound and mandate
// expiry — into one domain-separated, versioned, length-prefixed byte
// string, then sha256s it. The result is what register_mandate stores;
// register_invoice must present the identical hash or the contract
// rejects with MandateMismatch. Changing any field (endpoint, SKU,
// asset, merchant, bound, expiry…) changes the hash.
//
// Spec: docs/purchase-commitment.md. No dependencies, no keys.
import crypto from 'node:crypto';

export const COMMITMENT_DOMAIN = 'agentpay-guard/purchase-commitment';
export const COMMITMENT_VERSION = 1;

// Fixed field order. Serialization: for each field, `name=<byteLen>:<value>\n`
// preceded by domain + version lines. Length-prefixing makes field
// boundaries unambiguous (no concatenation attacks between fields).
const FIELDS = [
  'network', 'asset', 'merchant', 'method', 'origin', 'path',
  'sku', 'bodyHash', 'amountBoundStroops', 'expiryLedger',
];

function normalize(descriptor = {}) {
  const d = { ...descriptor };
  // Convenience: accept a raw request body instead of its hash.
  if (d.body != null && !d.bodyHash) {
    d.bodyHash = crypto.createHash('sha256').update(String(d.body)).digest('hex');
  }
  delete d.body;
  const out = {};
  for (const f of FIELDS) {
    let v = d[f];
    if (v == null || v === '') {
      if (f === 'sku' || f === 'bodyHash') v = ''; // one of sku/bodyHash may be empty
      else throw new TypeError(`purchase commitment: missing field "${f}"`);
    }
    out[f] = String(v);
  }
  if (!out.sku && !out.bodyHash) {
    throw new TypeError('purchase commitment: sku or bodyHash is required');
  }
  out.method = out.method.toUpperCase();
  // Canonical origin: scheme://host[:port], no trailing slash, lowercase host.
  const u = new URL(out.origin);
  out.origin = `${u.protocol}//${u.host}`.toLowerCase();
  if (!out.path.startsWith('/')) out.path = `/${out.path}`;
  if (!/^\d+$/.test(out.amountBoundStroops) || BigInt(out.amountBoundStroops) <= 0n) {
    throw new TypeError('purchase commitment: amountBoundStroops must be a positive integer string');
  }
  if (!/^\d+$/.test(out.expiryLedger) || Number(out.expiryLedger) <= 0) {
    throw new TypeError('purchase commitment: expiryLedger must be a positive integer');
  }
  if (out.bodyHash && !/^[0-9a-f]{64}$/.test(out.bodyHash)) {
    throw new TypeError('purchase commitment: bodyHash must be sha256 hex');
  }
  return out;
}

/** Canonical serialization (string) of a purchase descriptor. */
export function serializePurchaseCommitment(descriptor) {
  const d = normalize(descriptor);
  const lines = [`${COMMITMENT_DOMAIN}`, `version=${COMMITMENT_VERSION}`];
  for (const f of FIELDS) {
    lines.push(`${f}=${Buffer.byteLength(d[f], 'utf8')}:${d[f]}`);
  }
  return lines.join('\n') + '\n';
}

/** sha256 hex of the canonical serialization — the on-chain purpose_hash. */
export function computePurchaseCommitment(descriptor) {
  return crypto.createHash('sha256')
    .update(serializePurchaseCommitment(descriptor), 'utf8')
    .digest('hex');
}

/**
 * Verify a descriptor against an expected commitment hash, and (when
 * amountStroops is given) that the actual price is within the bound the
 * buyer committed to. Returns { ok, commitmentHash, reasons[] }.
 */
export function verifyPurchaseCommitment(descriptor, expectedHashHex, { amountStroops } = {}) {
  const reasons = [];
  let commitmentHash = null;
  try {
    commitmentHash = computePurchaseCommitment(descriptor);
  } catch (e) {
    return { ok: false, commitmentHash: null, reasons: [String(e?.message || e)] };
  }
  if (commitmentHash !== String(expectedHashHex).toLowerCase()) {
    reasons.push('commitment hash mismatch: purchase differs from the buyer-mandated purchase');
  }
  if (amountStroops != null && BigInt(amountStroops) > BigInt(descriptor.amountBoundStroops)) {
    reasons.push(`amount ${amountStroops} exceeds committed bound ${descriptor.amountBoundStroops}`);
  }
  return { ok: reasons.length === 0, commitmentHash, reasons };
}

/**
 * The demo purchase: premium market signal from the demo merchant.
 * `asset` is the token contract (SAC) id, `amountBoundStroops` the
 * per-purchase ceiling the buyer authorizes (actual price may be lower),
 * `expiryLedger` must equal the mandate expiry registered on-chain.
 */
export function premiumSignalCommitment({
  merchant, asset, amountBoundStroops, expiryLedger,
  network = 'stellar:testnet',
  origin = 'http://127.0.0.1:4020',
  path = '/api/merchant/data',
  sku = 'premium-market-signal',
  method = 'GET',
} = {}) {
  return {
    network, asset, merchant, method, origin, path, sku,
    bodyHash: '', amountBoundStroops: String(amountBoundStroops),
    expiryLedger: String(expiryLedger),
  };
}
