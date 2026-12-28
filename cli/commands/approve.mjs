import { randomBytes } from 'node:crypto';
import { closeSync, lstatSync, openSync, unlinkSync } from 'node:fs';
import { StrKey } from '@stellar/stellar-sdk';
import { computePurchaseCommitment } from '../../sdk/purchase-commitment.mjs';
import { parseExactStroops } from '../../src/contract.mjs';
import { CliError, refused, uncertain, usage as usageError } from '../lib/errors.mjs';
import { currentLedger } from '../lib/ledger.mjs';
import {
  buildDescriptor, hasSeed, hiddenText, NETWORK, requestParts, SCHEMA, selectOffer, validStroops, writeOrder,
} from '../lib/order.mjs';
import { formatUnits, readQuote } from '../lib/quote.mjs';

export const summary = 'Approve a quoted purchase on Stellar Testnet and save the order.';
export const usage = `stellar agentpay approve <url> --vault <C...> --source <owner> --sku <item>
  [--max-price <amount>] [--max-total <amount>] [--expires-in <ledgers>]
  [--out <file>] [--force] [--dry-run]

Use the first matching offer for the vault token. Amounts have up to 7 decimals.
The price limit defaults to the quote. The total defaults to the price limit.
The mandate lasts 17280 ledgers by default. Use --force to replace order.json
or the file set by --out. A dry run previews the order without saving or signing.`;
export const options = {
  vault: { type: 'string' }, source: { type: 'string' }, sku: { type: 'string' },
  'max-price': { type: 'string' }, 'max-total': { type: 'string' }, 'expires-in': { type: 'string' },
  out: { type: 'string' }, force: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
};

function limit(values, name) {
  if (values[name] === undefined) return null;
  const amount = parseExactStroops(values[name])?.toString();
  if (!validStroops(amount)) throw usageError(`--${name} needs a positive amount with up to 7 decimals.`);
  return amount;
}

function checkDestination(file, force) {
  let stat;
  try {
    stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) { // Find a bad name or folder now, before the approval goes on chain.
      closeSync(openSync(file, 'wx'));
      unlinkSync(file);
    }
  } catch { throw new CliError('Cannot create the file for --out. Check its name, folder and write permissions.'); }
  if (stat && !stat.isFile()) throw new CliError('Use a regular file for --out.');
  if (stat && !force) throw new CliError('Order file already exists. Choose another file or use --force.');
}

export async function run({ values, positionals, io }) {
  const { vault, source, sku, out = 'order.json', force, 'dry-run': dryRun = false } = values;
  if (positionals.length !== 1 || !StrKey.isValidContract(vault) || !source?.trim() || !sku?.trim() ||
      !out.trim() || hiddenText(out) || [source, sku, out].some(hasSeed)) {
    throw usageError('Provide one URL, --vault <C...>, --source <owner> and --sku <item>.');
  }
  const [url] = positionals;
  requestParts(url);
  const ledgers = values['expires-in'] ?? '17280';
  if (!/^[1-9]\d{0,9}$/.test(ledgers) || Number(ledgers) < 12 || Number(ledgers) >= 0xffff_ffff) {
    throw usageError('--expires-in needs a number of ledgers. 12 ledgers last about a minute.');
  }
  const price = limit(values, 'max-price');
  const total = limit(values, 'max-total');
  if (!dryRun) checkDestination(out, force);

  const quote = await readQuote(url, { fetchImpl: io.fetchImpl });
  const state = await io.stellar.invoke({ contractId: vault, source, fn: 'get_state', args: {}, readOnly: true });
  if (!StrKey.isValidContract(state?.token)) throw new CliError('Could not read the vault token.');
  if (state.invoice_only !== true) {
    throw refused('This vault also pays without an invoice, so an approval would not limit the agent to this item.', {
      hint: 'Create a vault with stellar agentpay vault create, or turn on invoice-only mode.',
    });
  }
  const pick = (candidate) => {
    const { offer, reasons } = selectOffer(candidate, {
      asset: state.token, amountBoundStroops: price, maxTotalStroops: total, now: io.now,
    });
    if (!offer) throw refused(reasons.join(' '), { code: 'MandateMismatch' });
    return offer;
  };
  const offer = pick(quote);
  const expiryLedger = await currentLedger(io.fetchImpl) + Number(ledgers);
  if (expiryLedger > 0xffff_ffff) throw usageError('--expires-in would exceed the ledger limit.');
  const amountBoundStroops = price ?? offer.amount;
  const maxTotalStroops = total ?? amountBoundStroops;
  const descriptor = buildDescriptor({ url, offer, sku, amountBoundStroops, expiryLedger });
  const purposeHash = computePurchaseCommitment(descriptor);
  const draft = {
    schema: SCHEMA, network: NETWORK, vault, descriptor, purposeHash, maxTotalStroops, protocol: quote.protocol,
  };
  const { origin, path, query, asset, merchant } = descriptor;
  const preview = [
    `Testnet purchase  ${sku} (${quote.protocol})`,
    `GET ${origin}${path}${query ? '?' + query : ''}`,
    `Vault  ${vault}`, `Merchant  ${merchant}`, `Asset  ${asset}`,
    `Price  ${formatUnits(offer.amount)}   Max price  ${formatUnits(amountBoundStroops)}   Max total  ${formatUnits(maxTotalStroops)}`,
    `Expiry ledger  ${expiryLedger}`, `Purpose hash  ${purposeHash}`,
  ];
  // The ledger read may have outlasted one price. Keep the same merchant and price.
  pick({ ...quote, offers: quote.offers.filter(o => o.payTo === merchant && o.amount === offer.amount) });
  if (dryRun) return { data: { ...draft, dryRun }, text: [...preview, 'Dry run. No mandate or file created.'] };

  for (const line of preview) io.note(line);
  const id = await io.stellar.invoke({
    contractId: vault, source, fn: 'register_mandate',
    args: {
      merchant, purpose_hash: purposeHash, max_amount: maxTotalStroops,
      expiry_ledger: expiryLedger, nonce: randomBytes(8).readBigUInt64BE().toString(),
    },
  });
  if (typeof id !== 'string' || !/^[a-f0-9]{64}$/i.test(id)) {
    throw uncertain('Missing or invalid mandate ID.', { hint: 'Check the vault before approving again.' });
  }
  const order = { ...draft, mandateId: id.toLowerCase() };
  try { writeOrder(out, order, { force }); }
  catch {
    throw new CliError(`Mandate ${order.mandateId} registered, but the order file could not be saved.`, {
      hint: `Save this JSON in a new file. Do not approve again.\n${JSON.stringify(order)}`,
    });
  }
  return {
    data: { ...order, dryRun, orderFile: out },
    text: [`Approved ${sku} on Testnet.`, `Mandate ID  ${order.mandateId}`, `Order file  ${out}`],
  };
}
