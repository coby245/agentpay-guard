import { StrKey } from '@stellar/stellar-sdk/base';
import { deserializeMppChallenge, serializeMppChallenge } from '../../sdk/mpp-wire.mjs';
import { classifySorobanContractError } from '../../sdk/problem-details.mjs';
import { CliError, redactSecrets, refused, uncertain, usage as usageError } from '../lib/errors.mjs';
import { currentLedger } from '../lib/ledger.mjs';
import { checkOrder, hasSeed, NETWORK, readOrder, urlDifferences } from '../lib/order.mjs';
import { readQuote } from '../lib/quote.mjs';

export const summary = 'Pay an approved Testnet invoice from the vault.';
export const usage = `stellar agentpay pay <url> --order <file> --invoice <64 hex> --source <agent>

Check the quote and registered invoice before reading the agent key.
Use a Stellar CLI identity with an exportable key. If the result is
unclear, check the Testnet ledger. Do not pay again.`;
export const options = {
  order: { type: 'string' }, invoice: { type: 'string' }, source: { type: 'string' },
};

const hex32 = value => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
const explorer = hash => 'https://stellar.expert/explorer/testnet/tx/' + hash;
const mismatch = reasons => refused(reasons.join(' '), { code: 'MandateMismatch', details: { reasons } });

// Both vault clients expect the original HTTP challenge in a header.
function challengeHeaders(quote, offer, headers, body) {
  if (quote.protocol === 'mpp') {
    const header = body ? serializeMppChallenge(body) : headers.get('www-authenticate');
    const challenge = deserializeMppChallenge(header, { preferredMethod: 'stellar', preferredIntent: 'charge' });
    if (challenge.request.methodDetails?.feePayer !== true) {
      throw refused('The vault needs a merchant-sponsored MPP charge.');
    }
    return { 'WWW-Authenticate': header };
  }
  const encoded = headers.get('payment-required') ?? headers.get('x-payment-required');
  const doc = encoded ? JSON.parse(Buffer.from(encoded, 'base64').toString()) : body;
  const selected = doc.accepts?.[quote.offers.indexOf(offer)];
  if (doc.x402Version !== 2 || typeof selected?.amount !== 'string') {
    throw refused('The vault needs an x402 v2 offer with an integer string amount.');
  }
  const payload = JSON.stringify({ ...doc, accepts: [selected] });
  return { 'PAYMENT-REQUIRED': Buffer.from(payload).toString('base64') };
}

async function checkedQuote(order, url, io) {
  const reasons = urlDifferences(order.descriptor, url);
  if (reasons.length) throw mismatch(reasons);
  let headers, copy;
  try {
    const quote = await readQuote(url, {
      fetchImpl: async (target, init) => {
        const response = await io.fetchImpl(target, init);
        headers = response.headers;
        if (response.status === 402 && !headers.has('payment-required') && !headers.has('x-payment-required')
            && !/\bPayment\s/i.test(headers.get('www-authenticate'))) copy = response.clone();
        return response;
      },
    });
    const match = checkOrder(order, { url, quote, now: io.now });
    if (!match.ok) throw mismatch(match.reasons);
    const challenge = challengeHeaders(quote, match.offer, headers, await copy?.json());
    return { url: quote.url, challenge, offer: match.offer, quote };
  } catch (error) {
    if (error.details?.status) throw mismatch([error.message]);
    if (error instanceof CliError) throw error;
    throw refused('The merchant did not provide a usable payment challenge.');
  } finally {
    if (copy && !copy.bodyUsed) void copy.body?.cancel().catch(() => {});
  }
}

async function checkInvoice({ stellar, fetchImpl }, agent, order, invoiceId, offer) {
  const agentKey = await stellar.publicKey(agent);
  // A public account can simulate these views even when the agent has no XLM.
  const source = offer.payTo.startsWith('G') ? offer.payTo : agentKey;
  const view = (fn, args) => stellar.invoke({ contractId: order.vault, source, fn, args, readOnly: true });
  const [signer, invoice, ledger] = await Promise.all([
    view('get_agent_signer', {}), view('get_invoice', { invoice_id: invoiceId }), currentLedger(fetchImpl),
  ]);
  if (signer !== Buffer.from(StrKey.decodeEd25519PublicKey(agentKey)).toString('hex')) {
    throw refused('--source is not the agent registered in this vault. Its key was not read.');
  }
  if (!invoice) throw refused('Invoice not found in the vault.', { code: 'InvoiceNotFound' });
  if (invoice.used) throw refused('Invoice already paid.', { code: 'InvoiceAlreadyUsed' });
  if (invoice.cancelled) throw refused('Invoice cancelled.', { code: 'InvoiceCancelled' });
  if (invoice.used !== false || invoice.cancelled !== false) throw refused('Cannot verify the invoice status.');
  if (!(invoice.expiry_ledger > ledger)) throw refused('Invoice expired. Ask the shop for a new one.', { code: 'InvoiceExpired' });
  if (invoice.mandate_id !== order.mandateId || invoice.purpose_hash !== order.purposeHash) {
    throw mismatch(['The invoice does not match the approved mandate and purchase.']);
  }
  if (invoice.merchant !== offer.payTo || String(invoice.amount) !== offer.amount) {
    throw refused('The invoice merchant or amount differs from the quote.', { code: 'InvoiceMismatch' });
  }
}

function outcome(result, order, invoiceId) {
  const { status, receipt, settle = receipt } = result;
  let body = result.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { /* Plain text. */ }
  }
  const receiptHash = order.protocol === 'mpp' ? receipt?.reference : settle?.transaction;
  const txHash = [receiptHash, result.txHash, body?.txHash, body?.settledTxHash].find(hex32);
  const http = Number.isInteger(status) ? `HTTP ${status}` : 'no HTTP response';
  const reference = txHash ? ` Transaction ${txHash}.` : '';
  const hint = 'Check the Testnet ledger. Do not pay again.' + (txHash ? ' ' + explorer(txHash) : '');
  const details = { status, txHash };
  const confirmed = hex32(receiptHash) && (order.protocol === 'mpp'
    ? receipt.method === 'stellar' && receipt.status === 'success' && receiptHash === result.txHash
    : settle.success === true && (settle.network == null || settle.network === NETWORK)
      && (settle.payer == null || settle.payer === order.vault));
  const message = status === 402 ? 'The merchant still requires payment (HTTP 402)' : `Received ${http}`;
  const pending = result.paymentUncertain === true || body?.paymentUncertain === true;
  if (!pending && order.protocol === 'x402' && settle?.success === false) {
    throw new CliError(`${message} after signing. The merchant reported a failed payment.${reference}`, {
      code: 'PaymentRejected', hint, details,
    });
  }
  if (pending || !confirmed) {
    const name = body?.sorobanErrorName;
    const rejection = typeof name === 'string' && classifySorobanContractError(name)?.code;
    const reason = rejection ? ` Merchant reported ${rejection}.` : '';
    throw uncertain(`${message} after signing.${reason} Payment outcome unknown.${reference}`, {
      code: 'PaymentOutcomeUncertain', hint, details,
    });
  }
  if (!Number.isInteger(status) || status < 200 || status >= 300) {
    throw new CliError(`${message} with a payment receipt. Delivery failed.${reference}`, {
      code: 'DeliveryVerificationFailed', hint, details,
    });
  }
  let content;
  try { content = redactSecrets(JSON.stringify(body ?? null)); }
  catch {
    throw new CliError(`Received a receipt but could not display the response.${reference}`, {
      code: 'DeliveryVerificationFailed', hint, details,
    });
  }
  return {
    data: { protocol: order.protocol, network: NETWORK, invoiceId, status, txHash, explorer: explorer(txHash), body: JSON.parse(content) },
    text: [`Testnet ${order.protocol} receipt (${http})`, `Transaction  ${txHash}`, explorer(txHash), content],
  };
}

export async function run({ values, positionals, io }) {
  const { order: file, invoice, source } = values;
  if (positionals.length !== 1 || !positionals[0].trim() || !file?.trim() || !source?.trim()
      || !hex32(invoice) || [file, source].some(hasSeed)) {
    throw usageError('Provide one URL, --order <file>, --invoice <64 hex> and --source <agent>.');
  }
  const invoiceId = invoice.toLowerCase();
  const order = readOrder(file);
  const { url, offer, challenge, quote } = await checkedQuote(order, positionals[0], io);
  await checkInvoice(io, source, order, invoiceId, offer);
  const pay = order.protocol === 'mpp'
    ? (await import('../../x402/vault-mpp.mjs')).payMppFromVault
    : (await import('../../x402/vault-x402.mjs')).payHttp402FromVault;
  if (offer.expires != null) {
    const fresh = checkOrder(order, { url, quote: { ...quote, offers: [offer] }, now: io.now });
    if (!fresh.ok) throw mismatch(fresh.reasons);
  }
  let agentSecret;
  try { agentSecret = await io.stellar.secret(source); }
  catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError('Could not read the agent key from Stellar CLI.');
  }
  let sent = false;
  let result, responseStatus;
  try {
    result = await pay({
      url, agentSecret, invoiceId, vaultContractId: order.vault,
      commitment: order.descriptor, approvedCommitmentHash: order.purposeHash,
      maxAmountAtomic: offer.amount, expectedPayTo: offer.payTo, expectedAsset: offer.asset, expectedNetwork: NETWORK,
      fetchImpl: async (target, init) => {
        // Reuse the checked challenge, then send the signed request once.
        if (!init.headers) return new Response(null, { status: 402, headers: challenge });
        if (sent || target !== url) throw new Error('Unexpected payment request.');
        sent = true;
        const response = await io.fetchImpl(target, { ...init, redirect: 'manual', signal: AbortSignal.timeout(60_000) });
        responseStatus = response.status;
        return response;
      },
    });
  } catch (error) {
    if (sent || error?.paymentUncertain) {
      const { txHash, settle, receipt, status } = error ?? {};
      return outcome({ txHash, settle, receipt, status: responseStatus ?? status, paymentUncertain: true }, order, invoiceId);
    }
    const code = classifySorobanContractError(error)?.code ?? classifySorobanContractError(error?.code)?.code;
    throw new CliError(code ? `Vault rejected payment (${code}).` : 'Could not prepare the payment. Nothing was sent.', { code });
  }
  return outcome(result, order, invoiceId);
}
