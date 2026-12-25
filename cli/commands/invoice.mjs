import { randomBytes } from 'node:crypto';
import { basename } from 'node:path';
import { computePurchaseCommitment } from '../../sdk/purchase-commitment.mjs';
import { isGuardVault } from '../../sdk/merchant-invoices.mjs';
import { parseExactStroops } from '../../src/contract.mjs';
import { CliError, refused, uncertain, usage as usageError } from '../lib/errors.mjs';
import { currentLedger } from '../lib/ledger.mjs';
import { buildDescriptor, hasSeed, hiddenText, readOrder, validStroops } from '../lib/order.mjs';

export const summary = 'Register a merchant invoice for an approved Testnet order.';
export const usage = `stellar agentpay invoice --order <file> --source <shop> --amount <amount>
  [--sku <item>] [--url <url>] [--expires-in <ledgers>]

Use the shop's Stellar CLI identity and a price with up to 7 decimals.
Set --sku and --url to the item sold. Both default to the order values.
The invoice lasts 720 ledgers by default and expires no later than the order.`;
export const options = {
  order: { type: 'string' }, source: { type: 'string' }, amount: { type: 'string' },
  sku: { type: 'string' }, url: { type: 'string' }, 'expires-in': { type: 'string' },
};

function purchaseUrl({ origin, path, query }) {
  return origin + path + (query ? '?' + query : '');
}

function shellArg(value) {
  if (/^[a-zA-Z0-9_./:-]+$/.test(value)) return value;
  const escaped = process.platform === 'win32'
    ? value.replace(/['\u2018-\u201b]/g, '$&$&')
    : value.replaceAll("'", `'"'"'`);
  return `'${escaped}'`;
}

export async function run({ values, positionals, io }) {
  const { order: file, source, amount, 'expires-in': ledgers = '720' } = values;
  if (positionals.length || !file?.trim() || !source?.trim() || [file, source].some(hasSeed) || hiddenText(file)) {
    throw usageError('Use invoice --order <file> --source <shop> --amount <amount>.');
  }
  const amountStroops = parseExactStroops(amount)?.toString();
  if (!validStroops(amountStroops)) throw usageError('--amount needs a positive price with up to 7 decimals.');
  if (!/^[1-9]\d{0,9}$/.test(ledgers) || Number(ledgers) > 0xffff_ffff || ledgers === '1') {
    throw usageError('--expires-in needs at least 2 ledgers.');
  }

  const { vault, mandateId, descriptor: approved, maxTotalStroops } = await readOrder(file);
  if (BigInt(amountStroops) > BigInt(approved.amountBoundStroops)) {
    throw refused('Invoice amount exceeds the approved price.', { code: 'QuoteAmountExceeded' });
  }
  if (BigInt(amountStroops) > BigInt(maxTotalStroops)) {
    throw refused('Invoice amount exceeds the approved total.', { code: 'MandateExceeded' });
  }
  // The commitment binds the approved limits. The invoice has its own price and expiry.
  const item = buildDescriptor({
    url: values.url ?? purchaseUrl(approved), sku: values.sku ?? approved.sku,
    offer: { network: approved.network, asset: approved.asset, payTo: approved.merchant },
    amountBoundStroops: approved.amountBoundStroops, expiryLedger: approved.expiryLedger,
  });
  const purposeHash = computePurchaseCommitment(item);
  const merchant = await io.stellar.publicKey(source);
  if (merchant !== item.merchant) {
    throw refused('The shop identity does not match the order merchant.', { code: 'MandateMismatch' });
  }
  // The buyer chose this contract and the shop is about to sign for it.
  const trusted = await isGuardVault(vault, io.fetchImpl).catch(() => {
    throw new CliError('Could not read the vault code from Testnet. Nothing was signed.');
  });
  if (!trusted) {
    throw refused('The order names a contract that does not run the published vault code. Nothing was signed.', { code: 'UnknownVault' });
  }
  const latest = await currentLedger(io.fetchImpl);
  const expiryLedger = Math.min(latest + Number(ledgers), Number(item.expiryLedger));
  if (expiryLedger <= latest + 1) { // The next ledger is the earliest that can include it.
    throw refused('The order has no time left for a new invoice.', { code: 'MandateExpired' });
  }

  const id = await io.stellar.invoke({
    contractId: vault, source, fn: 'register_invoice',
    args: {
      merchant, amount: amountStroops, purpose_hash: purposeHash, expiry_ledger: expiryLedger,
      nonce: randomBytes(8).readBigUInt64BE().toString(), mandate_id: mandateId,
    },
  });
  if (typeof id !== 'string' || !/^[a-f0-9]{64}$/i.test(id)) {
    throw uncertain('Missing or invalid invoice ID.', { hint: 'Check the vault before registering another invoice.' });
  }
  const invoiceId = id.toLowerCase();
  const name = basename(file);
  const orderArg = shellArg(name.startsWith('-') ? './' + name : name);
  const payCommand = `stellar agentpay pay ${shellArg(purchaseUrl(item))} --order ${orderArg} --invoice ${invoiceId} --source agent`;
  return {
    data: { invoiceId, vault, mandateId, purposeHash, amountStroops, expiryLedger, payCommand },
    text: [
      `Invoice ID  ${invoiceId}`, `Expires at Testnet ledger ${expiryLedger}.`,
      'For the buyer, run this in the order folder. Replace "agent" with the agent identity.', payCommand,
    ],
  };
}
