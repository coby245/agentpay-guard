import { setTimeout as sleep } from 'node:timers/promises';
import { StrKey } from '@stellar/stellar-sdk/base';
import { parseBody, readBody } from '../../sdk/guarded-fetch.mjs';
import { classifySorobanContractError } from '../../sdk/problem-details.mjs';
import { CliError, redactSecrets, refused, shopConnectionError, uncertain, usage as usageError } from '../lib/errors.mjs';
import { currentLedger } from '../lib/ledger.mjs';
import { checkOrder, hasSeed, NETWORK, readOrder, requestParts, urlDifferences } from '../lib/order.mjs';
import { asksNoPayment, readQuote } from '../lib/quote.mjs';

export const summary = 'Pay an approved Testnet invoice from the vault.';
export const usage = `stellar agentpay pay <url> --order <file> --source <agent> [--invoice <64 hex>]

Without --invoice, ask the shop for one. The shop must issue invoices itself.
Check the quote and registered invoice before reading the agent key.
Use a Stellar CLI identity with an exportable key. If the result is
unclear, check the Testnet ledger. Do not pay again.`;
export const options = {
  order: { type: 'string' }, invoice: { type: 'string' }, source: { type: 'string' },
};

const hex32 = value => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
const explorer = hash => 'https://stellar.expert/explorer/testnet/tx/' + hash;
const mismatch = reasons => refused(reasons.join(' '), { code: 'MandateMismatch', details: { reasons } });

async function checkedQuote(order, url, io) {
  const reasons = urlDifferences(order.descriptor, url);
  if (reasons.length) throw mismatch(reasons);
  try {
    const quote = await readQuote(url, { fetchImpl: io.fetchImpl, protocol: order.protocol });
    const match = checkOrder(order, { url, quote, now: io.now });
    if (!match.ok) throw mismatch(match.reasons);
    return quote;
  } catch (error) {
    if (asksNoPayment(error)) throw mismatch([error.message]);
    throw error;
  }
}

const shopRefusals = {
  UnknownProduct: 'The shop does not sell anything at this URL.',
  QuoteAmountExceeded: 'The shop charges more than the approved price.',
  UnknownVault: 'The shop does not recognize the vault code.',
};

// The shop decides what it sells at this URL, so the approved SKU is not sent. The vault compares the two.
async function requestInvoice({ vault, mandateId, descriptor: d }, url, { fetchImpl, note }) {
  const { INVOICE_PATH } = await import('../../sdk/merchant-invoices.mjs');
  note('Asking the shop for an invoice...');
  let res, body;
  try {
    res = await fetchImpl(d.origin + INVOICE_PATH, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(120_000),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ vault, mandateId, url, amountBoundStroops: d.amountBoundStroops, expiryLedger: d.expiryLedger }),
    });
    ({ body } = await readBody(res, 15_000, 16_384));
  } catch (error) {
    throw shopConnectionError(error) ?? new CliError('The shop did not answer the invoice request. Nothing was paid.', {
      hint: 'It is safe to try again.',
    });
  }
  if (res.status === 200 && body?.ok === true && hex32(body.invoiceId)) return body.invoiceId.toLowerCase();
  if ([404, 405].includes(res.status)) {
    throw new CliError('This shop does not issue invoices itself. Nothing was paid.', {
      hint: 'Send it the order file, then pass its invoice ID with --invoice.',
    });
  }
  const code = Object.hasOwn(shopRefusals, String(body?.code)) ? body.code : classifySorobanContractError(body?.code)?.code;
  if (res.status === 409 && code) {
    const reason = code === 'MandateMismatch' ? 'The shop\'s invoice does not match your approval. It may be for a different item.'
      : shopRefusals[code] ?? `The vault rejected the shop's invoice (${code}).`;
    throw refused(reason + ' No new payment was sent.', {
      code, ...(code === 'MandateExceeded' ? { hint: 'An earlier run may have paid. Check that invoice before you approve more.' } : {}),
    });
  }
  throw new CliError('The shop could not issue an invoice. Nothing was paid.', { hint: 'It is safe to try again.' });
}

async function checkInvoice({ stellar, fetchImpl }, agent, order, invoiceId, fresh) {
  const agentKey = await stellar.publicKey(agent);
  // A public account can simulate these views even when the agent has no XLM.
  const { merchant } = order.descriptor;
  const source = merchant.startsWith('G') ? merchant : agentKey;
  const view = (fn, args) => stellar.invoke({ contractId: order.vault, source, fn, args, readOnly: true });
  const readInvoice = async () => {
    // Another RPC node may need a moment to see an invoice that was just registered.
    for (let left = fresh ? 4 : 0; ; left--) {
      const invoice = await view('get_invoice', { invoice_id: invoiceId });
      if (invoice || !left) return invoice;
      await sleep(2_000);
    }
  };
  const [signer, invoice, ledger] = await Promise.all([
    view('get_agent_signer', {}), readInvoice(), currentLedger(fetchImpl),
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
  if (invoice.merchant !== merchant) {
    throw refused('The invoice merchant differs from the order.', { code: 'InvoiceMismatch' });
  }
  return { amount: String(invoice.amount), expiryLedger: invoice.expiry_ledger };
}

function outcome(result, order, invoiceId) {
  const { status, receipt, settle = receipt } = result;
  let body = result.body;
  if (order.protocol === 'x402' && typeof body === 'string') { // The MPP client has already parsed it.
    body = parseBody(body);
  }
  const claim = order.protocol === 'mpp' ? body?.mppSettlement : null; // Our example shop repeats its settlement here.
  const receiptHash = order.protocol === 'mpp' ? receipt?.reference : settle?.transaction;
  const txHash = [receiptHash, result.txHash, body?.txHash, body?.settledTxHash, claim?.txHash].find(hex32);
  const http = Number.isInteger(status) ? `HTTP ${status}` : 'no HTTP response';
  const reference = txHash ? ` Transaction ${txHash}.` : '';
  const hint = `Check the Testnet ledger for invoice ${invoiceId}. Do not pay again.` + (txHash ? ' ' + explorer(txHash) : '');
  const details = { status, txHash, invoiceId };
  const confirmed = hex32(receiptHash) && (order.protocol === 'mpp'
    ? receipt.method === 'stellar' && receipt.status === 'success' && receiptHash === result.txHash
      && (claim?.txHash ?? receiptHash) === receiptHash && (claim?.payerVault ?? order.vault) === order.vault
    : settle.success === true && settle.network === NETWORK
      && (settle.payer == null || settle.payer === order.vault));
  const message = status === 402 ? 'The merchant still requires payment (HTTP 402)' : `Received ${http}`;
  const pending = result.paymentUncertain === true || body?.paymentUncertain === true;
  if (!pending && order.protocol === 'x402' && settle?.success === false) {
    // The shop still holds a signed payment, so its word alone does not settle the question.
    throw uncertain(`${message} after signing. The merchant reported a failed payment.${reference}`, {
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
  const empty = body == null || (typeof body === 'string' && !body.trim());
  if (!Number.isInteger(status) || status < 200 || status >= 300 || status === 202 || status === 204 || empty) {
    throw new CliError(`${message} with a payment receipt. Delivery could not be confirmed.${reference}`, {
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
      || (invoice !== undefined && !hex32(invoice)) || [file, source].some(hasSeed)) {
    throw usageError('Provide one URL, --order <file>, --source <agent> and, if you have it, --invoice <64 hex>.');
  }
  requestParts(positionals[0]); // A malformed URL is a usage error, not a mismatch.
  const order = readOrder(file);
  let quote = await checkedQuote(order, positionals[0], io);
  const { url } = quote;
  const invoiceId = invoice?.toLowerCase() ?? await requestInvoice(order, url, io);
  const { amount, expiryLedger } = await checkInvoice(io, source, order, invoiceId, !invoice);
  if (!invoice) quote = await checkedQuote(order, url, io); // Registering an invoice takes long enough for a quote to go stale.
  // The shop may offer several prices. Pay the one on the invoice, if it is still valid.
  const invoicedOffer = () => {
    const { ok, offer, reasons } = checkOrder(order, { url, quote, amount, now: io.now });
    if (ok) return offer;
    if (quote.offers.some(o => o.amount === amount)) throw mismatch(reasons);
    throw refused('The invoice amount differs from the quote.', { code: 'InvoiceMismatch' });
  };
  invoicedOffer(); // Refuse before reading the key.
  const pay = order.protocol === 'mpp'
    ? (await import('../../x402/vault-mpp.mjs')).payMppFromVault
    : (await import('../../x402/vault-x402.mjs')).payHttp402FromVault;
  let agentSecret;
  try { agentSecret = await io.stellar.secret(source); }
  catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError('Could not read the agent key from Stellar CLI.');
  }
  // Reading the key may outlast either the invoice or the selected quote.
  if (await currentLedger(io.fetchImpl) >= expiryLedger) {
    throw refused('Invoice expired. Ask the shop for a new one.', { code: 'InvoiceExpired' });
  }
  const offer = invoicedOffer();
  let sent = false;
  let result, responseStatus;
  try {
    result = await pay({
      url, agentSecret, invoiceId, vaultContractId: order.vault,
      commitment: order.descriptor, approvedCommitmentHash: order.purposeHash,
      maxAmountAtomic: offer.amount, expectedPayTo: offer.payTo, expectedAsset: offer.asset, expectedNetwork: NETWORK,
      fetchImpl: async (target, init) => {
        // Reuse the checked challenge, then send the signed request once.
        if (!init.headers) return new Response(null, { status: 402, headers: offer.headers });
        if (sent || target !== url) throw new Error('Unexpected payment request.');
        io.note?.(`Paying invoice ${invoiceId}...`); // Keeps the ID on screen if this run is stopped.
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
