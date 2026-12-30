import { usage as usageError } from '../lib/errors.mjs';
import { formatUnits, readQuote } from '../lib/quote.mjs';

export const summary = 'Read an x402 or MPP quote without signing or paying.';
export const usage = `stellar agentpay quote <url>

Send a GET request without credentials. Redirects are not followed.
Use --json to see amounts in atomic units.`;
export const options = {};

const symbols = new Map([
  ['CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC', 'XLM'],
  ['CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA', 'USDC'],
]);

function price({ network, asset, amount }) {
  const units = `${amount} atomic units`;
  if (network !== 'stellar:testnet') return units;
  const symbol = symbols.get(asset);
  return symbol ? `${formatUnits(amount)} ${symbol} (${units})` : `${units} (${formatUnits(amount)} at 7 decimals)`;
}

export async function run({ positionals, io }) {
  if (positionals.length !== 1) throw usageError('Expected one URL. Run stellar agentpay quote --help for usage.');
  const data = await readQuote(positionals[0], { fetchImpl: io.fetchImpl });
  const text = [`HTTP ${data.status}  ${data.protocol}  No payment made.`];
  for (const [index, offer] of data.offers.entries()) {
    text.push(
      '', `Offer ${index + 1}  ${offer.scheme}  ${offer.network}`,
      `  Amount  ${price(offer)}`,
      `  Asset   ${offer.asset}`,
      `  Pay to  ${offer.payTo}`,
    );
    if (offer.description) text.push(`  Item    ${offer.description}`);
    if (offer.expires != null) text.push(`  Expires ${offer.expires}`);
    if (!offer.vaultPayable) text.push(`  Vault   ${offer.vaultReason}`);
  }
  if (data.skipped) text.push('', `Offers skipped because they could not be read: ${data.skipped}`);
  return { data, text: text.map(line => line.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')) };
}
