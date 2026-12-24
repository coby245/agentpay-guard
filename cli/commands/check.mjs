import { refused, usage as usageError } from '../lib/errors.mjs';
import { checkOrder, readOrder, requestParts, urlDifferences } from '../lib/order.mjs';
import { asksNoPayment, formatUnits, readQuote } from '../lib/quote.mjs';

export const summary = 'Compare a fresh quote with a saved order without signing.';
export const usage = `stellar agentpay check <url> --order <file>

Compare the URL, protocol, network, token, merchant and price with the order.
This checks the local file and the quote. It does not query the vault.`;
export const options = { order: { type: 'string' } };

export async function run({ values, positionals, io }) {
  if (positionals.length !== 1 || !values.order?.trim()) {
    throw usageError('Use stellar agentpay check <url> --order <file>.');
  }
  const [url] = positionals;
  requestParts(url); // A malformed URL is a usage error, not a mismatch.
  const order = readOrder(values.order);
  const mismatch = (reasons) => refused(reasons.join(' '), { code: 'MandateMismatch', details: { reasons } });
  const differences = urlDifferences(order.descriptor, url);
  if (differences.length) throw mismatch(differences);
  let quote;
  try { quote = await readQuote(url, { fetchImpl: io.fetchImpl, protocol: order.protocol }); }
  catch (error) {
    if (asksNoPayment(error)) throw mismatch([error.message]);
    throw error;
  }
  const { ok, offer, reasons } = checkOrder(order, { url, quote, now: io.now });
  if (!ok) throw mismatch(reasons);
  const { sku, amountBoundStroops } = order.descriptor;
  return {
    data: { matches: true, mandateId: order.mandateId, sku, protocol: quote.protocol, offer },
    text: [
      `Quote matches the order for ${sku} (${quote.protocol}, Testnet).`,
      `Price  ${formatUnits(offer.amount)}   Max price  ${formatUnits(amountBoundStroops)}`,
      `Asset  ${offer.asset}`, `Merchant  ${offer.payTo}`, 'No payment made.',
    ],
  };
}
