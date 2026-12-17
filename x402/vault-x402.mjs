import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import express from 'express';
import { x402Client, x402HTTPClient } from '@x402/fetch';
import { x402Facilitator } from '@x402/core/facilitator';
import { createEd25519Signer, getNetworkPassphrase } from '@x402/stellar';
import { ExactStellarScheme } from '@x402/stellar/exact/client';
import { ExactStellarScheme as ExactStellarFacilitator } from '@x402/stellar/exact/facilitator';
import { createVaultSmartSigner } from './vault-signer.mjs';

const { Transaction, TransactionBuilder, Networks, xdr } = createRequire(import.meta.url)('@stellar/stellar-sdk');
const TESTNET = 'stellar:testnet';
const TESTNET_RPC = 'https://soroban-testnet.stellar.org';

export function normalizeSponsoredPayloadFee(paymentPayload, networkPassphrase) {
  // SDK v17 preserves CAP-71 address credentials and the simulated resource data.
  const tx = new Transaction(paymentPayload.payload.transaction, networkPassphrase);
  const envelope = tx.toEnvelope();
  if (envelope.type !== 'envelopeTypeTx') return paymentPayload;
  const ext = envelope.value.tx.ext;
  if (ext.type !== 'sorobanData') return paymentPayload;

  const transaction = TransactionBuilder.cloneFrom(tx, {
    fee: '1',
    sorobanData: ext.value,
    networkPassphrase,
  }).build().toXDR();
  return { ...paymentPayload, payload: { ...paymentPayload.payload, transaction } };
}

export function createVaultX402Client({
  vaultContractId, agentSecret, invoiceId, rpcUrl = TESTNET_RPC,
  networkPassphrase = Networks.TESTNET,
}) {
  const network = networkPassphrase === Networks.PUBLIC ? 'stellar:pubnet' : TESTNET;
  if (getNetworkPassphrase(network) !== networkPassphrase) {
    throw new TypeError('Unsupported Stellar network passphrase');
  }
  const vaultSigner = createVaultSmartSigner({ vaultContractId, agentSecret, invoiceId, networkPassphrase });
  const signer = {
    ...vaultSigner,
    async authorizeEntry(entry, signAuthEntry, validUntilLedgerSeq, passphrase) {
      // ExactStellarScheme loads the ESM SDK. Transfer XDR across module builds
      // so generated classes (including XdrString) stay native to each codec.
      const localEntry = xdr.SorobanAuthorizationEntry.fromXdr(entry.toXdr());
      const signed = await vaultSigner.authorizeEntry(localEntry, signAuthEntry, validUntilLedgerSeq, passphrase);
      return entry.constructor.fromXdr(signed.toXdr());
    },
  };
  const client = new x402Client().register(network, new ExactStellarScheme(signer, { url: rpcUrl }));
  return { signer, client, httpClient: new x402HTTPClient(client) };
}

export async function startLocalX402Facilitator({
  facilitatorSecret, host = '127.0.0.1', port = 0, maxTransactionFeeStroops = 50_000, rpcConfig,
}) {
  if (!Number.isSafeInteger(maxTransactionFeeStroops) || maxTransactionFeeStroops < 1) {
    throw new RangeError('Facilitator fee ceiling must be a positive safe integer');
  }
  const signer = createEd25519Signer(facilitatorSecret, TESTNET);
  const facilitator = new x402Facilitator().register(
    TESTNET, new ExactStellarFacilitator([signer], { rpcConfig, maxTransactionFeeStroops }),
  );
  const app = express();
  app.use(express.json({ limit: '256kb' }));
  app.get('/supported', async (_req, res) => res.json(await facilitator.getSupported()));
  for (const action of ['verify', 'settle']) {
    app.post('/' + action, async (req, res) => {
      const { paymentPayload, paymentRequirements } = req.body ?? {};
      if (paymentPayload?.x402Version !== 2 ||
          typeof paymentPayload.payload?.transaction !== 'string' ||
          !paymentPayload.payload.transaction ||
          paymentPayload.accepted?.network !== TESTNET || paymentPayload.accepted.scheme !== 'exact' ||
          paymentRequirements?.network !== TESTNET || paymentRequirements.scheme !== 'exact' ||
          typeof paymentRequirements.amount !== 'string' ||
          typeof paymentRequirements.asset !== 'string' ||
          typeof paymentRequirements.payTo !== 'string') {
        return res.status(400).json({ error: 'Invalid Stellar x402 request' });
      }
      res.json(await facilitator[action](paymentPayload, paymentRequirements));
    });
  }
  app.use((err, _req, res, _next) => {
    if (err.status === 400 || err.status === 413) {
      return res.status(err.status).json({ error: 'Invalid JSON request body' });
    }
    res.status(500).json({ error: 'Facilitator request failed' });
  });

  const server = createServer(app);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const bound = server.address();
  const hostname = bound.family === 'IPv6' ? '[' + bound.address + ']' : bound.address;
  return {
    url: 'http://' + hostname + ':' + bound.port,
    address: signer.address,
    close: () => new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve())),
  };
}

function atomicAmount(value, field) {
  if (!(typeof value === 'bigint' || Number.isSafeInteger(value) ||
        (typeof value === 'string' && /^\d+$/.test(value))) || BigInt(value) < 0n) {
    throw new TypeError(field + ' must be a non-negative integer in atomic units');
  }
  return BigInt(value);
}

async function readPaidBody(response, maxBodyBytes) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBodyBytes) {
        void reader.cancel().catch(() => {});
        throw new RangeError(`Paid response exceeds maxBodyBytes (${maxBodyBytes})`);
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join('');
  } finally {
    reader.releaseLock();
  }
}

export async function payHttp402FromVault({
  url, vaultContractId, agentSecret, invoiceId, rpcUrl, fetchImpl = globalThis.fetch, maxAmountAtomic = null,
  expectedPayTo = null, expectedAsset = null, expectedNetwork = TESTNET, maxBodyBytes = 1_048_576,
}) {
  const target = new URL(url);
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) {
    throw new TypeError('Expected an HTTP(S) payment URL without embedded credentials');
  }
  const cap = maxAmountAtomic === null ? null : atomicAmount(maxAmountAtomic, 'maxAmountAtomic');
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 0) {
    throw new RangeError('maxBodyBytes must be a non-negative safe integer');
  }
  const request = { method: 'GET', redirect: 'error' };
  const unpaid = await fetchImpl(target.href, request);
  await unpaid.body?.cancel();
  if (unpaid.status !== 402) throw new Error('Expected HTTP 402, received HTTP ' + unpaid.status);

  const { client, httpClient } = createVaultX402Client({ vaultContractId, agentSecret, invoiceId, rpcUrl });
  const paymentRequired = httpClient.getPaymentRequiredResponse((name) => unpaid.headers.get(name));
  if (expectedNetwork !== null && Array.isArray(paymentRequired.accepts) &&
      !paymentRequired.accepts.some((offer) => offer?.network === expectedNetwork)) {
    throw new Error(`Quote network does not match expected network ${expectedNetwork}`);
  }
  const requirement = client.selectPaymentRequirements(paymentRequired.x402Version, paymentRequired.accepts);
  for (const [field, expected] of [
    ['network', expectedNetwork], ['payTo', expectedPayTo], ['asset', expectedAsset],
  ]) {
    if (expected !== null && requirement[field] !== expected) {
      throw new Error(`Quote ${field} does not match expected ${field} ${expected}`);
    }
  }
  if (typeof requirement.amount !== 'string') throw new TypeError('Quote amount must be a decimal integer string');
  const amount = atomicAmount(requirement.amount, 'Quote amount');
  if (amount === 0n) throw new RangeError('Quote amount must be positive');
  if (cap !== null && amount > cap) throw new RangeError('Quote exceeds maxAmountAtomic');

  // Restrict payload creation to the requirement checked above.
  const payload = await client.createPaymentPayload({ ...paymentRequired, accepts: [requirement] });
  const headers = httpClient.encodePaymentSignatureHeader(normalizeSponsoredPayloadFee(payload, Networks.TESTNET));
  const paid = await fetchImpl(target.href, { ...request, headers });
  let settle = null;
  if (paid.headers.get('PAYMENT-RESPONSE')) {
    settle = httpClient.getPaymentSettleResponse((name) => paid.headers.get(name));
  }
  let body;
  try {
    body = await readPaidBody(paid, maxBodyBytes);
  } catch (error) {
    const deliveryError = new Error(
      `Paid response body stream failed after HTTP ${paid.status}: ${error?.message || error}`,
      { cause: error },
    );
    deliveryError.status = paid.status;
    deliveryError.payer = vaultContractId;
    deliveryError.settle = settle;
    deliveryError.receipt = settle;
    deliveryError.headers = headers;
    deliveryError.paymentRequired = paymentRequired;
    throw deliveryError;
  }
  return {
    payer: vaultContractId, unpaidStatus: unpaid.status, status: paid.status,
    body, settle, receipt: settle, headers, paymentRequired,
  };
}
