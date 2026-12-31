import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import express from 'express';
import { x402Client, x402HTTPClient } from '@x402/fetch';
import { x402Facilitator } from '@x402/core/facilitator';
import { createEd25519Signer, getNetworkPassphrase, getRpcClient } from '@x402/stellar';
import { ExactStellarScheme } from '@x402/stellar/exact/client';
import { ExactStellarScheme as ExactStellarFacilitator } from '@x402/stellar/exact/facilitator';
import { expiryTime } from '../cli/lib/order.mjs';
import { hasValidX402Timeout, X402_TIMEOUT_ERROR } from '../cli/lib/quote.mjs';
import {
  assertApprovedOrderSupplied,
  canonicalizeQuery,
  computePurchaseCommitment,
  normalizePurchaseDescriptor,
} from '../sdk/purchase-commitment.mjs';
import { createVaultSmartSigner } from './vault-signer.mjs';
import { acquireFeePayer, FeePayerBusy, withinTimeBounds } from './fee-payer.mjs';

const { Transaction, TransactionBuilder, Networks, xdr } = createRequire(import.meta.url)('@stellar/stellar-sdk');
const TESTNET = 'stellar:testnet';
const PUBNET = 'stellar:pubnet';
const TESTNET_RPC = 'https://soroban-testnet.stellar.org';
const PUBNET_RPC = 'https://mainnet.sorobanrpc.com';

function resolveX402Network(networkOrPassphrase = TESTNET) {
  if (
    networkOrPassphrase === PUBNET
    || networkOrPassphrase === 'stellar:mainnet'
    || networkOrPassphrase === 'pubnet'
    || networkOrPassphrase === 'mainnet'
    || networkOrPassphrase === Networks.PUBLIC
  ) {
    return { caip2: PUBNET, passphrase: Networks.PUBLIC, defaultRpc: PUBNET_RPC };
  }
  if (
    networkOrPassphrase === TESTNET
    || networkOrPassphrase === 'testnet'
    || networkOrPassphrase === Networks.TESTNET
  ) {
    return { caip2: TESTNET, passphrase: Networks.TESTNET, defaultRpc: TESTNET_RPC };
  }
  throw new TypeError(`Unsupported Stellar network or passphrase "${networkOrPassphrase}"`);
}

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
  vaultContractId, agentSecret, invoiceId, rpcUrl,
  networkPassphrase = Networks.TESTNET, beforeSign, orderExpiryLedger,
}) {
  const { caip2: network, defaultRpc } = resolveX402Network(networkPassphrase);
  if (getNetworkPassphrase(network) !== networkPassphrase) {
    throw new TypeError('Unsupported Stellar network passphrase');
  }
  const resolvedRpcUrl = rpcUrl ?? defaultRpc;
  if (network === PUBNET && /testnet/i.test(resolvedRpcUrl)) {
    throw new TypeError(`Refusing to pair ${PUBNET} client with Testnet RPC "${resolvedRpcUrl}"`);
  }
  if (network === TESTNET && /mainnet\.sorobanrpc|pubnet/i.test(resolvedRpcUrl)) {
    throw new TypeError(`Refusing to pair ${TESTNET} client with Mainnet RPC "${resolvedRpcUrl}"`);
  }
  const vaultSigner = createVaultSmartSigner({ vaultContractId, agentSecret, invoiceId, networkPassphrase, lockNetwork: true });
  const signer = {
    ...vaultSigner,
    async authorizeEntry(entry, signAuthEntry, validUntilLedgerSeq, passphrase) {
      beforeSign?.();
      // ExactStellarScheme loads the ESM SDK. Transfer XDR across module builds
      // so generated classes (including XdrString) stay native to each codec.
      const localEntry = xdr.SorobanAuthorizationEntry.fromXdr(entry.toXdr());
      // A finite timeout can overflow Stellar's uint32 ledger. Keep the offer
      // intact and use the approved order's earlier expiry in that case.
      const expiration = validUntilLedgerSeq > 0xffff_ffff && orderExpiryLedger != null
        ? Number(orderExpiryLedger) : validUntilLedgerSeq;
      const signed = await vaultSigner.authorizeEntry(localEntry, signAuthEntry, expiration, passphrase);
      return entry.constructor.fromXdr(signed.toXdr());
    },
  };
  const client = new x402Client().register(network, new ExactStellarScheme(signer, { url: resolvedRpcUrl }));
  return { signer, client, httpClient: new x402HTTPClient(client), network, networkPassphrase };
}

export async function startLocalX402Facilitator({
  facilitatorSecret, host = '127.0.0.1', port = 0, maxTransactionFeeStroops = 50_000, rpcConfig,
  network = TESTNET,
}) {
  if (!Number.isSafeInteger(maxTransactionFeeStroops) || maxTransactionFeeStroops < 1) {
    throw new RangeError('Facilitator fee ceiling must be a positive safe integer');
  }
  const { caip2, passphrase } = resolveX402Network(network);
  const signer = createEd25519Signer(facilitatorSecret, caip2);
  const createFacilitator = source => new x402Facilitator().register(
    caip2, new ExactStellarFacilitator([source], { rpcConfig, maxTransactionFeeStroops }),
  );
  const facilitator = createFacilitator(signer);

  async function settle(payload, requirements) {
    const refuse = (errorReason, errorMessage) => ({
      success: false, network: caip2, transaction: '', errorReason, errorMessage,
    });
    const expired = () => refuse('payment_expired', 'The payment is outside its time bounds. Request a new quote.');
    let release, timer, pending, closed = false;
    try {
      release = await acquireFeePayer(caip2, signer.address);
      let original;
      try { original = new Transaction(payload.payload.transaction, passphrase); }
      catch { return refuse('invalid_exact_stellar_payload_malformed', 'Invalid Stellar transaction.'); }
      const current = () => withinTimeBounds(original.timeBounds) && [requirements, payload.accepted].every(offer => {
        const expiry = expiryTime(offer.expires ?? offer.expiresAt);
        return expiry === null || expiry > Date.now();
      });
      if (!current()) return expired();
      if (requirements.maxTimeoutSeconds != null && !hasValidX402Timeout(requirements)) {
        return refuse('invalid_timeout', X402_TIMEOUT_ERROR);
      }

      // The Stellar scheme rebuilds the envelope. Record its actual maxTime before RPC submission,
      // even if the reply is lost and the scheme returns an empty transaction hash.
      let expiredBeforeSigning = false;
      const local = createFacilitator({
        ...signer,
        async signTransaction(encoded, options) {
          const tx = new Transaction(encoded, passphrase);
          if (closed || !current() || !Number(tx.timeBounds?.maxTime) || !withinTimeBounds(tx.timeBounds)) {
            expiredBeforeSigning = true;
            return { error: 'Payment expired.' };
          }
          const signed = await signer.signTransaction(encoded, options);
          if (closed) return { error: 'Payment expired.' };
          if (!signed.error) pending = { maxTime: Number(tx.timeBounds.maxTime), hash: Buffer.from(tx.hash()).toString('hex') };
          return signed;
        },
      });
      // The scheme limits poll attempts, but an individual RPC request can outlive them.
      const timeout = new Promise(resolve => {
        timer = setTimeout(resolve, Math.min(2_147_483_647, (requirements.maxTimeoutSeconds ?? 60) * 1000));
      });
      const result = await Promise.race([local.settle(payload, requirements), timeout]);
      if (expiredBeforeSigning) return expired();
      if (!pending) return result ?? refuse('settlement_timeout', 'The payment was not sent. Try again later.');
      const transaction = pending.hash;
      if ((result?.success && result.transaction === transaction) ||
          ['ERROR', 'TRY_AGAIN_LATER'].includes(result?.extra?.rpcStatus)) {
        pending = null;
        return result;
      }
      // A lost reply may omit the hash. Check the signed envelope within the original deadline.
      if (result) {
        const client = getRpcClient(caip2, rpcConfig);
        do {
          const status = await Promise.race([client.getTransaction(transaction), timeout]);
          if (status?.status === 'SUCCESS' || status?.status === 'FAILED') {
            pending = null;
            const success = status.status === 'SUCCESS';
            return {
              success, network: caip2, payer: result.payer, transaction,
              ...(!success && { errorReason: 'settle_exact_stellar_transaction_failed' }),
            };
          }
          if (status?.status !== 'NOT_FOUND') break;
        } while (await Promise.race([timeout, sleep(1000, true, { ref: false })]));
      }
    } catch (err) {
      if (!pending) {
        if (err instanceof FeePayerBusy) return refuse('fee_payer_busy', err.message);
        throw err;
      }
    } finally {
      closed = true;
      clearTimeout(timer);
      release?.(pending?.maxTime);
    }
    return {
      ...refuse('settlement_confirmation_timeout', 'Payment status is unknown. Check the transaction before retrying.'),
      transaction: pending.hash, paymentUncertain: true,
    };
  }

  const app = express();
  app.use(express.json({ limit: '256kb' }));
  app.get('/supported', async (_req, res) => res.json(await facilitator.getSupported()));
  for (const action of ['verify', 'settle']) {
    app.post('/' + action, async (req, res) => {
      const { paymentPayload, paymentRequirements } = req.body ?? {};
      if (paymentPayload?.x402Version !== 2 ||
          typeof paymentPayload.payload?.transaction !== 'string' ||
          !paymentPayload.payload.transaction ||
          paymentPayload.accepted?.network !== caip2 || paymentPayload.accepted.scheme !== 'exact' ||
          paymentRequirements?.network !== caip2 || paymentRequirements.scheme !== 'exact' ||
          typeof paymentRequirements.amount !== 'string' ||
          typeof paymentRequirements.asset !== 'string' ||
          typeof paymentRequirements.payTo !== 'string') {
        return res.status(400).json({ error: `Invalid Stellar x402 request for ${caip2}` });
      }
      res.json(action === 'settle'
        ? await settle(paymentPayload, paymentRequirements)
        : await facilitator.verify(paymentPayload, paymentRequirements));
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
    network: caip2,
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

/** Offers that fit the approved order. If none fits, all are returned so the caller reports why. */
export function fittingOffers(accepts, { network = null, payTo = null, asset = null, maxAtomic = null } = {}) {
  const fits = accepts.filter((o) => (network === null || o?.network === network)
    && (payTo === null || o?.payTo === payTo) && (asset === null || o?.asset === asset)
    && (maxAtomic === null || (/^\d+$/.test(String(o?.amount ?? '')) && BigInt(o.amount) <= maxAtomic)));
  return fits.length ? fits : accepts;
}

export function assertUrlAndCommitmentMatch(target, commitment, approvedCommitmentHash) {
  const normalized = normalizePurchaseDescriptor(commitment);
  const candidateHash = computePurchaseCommitment(normalized);
  if (approvedCommitmentHash && candidateHash !== approvedCommitmentHash) {
    throw new Error('Pre-sign MandateMismatch: candidate commitment differs from buyer-approved commitment');
  }
  const actualOrigin = `${target.protocol}//${target.host}`.toLowerCase();
  const actualQuery = canonicalizeQuery(target.search);
  if (normalized.method !== 'GET' || normalized.bodyHash ||
      actualOrigin !== normalized.origin || target.pathname !== normalized.path || actualQuery !== (normalized.query ?? '')) {
    throw new Error(
      `Pre-sign MandateMismatch: request URL (${actualOrigin}${target.pathname}${actualQuery ? `?${actualQuery}` : ''}) differs from buyer commitment`,
    );
  }
  return normalized;
}

export async function payHttp402FromVault({
  url, vaultContractId, agentSecret, invoiceId, rpcUrl, fetchImpl = globalThis.fetch, maxAmountAtomic = null,
  expectedPayTo = null, expectedAsset = null, expectedNetwork = undefined,
  commitment = null, approvedCommitmentHash = null, allowUnapprovedOrder = false, maxBodyBytes = 1_048_576,
}) {
  const target = new URL(url);
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) {
    throw new TypeError('Expected an HTTP(S) payment URL without embedded credentials');
  }
  assertApprovedOrderSupplied({ commitment, approvedCommitmentHash, allowUnapprovedOrder });
  const normalizedCommitment = commitment
    ? assertUrlAndCommitmentMatch(target, commitment, approvedCommitmentHash)
    : null;
  if (normalizedCommitment) {
    for (const [option, value, approved] of [
      ['expectedPayTo', expectedPayTo, normalizedCommitment.merchant],
      ['expectedAsset', expectedAsset, normalizedCommitment.asset],
    ]) {
      if (value !== null && value !== undefined && value !== approved) {
        throw new Error(`Pre-sign MandateMismatch: ${option} (${value}) conflicts with the approved order (${approved})`);
      }
    }
  }
  const commitmentCaip2 = normalizedCommitment ? resolveX402Network(normalizedCommitment.network).caip2 : null;
  const explicitCaip2 = expectedNetwork !== undefined && expectedNetwork !== null
    ? resolveX402Network(expectedNetwork).caip2
    : null;
  if (explicitCaip2 !== null && commitmentCaip2 !== null && explicitCaip2 !== commitmentCaip2) {
    throw new Error(`Configured expectedNetwork (${explicitCaip2}) conflicts with commitment network (${commitmentCaip2})`);
  }
  const resolvedExpectedNetwork = explicitCaip2
    ?? commitmentCaip2
    ?? (expectedNetwork === null ? null : TESTNET);
  const resolvedExpectedPayTo = expectedPayTo ?? normalizedCommitment?.merchant ?? null;
  const resolvedExpectedAsset = expectedAsset ?? normalizedCommitment?.asset ?? null;

  const cap = maxAmountAtomic === null ? null : atomicAmount(maxAmountAtomic, 'maxAmountAtomic');
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 0) {
    throw new RangeError('maxBodyBytes must be a non-negative safe integer');
  }
  const request = { method: 'GET', redirect: 'error' };
  const unpaid = await fetchImpl(target.href, request);
  await unpaid.body?.cancel();
  if (unpaid.status !== 402) throw new Error('Expected HTTP 402, received HTTP ' + unpaid.status);

  const probeHttp = new x402HTTPClient(new x402Client());
  const paymentRequired = probeHttp.getPaymentRequiredResponse((name) => unpaid.headers.get(name));
  const current = offer => {
    const expires = expiryTime(offer?.expires ?? offer?.expiresAt ?? paymentRequired.expires ?? paymentRequired.expiresAt);
    return expires === null || expires > Date.now();
  };
  const accepts = Array.isArray(paymentRequired.accepts) ? paymentRequired.accepts : [];
  // Keep stale prices and invalid timeouts out of fittingOffers, including its diagnostic fallback.
  const live = accepts.filter(current);
  if (accepts.length && !live.length) throw new Error('Quote expiry is invalid or has passed.');
  const candidateAccepts = live.filter(hasValidX402Timeout);
  if (live.length && !candidateAccepts.length) throw new Error(X402_TIMEOUT_ERROR);
  if (resolvedExpectedNetwork !== null && !candidateAccepts.some((offer) => offer?.network === resolvedExpectedNetwork)) {
    throw new Error(`Quote network does not match expected network ${resolvedExpectedNetwork}`);
  }
  const filteredAccepts = resolvedExpectedNetwork !== null
    ? candidateAccepts.filter((offer) => offer?.network === resolvedExpectedNetwork)
    : candidateAccepts;
  const chosenNetwork = resolvedExpectedNetwork ?? filteredAccepts[0]?.network ?? TESTNET;
  const { passphrase, defaultRpc } = resolveX402Network(chosenNetwork);

  let signed = false;
  const { client, httpClient } = createVaultX402Client({
    vaultContractId,
    agentSecret,
    invoiceId,
    rpcUrl: rpcUrl ?? defaultRpc,
    networkPassphrase: passphrase,
    orderExpiryLedger: normalizedCommitment?.expiryLedger,
    beforeSign() {
      if (!current(requirement)) throw new Error('Quote expired during simulation.');
      if (signed) throw new Error('Refusing to sign a second x402 authorization.');
      signed = true;
    },
  });
  const bounds = [cap, normalizedCommitment ? BigInt(normalizedCommitment.amountBoundStroops) : null].filter((v) => v !== null);
  const supported = filteredAccepts.filter((offer) => offer?.scheme === 'exact');
  const maxAtomic = bounds.length ? bounds.reduce((a, b) => (a < b ? a : b)) : null;
  if (normalizedCommitment) {
    // The x402 client allows only USDC up to $1 by default. The approved order names the token and the ceiling.
    client.setSpendControls({ allowedAssets: [{
      network: chosenNetwork, asset: normalizedCommitment.asset, maxAmountPerPayment: String(maxAtomic),
    }] });
  }
  const matching = fittingOffers(supported.length ? supported : filteredAccepts, {
    network: resolvedExpectedNetwork, payTo: resolvedExpectedPayTo, asset: resolvedExpectedAsset, maxAtomic,
  });
  // Keep the original diagnostics when no sponsored string price is usable.
  const payable = matching.filter(o => o?.extra?.areFeesSponsored === true &&
    typeof o.amount === 'string' && /^\d+$/.test(o.amount) && BigInt(o.amount) > 0n);
  const requirement = client.selectPaymentRequirements(paymentRequired.x402Version, payable.length ? payable : matching);
  for (const [field, expected] of [
    ['network', resolvedExpectedNetwork], ['payTo', resolvedExpectedPayTo], ['asset', resolvedExpectedAsset],
  ]) {
    if (expected !== null && requirement[field] !== expected) {
      throw new Error(`Quote ${field} does not match expected ${field} ${expected}`);
    }
  }
  if (typeof requirement.amount !== 'string') throw new TypeError('Quote amount must be a decimal integer string');
  const amount = atomicAmount(requirement.amount, 'Quote amount');
  if (amount === 0n) throw new RangeError('Quote amount must be positive');
  if (cap !== null && amount > cap) throw new RangeError('Quote exceeds maxAmountAtomic');
  if (normalizedCommitment && amount > BigInt(normalizedCommitment.amountBoundStroops)) {
    throw new RangeError('Quote exceeds buyer commitment amountBoundStroops');
  }

  // Restrict payload creation to the requirement checked above.
  let payload;
  try {
    payload = await client.createPaymentPayload({ ...paymentRequired, accepts: [requirement] });
  } catch (err) {
    const { classifySorobanContractError } = await import('../sdk/problem-details.mjs');
    const match = classifySorobanContractError(err);
    if (match && err && typeof err === 'object') {
      err.code ??= match.code;
      err.sorobanErrorCode ??= match.sorobanErrorCode;
      err.status ??= match.status;
    }
    throw err;
  }
  const headers = httpClient.encodePaymentSignatureHeader(normalizeSponsoredPayloadFee(payload, passphrase));
  if (!current(requirement)) throw new Error('Quote expired before sending payment.');
  let paid;
  try {
    paid = await fetchImpl(target.href, { ...request, headers });
  } catch (error) {
    // The signature already left this process, so the merchant may still settle it.
    throw Object.assign(new Error(
      `No response after the signed x402 payment was sent: ${error?.message || error}`,
      { cause: error },
    ), { paymentUncertain: true, payer: vaultContractId, headers, paymentRequired });
  }
  let settle = null;
  if (paid.headers.get('PAYMENT-RESPONSE')) {
    try {
      settle = httpClient.getPaymentSettleResponse((name) => paid.headers.get(name));
    } catch (error) {
      await paid.body?.cancel().catch(() => {});
      throw Object.assign(new Error(
        `Malformed PAYMENT-RESPONSE header after HTTP ${paid.status}: ${error?.message || error}`,
        { cause: error },
      ), { paymentUncertain: true, status: paid.status, payer: vaultContractId, headers, paymentRequired });
    }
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
    deliveryError.paymentUncertain = true; // the signed payment was sent and its answer is unreadable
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
