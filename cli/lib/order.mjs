import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { StrKey } from '@stellar/stellar-sdk/base';
import {
  canonicalizeQuery, computePurchaseCommitment, normalizePurchaseDescriptor,
} from '../../sdk/purchase-commitment.mjs';
import { assertValidRfc3339 } from '../../sdk/mpp-wire.mjs';
import { CliError, refused, usage } from './errors.mjs';
import { vaultSchemeReason } from './quote.mjs';

export const SCHEMA = 'agentpay-guard/order/1';
export const NETWORK = 'stellar:testnet';
export const hasSeed = (value) => /S[A-Z2-7]{55}/i.test(value);
export const hiddenText = (value) => /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value);
export const validStroops = (value) => typeof value === 'string' && /^\d{1,39}$/.test(value)
  && BigInt(value) > 0n && BigInt(value) < 2n ** 127n;
const hex32 = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const merchantAddress = (value) => typeof value === 'string'
  && (StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value));
const mismatch = (message) => refused(message, { code: 'MandateMismatch' });

export function requestParts(url) {
  try {
    const target = new URL(url);
    if (['https:', 'http:'].includes(target.protocol) && !target.username && !target.password && !hasSeed(url)) {
      const query = canonicalizeQuery(target.search);
      if (!hasSeed(query)) return { origin: target.origin, path: target.pathname, query };
    }
  } catch { /* Keep credentials and malformed query values out of errors. */ }
  throw usage('Use an HTTP(S) URL with a valid query and no credentials.');
}

export function buildDescriptor({ url, offer, sku, amountBoundStroops, expiryLedger }) {
  const parts = requestParts(url);
  if (offer?.network !== NETWORK || !StrKey.isValidContract(offer.asset) || !merchantAddress(offer.payTo)) {
    throw mismatch('Expected a Stellar Testnet offer with a token contract and a merchant address.');
  }
  if (typeof sku !== 'string' || !sku.trim() || !sku.isWellFormed() || hiddenText(sku) || hasSeed(sku)) {
    throw usage('Enter a non-empty SKU without control characters or secret keys.');
  }
  if (!validStroops(String(amountBoundStroops)) ||
      (typeof amountBoundStroops === 'number' && !Number.isSafeInteger(amountBoundStroops)) ||
      !/^[1-9]\d{0,9}$/.test(expiryLedger) || Number(expiryLedger) > 0xffff_ffff) {
    throw usage('Expected a positive price in stroops and a valid expiry ledger.');
  }
  return normalizePurchaseDescriptor({
    version: 2, network: NETWORK, asset: offer.asset, merchant: offer.payTo, method: 'GET',
    ...parts, sku, bodyHash: '', amountBoundStroops, expiryLedger,
  });
}

function validateOrder(order) {
  if (order?.schema !== SCHEMA) throw mismatch('Unknown or missing order schema.');
  if (order.network !== NETWORK) throw mismatch('Order network must be stellar:testnet.');
  if (!StrKey.isValidContract(order.vault)) throw mismatch('Missing or invalid vault contract ID.');
  if (!hex32(order.mandateId)) throw mismatch('Missing or invalid mandate ID.');
  if (!hex32(order.purposeHash)) throw mismatch('Missing or invalid purpose hash.');
  if (!validStroops(order.maxTotalStroops)) throw mismatch('Missing or invalid order total in stroops.');
  if (!['x402', 'mpp'].includes(order.protocol)) throw mismatch('Expected x402 or MPP in the order.');
  if (!order.descriptor || Object.keys(order).length !== 8) throw mismatch('Missing or unexpected order fields.');
  const d = order.descriptor;
  let expected;
  try {
    expected = buildDescriptor({
      url: d.origin + d.path + (d.query ? '?' + d.query : ''),
      offer: { network: d.network, asset: d.asset, payTo: d.merchant },
      sku: d.sku, amountBoundStroops: d.amountBoundStroops, expiryLedger: d.expiryLedger,
    });
  } catch {
    throw mismatch('Invalid v2 purchase descriptor.');
  }
  if (!isDeepStrictEqual(d, expected)) throw mismatch('Expected a complete canonical v2 GET descriptor.');
  if (computePurchaseCommitment(d) !== order.purposeHash) {
    throw mismatch('Order purpose hash does not match the purchase descriptor.');
  }
  return order;
}

export function writeOrder(file, order, { force = false } = {}) {
  const json = JSON.stringify(validateOrder(order), null, 2) + '\n';
  let pending;
  try {
    if (force !== true) return writeFileSync(file, json, { flag: 'wx', mode: 0o600 });
    const target = join(dirname(file), `.agentpay-${randomUUID()}.tmp`);
    const fd = openSync(target, 'wx', 0o600);
    pending = target;
    try { writeFileSync(fd, json); } finally { closeSync(fd); }
    renameSync(target, file);
  } catch (err) {
    if (pending) try { unlinkSync(pending); } catch { /* Preserve the write error. */ }
    throw new CliError(err.code === 'EEXIST'
      ? 'Order file already exists. Choose another file or use --force.'
      : 'Could not write the order file.');
  }
}

export function readOrder(file) {
  let json;
  try { json = readFileSync(file, 'utf8'); }
  catch { throw new CliError('Could not read the order file. Check --order.'); }
  let order;
  try { order = JSON.parse(json); }
  catch { throw mismatch('The order file is not valid JSON.'); }
  return validateOrder(order);
}

export function urlDifferences(descriptor, url) {
  let parts;
  try { parts = requestParts(url); }
  catch { return ['Invalid URL or query, or credentials in URL.']; }
  return Object.keys(parts).filter((key) => parts[key] !== descriptor[key])
    .map((key) => `URL ${key} differs from the approved order.`);
}

export function expiryTime(value) {
  if (value == null) return null;
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return NaN;
  // Ambiguous 11- and 12-digit values can be expired millisecond timestamps.
  if (/^\d{1,10}$/.test(value)) return Number(value) * 1000;
  if (/^\d{13}$/.test(value)) return Number(value);
  // Date.parse would read February 30 as March 2.
  try { assertValidRfc3339(value, 'Quote expiry'); } catch { return NaN; }
  return Date.parse(value);
}

export function selectOffer(quote, { asset, merchant, amountBoundStroops, maxTotalStroops, amount = null, now = Date.now }) {
  if (!['x402', 'mpp'].includes(quote?.protocol) || !Array.isArray(quote.offers) ||
      (quote.status !== undefined && quote.status !== 402)) {
    return { offer: null, reasons: ['Expected an HTTP 402 x402 or MPP quote.'] };
  }
  let closest, distance;
  for (const offer of quote.offers) {
    const issues = [];
    if (offer?.network !== NETWORK) issues.push('The network must be stellar:testnet.');
    if (offer?.asset !== asset) issues.push('The asset does not match the expected token.');
    if (!merchantAddress(offer?.payTo) || (merchant && offer.payTo !== merchant)) {
      issues.push('The merchant (payTo) is invalid or different.');
    }
    const schemeReason = vaultSchemeReason(quote.protocol, offer?.scheme);
    if (schemeReason) issues.push(schemeReason);
    else if (offer?.vaultPayable === false) issues.push(offer.vaultReason
      ?? 'A vault can only pay an x402 v2 or MPP offer whose shop sponsors the network fee.');
    if (!validStroops(offer?.amount)) issues.push('The quoted amount must be positive integer stroops.');
    else {
      if (amount !== null && offer.amount !== amount) issues.push('The quoted amount differs from the invoice.');
      for (const [name, limit] of [['max-price', amountBoundStroops], ['max-total', maxTotalStroops]]) {
        if (limit && BigInt(offer.amount) > BigInt(limit)) {
          issues.push(`Price ${offer.amount} stroops exceeds --${name} (${limit} stroops).`);
        }
      }
    }
    if (offer?.expires != null && !(expiryTime(offer.expires) > now())) issues.push('Quote expiry is invalid or has passed.');
    if (!issues.length) return { offer, reasons: [] };
    // An offer in the approved token explains the refusal better than one in another token.
    const far = issues.length + (offer?.asset === asset ? 0 : 1);
    if (!closest || far < distance) [closest, distance] = [issues, far];
  }
  return { offer: null, reasons: closest ?? ['The quote has no offers.'] };
}

export function checkOrder(order, { url, quote, amount, now }) {
  try { validateOrder(order); }
  catch (err) { return { ok: false, reasons: [err.message], offer: null }; }
  const d = order.descriptor;
  const reasons = urlDifferences(d, url);
  if (quote?.url && quote.url !== url) {
    for (const reason of urlDifferences(d, quote.url)) if (!reasons.includes(reason)) reasons.push(reason);
  }
  if (quote?.protocol !== order.protocol) reasons.push('Payment protocol differs from the order.');
  const match = selectOffer(quote, { ...d, maxTotalStroops: order.maxTotalStroops, amount, now });
  reasons.push(...match.reasons);
  const ok = reasons.length === 0;
  return { ok, reasons, offer: ok ? match.offer : null };
}
