// Canonical purchase commitment — the value stored on-chain as a
// mandate's `purpose_hash`.
//
// A bare label hash (sha256("premium-market-signal")) binds nothing: the
// same string could be replayed for a different endpoint, SKU, asset or
// price. This module canonicalizes the *whole purchase* the buyer
// authorized — network, asset, merchant, HTTP method, canonical origin,
// path, canonical query string (v2), SKU / request-body hash,
// per-purchase amount bound and mandate expiry — into one
// domain-separated, versioned, length-prefixed byte string, then
// sha256s it. The result is what register_mandate stores;
// register_invoice must present the identical hash or the contract
// rejects with MandateMismatch. Changing any field (endpoint, query,
// SKU, asset, merchant, bound, expiry…) changes the hash.
//
// Versions:
//   v1 — original field set, no query. Kept readable forever: a
//        descriptor with no `version` and no `query` field hashes as v1,
//        so mandates already registered on-chain (deployment*.json)
//        still verify byte-for-byte.
//   v2 — adds the canonical `query` field after `path`. New mandates
//        (premiumSignalCommitment, judge bootstrap) are v2. A v1
//        descriptor can never collide with a v2 one: the version line
//        differs and v2 carries an extra length-prefixed field.
//
// Spec: docs/purchase-commitment.md. No dependencies, no keys.
import crypto from 'node:crypto';

export const COMMITMENT_DOMAIN = 'agentpay-guard/purchase-commitment';
export const COMMITMENT_VERSION = 2; // version new mandates are issued at
export const SUPPORTED_COMMITMENT_VERSIONS = [1, 2];

const FIELDS_V1 = [
  'network', 'asset', 'merchant', 'method', 'origin', 'path',
  'sku', 'bodyHash', 'amountBoundStroops', 'expiryLedger',
];
const FIELDS_V2 = [
  'network', 'asset', 'merchant', 'method', 'origin', 'path', 'query',
  'sku', 'bodyHash', 'amountBoundStroops', 'expiryLedger',
];
const FIELDS_BY_VERSION = { 1: FIELDS_V1, 2: FIELDS_V2 };

// --- canonical query string (v2) ----------------------------------------
// Rules (docs/purchase-commitment.md):
//   * input: raw string (leading '?' optional), URLSearchParams, array of
//     [key, value] pairs, or a plain object (values may be arrays).
//   * pairs split on '&'; empty segments dropped; segment without '='
//     means value ''.
//   * keys/values percent-decoded ('+' = space, form-urlencoded) then
//     re-encoded encodeURIComponent-style (space -> %20, never '+'), so
//     '?a=%20b', '?a=+b', '?a= b' canonicalize identically while a
//     literal '+' ('%2B') stays distinct.
//   * stable sort by decoded key: duplicate keys keep original relative
//     order, so '?a=1&a=2' != '?a=2&a=1' but '?b=2&a=1' == '?a=1&b=2'.
//   * empty / missing query canonicalizes to ''.
function decodeComponent(s) {
  try {
    return decodeURIComponent(String(s).replace(/\+/g, ' '));
  } catch {
    throw new TypeError(`purchase commitment: malformed percent-encoding in query component "${s}"`);
  }
}

export function canonicalizeQuery(query) {
  if (query == null || query === '') return '';
  let pairs;
  if (typeof query === 'string') {
    const raw = query.startsWith('?') ? query.slice(1) : query;
    if (raw.includes('#')) {
      throw new TypeError('purchase commitment: query must not contain a fragment (#)');
    }
    if (raw === '') return '';
    pairs = raw.split('&').filter((seg) => seg !== '').map((seg) => {
      const eq = seg.indexOf('=');
      return eq === -1
        ? [decodeComponent(seg), '']
        : [decodeComponent(seg.slice(0, eq)), decodeComponent(seg.slice(eq + 1))];
    });
  } else if (query instanceof URLSearchParams) {
    pairs = [...query.entries()];
  } else if (Array.isArray(query)) {
    pairs = query.map((p) => {
      if (!Array.isArray(p) || p.length !== 2) {
        throw new TypeError('purchase commitment: query pairs must be [key, value] arrays');
      }
      return [String(p[0]), String(p[1])];
    });
  } else if (typeof query === 'object') {
    pairs = [];
    for (const [k, v] of Object.entries(query)) {
      if (Array.isArray(v)) for (const item of v) pairs.push([k, String(item)]);
      else pairs.push([k, String(v)]);
    }
  } else {
    throw new TypeError('purchase commitment: query must be a string, URLSearchParams, pair array or object');
  }
  const sorted = pairs
    .map((pair, i) => [pair, i])
    .sort((a, b) => (a[0][0] < b[0][0] ? -1 : a[0][0] > b[0][0] ? 1 : a[1] - b[1]))
    .map(([pair]) => pair);
  return sorted
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
}

function descriptorVersion(d) {
  if (d.version != null) {
    const v = Number(d.version);
    if (!SUPPORTED_COMMITMENT_VERSIONS.includes(v)) {
      throw new TypeError(`purchase commitment: unsupported version "${d.version}"`);
    }
    return v;
  }
  // Backward compat: pre-v2 descriptors carry neither version nor query
  // and must keep hashing exactly as the mandates registered on-chain.
  return d.query !== undefined ? 2 : 1;
}

function assertWellFormedString(value, field) {
  const str = String(value);
  const wellFormed = typeof str.isWellFormed === 'function'
    ? str.isWellFormed()
    : !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(str);
  if (!wellFormed) {
    throw new TypeError(`purchase commitment: field "${field}" contains an unpaired UTF-16 surrogate`);
  }
  return str;
}

function normalize(descriptor = {}) {
  const d = { ...descriptor };
  const version = descriptorVersion(d);
  if (d.body != null && !d.bodyHash) {
    const bodyStr = assertWellFormedString(d.body, 'body');
    d.bodyHash = crypto.createHash('sha256').update(bodyStr, 'utf8').digest('hex');
  }
  delete d.body;
  if (typeof d.path === 'string' && d.path.includes('?')) {
    const idx = d.path.indexOf('?');
    const p = d.path.slice(0, idx);
    const q = d.path.slice(idx + 1);
    if (version === 1) {
      throw new TypeError('purchase commitment: v1 descriptor path must not contain a query string (use version 2)');
    }
    if (d.query !== undefined && canonicalizeQuery(d.query) !== canonicalizeQuery(q)) {
      throw new TypeError('purchase commitment: query field and path query disagree');
    }
    d.path = p;
    d.query = q;
  }
  const out = { version };
  for (const f of FIELDS_BY_VERSION[version]) {
    let v = d[f];
    if (v == null || v === '') {
      if (f === 'sku' || f === 'bodyHash' || f === 'query') v = '';
      else throw new TypeError(`purchase commitment: missing field "${f}"`);
    }
    out[f] = f === 'query' ? canonicalizeQuery(v) : assertWellFormedString(v, f);
  }
  if (!out.sku && !out.bodyHash) {
    throw new TypeError('purchase commitment: sku or bodyHash is required');
  }
  out.method = out.method.toUpperCase();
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

/** Normalized descriptor (version + canonical fields) actually hashed. */
export function normalizePurchaseDescriptor(descriptor) {
  return normalize(descriptor);
}

/** Canonical serialization (string) of a purchase descriptor. */
export function serializePurchaseCommitment(descriptor) {
  const d = normalize(descriptor);
  const lines = [`${COMMITMENT_DOMAIN}`, `version=${d.version}`];
  for (const f of FIELDS_BY_VERSION[d.version]) {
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
 * amountStroops is given) that the actual price is within the bound.
 * Works for v1 and v2 descriptors.
 * Returns { ok, commitmentHash, version, reasons[] }.
 */
export function verifyPurchaseCommitment(descriptor, expectedHashHex, options = {}) {
  const reasons = [];
  let commitmentHash = null;
  let version = null;
  try {
    version = normalize(descriptor).version;
    commitmentHash = computePurchaseCommitment(descriptor);
  } catch (e) {
    return { ok: false, commitmentHash: null, version, reasons: [String(e?.message || e)] };
  }
  if (commitmentHash !== String(expectedHashHex).toLowerCase()) {
    reasons.push('commitment hash mismatch: purchase differs from the buyer-mandated purchase');
  }
  if ('amountStroops' in options) {
    const { amountStroops } = options;
    const integer = typeof amountStroops === 'bigint' || Number.isSafeInteger(amountStroops) ||
      (typeof amountStroops === 'string' && /^\d+$/.test(amountStroops));
    if (!integer || BigInt(amountStroops) <= 0n) {
      reasons.push('amountStroops must be a positive integer in stroops');
    } else if (BigInt(amountStroops) > BigInt(descriptor.amountBoundStroops)) {
      reasons.push(`amount ${amountStroops} exceeds committed bound ${descriptor.amountBoundStroops}`);
    }
  }
  return { ok: reasons.length === 0, commitmentHash, version, reasons };
}

// Match the URL parser for Unicode paths. Keep ASCII and embedded query
// strings unchanged. Stored descriptors are still hashed exactly as provided.
export function purchasePathname(origin, path) {
  const pathname = typeof path === 'string' ? path.split('?', 1)[0] : '';
  if (!/[^\x00-\x7f]/.test(pathname)) return path;
  const url = new URL(origin);
  url.pathname = assertWellFormedString(pathname, 'path');
  return url.pathname + path.slice(pathname.length);
}

/**
 * The demo purchase: premium market signal from the demo merchant.
 * New mandates are issued at commitment v2 (canonical query bound, ''
 * for this endpoint).
 */
export function premiumSignalCommitment({
  merchant, asset, amountBoundStroops, expiryLedger,
  network = 'stellar:testnet',
  origin = 'http://127.0.0.1:4020',
  path = '/api/merchant/data',
  query = '',
  sku = 'premium-market-signal',
  method = 'GET',
} = {}) {
  return {
    version: COMMITMENT_VERSION,
    network, asset, merchant, method, origin, path: purchasePathname(origin, path), query, sku,
    bodyHash: '', amountBoundStroops: String(amountBoundStroops),
    expiryLedger: String(expiryLedger),
  };
}

/**
 * Refuse to pay unless the caller supplies the order and the hash the buyer approved.
 * A missing value must never be treated as "nothing to check".
 * `allowUnapprovedOrder: true` is an explicit opt-out for payments that rely on the vault's on-chain check alone.
 */
export function assertApprovedOrderSupplied({ commitment, approvedCommitmentHash, allowUnapprovedOrder = false }) {
  if (allowUnapprovedOrder === true && !commitment && !approvedCommitmentHash) return;
  if (!commitment || !approvedCommitmentHash) {
    const missing = [!commitment && 'commitment', !approvedCommitmentHash && 'approvedCommitmentHash'].filter(Boolean);
    throw new Error(`Pre-sign MandateMissing: ${missing.join(' and ')} required. Nothing was signed.`);
  }
  if (!/^[0-9a-f]{64}$/.test(approvedCommitmentHash)) {
    throw new TypeError('Pre-sign MandateMissing: approvedCommitmentHash must be 64 lowercase hex characters. Nothing was signed.');
  }
}
