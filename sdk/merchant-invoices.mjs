// Lets a shop turn an approved order into a vault invoice without manual steps.
// The shop looks the product up in its own catalog. It never takes the product or price from the buyer.
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Contract, StrKey, xdr } from '@stellar/stellar-sdk';
import { RPC_URL, latestLedger, parseExactStroops, readInvoice, registerInvoice } from '../src/contract.mjs';
import { withInvoiceFeePayer } from '../x402/fee-payer.mjs';
import { canonicalizeQuery, computePurchaseCommitment } from './purchase-commitment.mjs';

export const INVOICE_PATH = '/.well-known/agentpay-guard/invoice';
export const VAULT_WASM_SHA256 = '11843f097042ea78de56fba3d76a2b0386a3bdf4687e67fa37636184c0712aba';

const MAX_WAITING = 8;
const MAX_REMEMBERED = 1_000;
const hex32 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const refuse = code => ({ ok: false, code });

/**
 * True when the contract runs the published vault code on Testnet, which has no upgrade function.
 * Check this before a merchant signs for a vault named by a buyer: another contract could
 * use the merchant's signature for a nested token transfer.
 */
export async function isGuardVault(vault, fetchImpl = fetch) {
  const key = new Contract(vault).getFootprint().toXDR('base64');
  const res = await fetchImpl(RPC_URL, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getLedgerEntries', params: { keys: [key] } }),
  });
  if (!res.ok) throw new Error(`Testnet RPC returned HTTP ${res.status}.`);
  const { result, error } = await res.json();
  if (error || !Array.isArray(result?.entries)) throw new Error('Testnet RPC did not return the contract entry.');
  if (!result.entries.length) return false;
  const { executable } = xdr.LedgerEntryData.fromXDR(result.entries[0].xdr, 'base64').contractData.val.instance;
  return executable.type === 'contractExecutableWasm'
    && Buffer.from(executable.wasmHash.value).toString('hex') === VAULT_WASM_SHA256;
}

function page(url) {
  const { origin, pathname, search, protocol, username, password } = new URL(url);
  if (!/^https?:$/.test(protocol) || username || password) throw new TypeError('Use an HTTP(S) URL without credentials.');
  return { origin, path: pathname, query: canonicalizeQuery(search) };
}
const pageKey = ({ origin, path, query }) => JSON.stringify([origin, path, query]);

function validRequest(r) {
  return StrKey.isValidContract(r?.vault) && hex32(r.mandateId) && typeof r.url === 'string'
    && /^[1-9]\d{0,38}$/.test(r.amountBoundStroops) && typeof r.amountBoundStroops === 'string'
    && BigInt(r.amountBoundStroops) < 2n ** 127n
    && /^[1-9]\d{0,9}$/.test(r.expiryLedger) && typeof r.expiryLedger === 'string' && Number(r.expiryLedger) <= 0xffff_ffff;
}

const live = { isGuardVault, latestLedger, readInvoice, registerInvoice };

/**
 * @param {object} opts
 * @param {Keypair} opts.merchantKeypair signs invoices and pays their network fees
 * @param {Array<{url: string, sku: string, price: string, asset: string}>} opts.catalog what the shop sells at each URL
 * @param {number} [opts.lifetimeLedgers] default 720, about an hour
 */
export function createInvoiceDesk({ merchantKeypair, catalog, lifetimeLedgers = 720 }, api = live) {
  const merchant = merchantKeypair.publicKey();
  const items = new Map(catalog.map(({ url, sku, price, asset }) => {
    const at = page(url), amount = parseExactStroops(price);
    if (!amount || amount >= 2n ** 127n) throw new TypeError(`Set a positive price with up to 7 decimals for ${url}.`);
    return [pageKey(at), { at, sku, price, asset, amount }];
  }));
  const open = new Map();
  let waiting = 0;

  async function register(request, item, turn) {
    turn.maxTime = 0;
    const { vault, mandateId, amountBoundStroops, expiryLedger } = request;
    const key = JSON.stringify([vault, mandateId, amountBoundStroops, expiryLedger, pageKey(item.at)]);
    const now = await api.latestLedger();
    const end = Math.min(now + lifetimeLedgers, Number(expiryLedger));
    const previous = open.get(key);
    // A repeated request gets the same invoice until it is paid, cancelled or about to expire.
    // Near the end of the approval a new invoice would not last any longer.
    if (previous && (previous.expiryLedger > now + 60 || (previous.expiryLedger >= end && end > now))) {
      let saved = null;
      for (let left = 4; !saved && left; left--) {
        saved = await api.readInvoice(vault, merchant, previous.invoiceId);
        if (!saved && left > 1) await sleep(api.retryMs ?? 2_000); // Another RPC node may not have caught up yet.
      }
      if (!saved) throw new Error('Testnet did not return an invoice that was already registered.');
      if (!saved.used && !saved.cancelled) return previous;
    }
    if (end <= now + 1) return refuse('MandateExpired');
    open.delete(key);
    if (!await api.isGuardVault(vault)) return refuse('UnknownVault');
    const purposeHashHex = computePurchaseCommitment({
      version: 2, network: 'stellar:testnet', asset: item.asset, merchant, method: 'GET', ...item.at,
      sku: item.sku, bodyHash: '', amountBoundStroops, expiryLedger,
    });
    // A custom registration may lose its reply without reporting the transaction's time bound.
    const nonce = randomBytes(8).readBigUInt64BE();
    turn.maxTime = undefined;
    const result = await api.registerInvoice({
      contractId: vault, merchantKeypair, amount: item.price, purposeHashHex, expiryLedger: end, nonce, mandateId,
      onPending(maxTime) { turn.maxTime = maxTime; },
    });
    if (!result.ok) return refuse(result.error);
    const invoice = { ok: true, invoiceId: result.invoiceId, sku: item.sku, amountStroops: String(item.amount), expiryLedger: end };
    if (open.size >= MAX_REMEMBERED) open.delete(open.keys().next().value);
    open.set(key, invoice);
    return invoice;
  }

  return {
    path: INVOICE_PATH,
    /** Resolves to { ok: true, invoiceId, ... } or { ok: false, code }. Rejects when Testnet gives no clear answer. */
    async issue(request) {
      if (!validRequest(request)) return refuse('InvalidRequest');
      let item;
      try { item = items.get(pageKey(page(request.url))); } catch { return refuse('InvalidRequest'); }
      if (!item) return refuse('UnknownProduct');
      if (item.amount > BigInt(request.amountBoundStroops)) return refuse('QuoteAmountExceeded');
      if (waiting >= MAX_WAITING) return refuse('Busy');
      waiting++;
      try {
        return await withInvoiceFeePayer('stellar:testnet', merchant, turn => register(request, item, turn));
      } finally { waiting--; }
    },
  };
}
