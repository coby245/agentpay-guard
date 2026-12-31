// Protocol 30 Soroban Smart-Account (`CustomAccountInterface::__check_auth`) implementation
// for the Machine Payments Protocol (MPP · `draft-httpauth-payment` + `draft-stellar-charge-00`).
//
// Why this matters on Stellar Full Orbit (2026):
// `@stellar/mpp@0.7.1`'s built-in `verifyAuthEntrySignature` (`dist/shared/verify-auth.js:33`)
// and `publicKeyFromDID` (`dist/charge/server/Charge.js:970`) reject `C...` Soroban Smart-Account
// contract authorizers off-chain, forcing standard MPP agents to hold real funds on a `G...` EOA key.
//
// `vault-mpp.mjs` speaks the exact `mppx` / `@stellar/mpp` wire headers:
//   - `WWW-Authenticate: Payment id="...", realm="...", method="stellar", intent="charge", request="..."`
//   - `Authorization: Payment <base64url({ challenge, payload: { type: "transaction", transaction }, source })>`
//   - `Payment-Receipt: <base64url({ method: "stellar", reference: "<txHash>", status: "success", timestamp })>`
// while allowing a **0 XLM / 0 USDC** AI agent signer to authorize sponsored SEP-41 `transfer` calls
// from an on-chain mandate-locked Soroban Vault (`did:pkh:stellar:testnet:C...`).

import crypto from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import express from 'express';
import { expiryTime } from '../cli/lib/order.mjs';
import {
  assertValidRfc3339,
  computeMppChallengeId,
  createMppStellarChargeChallenge,
  deserializeMppChallenges,
  deserializeMppCredential,
  deserializeMppReceipt,
  serializeMppChallenge,
  serializeMppCredential,
  serializeMppReceipt,
} from '../sdk/mpp-wire.mjs';
import {
  assertApprovedOrderSupplied,
  canonicalizeQuery,
  computePurchaseCommitment,
  normalizePurchaseDescriptor,
} from '../sdk/purchase-commitment.mjs';
import { parseBody } from '../sdk/guarded-fetch.mjs';
import { classifySorobanContractError } from '../sdk/problem-details.mjs';
import { PROBLEM_CONTENT_TYPE } from '../sdk/problem-details.mjs';
import { createVaultSmartSigner } from './vault-signer.mjs';
import { acquireFeePayer, confirmFeePayerTransaction, FeePayerBusy, withInvoiceFeePayer, withinTimeBounds } from './fee-payer.mjs';

const sdk = createRequire(import.meta.url)('@stellar/stellar-sdk');
const {
  Account, Address, BASE_FEE, Contract, Keypair, Networks, Operation, StrKey, Transaction, TransactionBuilder,
  nativeToScVal, rpc, scValToNative, xdr,
} = sdk;

export const ALL_ZEROS_PLACEHOLDER = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
export const TESTNET_CAIP2 = 'stellar:testnet';
export const PUBNET_CAIP2 = 'stellar:pubnet';
export const DEFAULT_TESTNET_RPC = 'https://soroban-testnet.stellar.org';
export const DEFAULT_PUBNET_RPC = 'https://mainnet.sorobanrpc.com';

const xdrType = (v) => (typeof v?.switch === 'function' ? v.switch().name : (v?.name ?? v?.type));
const xdrField = (obj, k) => (typeof obj?.[k] === 'function' ? obj[k]() : obj?.[k]);
const xdrText = (v) => (v instanceof Uint8Array ? Buffer.from(v).toString('utf8') : String(v ?? ''));

function passphraseForNetwork(caip2) {
  if (caip2 === PUBNET_CAIP2 || caip2 === 'stellar:mainnet' || caip2 === 'pubnet' || caip2 === 'mainnet' || caip2 === Networks.PUBLIC) {
    return Networks.PUBLIC;
  }
  if (caip2 === TESTNET_CAIP2 || caip2 === 'testnet' || caip2 === Networks.TESTNET) {
    return Networks.TESTNET;
  }
  throw new TypeError(`Unsupported Stellar MPP network "${caip2}"`);
}

function normalizeCaip2(network) {
  if (network === 'testnet' || network === TESTNET_CAIP2 || network === Networks.TESTNET) return TESTNET_CAIP2;
  if (network === 'pubnet' || network === 'mainnet' || network === 'stellar:mainnet' || network === PUBNET_CAIP2 || network === Networks.PUBLIC) {
    return PUBNET_CAIP2;
  }
  throw new TypeError(`Unsupported Stellar MPP network "${network}"`);
}

function resolveMppRpcUrl(caip2, rpcUrl) {
  const resolved = rpcUrl ?? (caip2 === PUBNET_CAIP2 ? DEFAULT_PUBNET_RPC : DEFAULT_TESTNET_RPC);
  if (caip2 === PUBNET_CAIP2 && /testnet/i.test(resolved)) {
    throw new TypeError(`Refusing to pair ${PUBNET_CAIP2} MPP flow with Testnet RPC "${resolved}"`);
  }
  if (caip2 === TESTNET_CAIP2 && /mainnet\.sorobanrpc|pubnet/i.test(resolved)) {
    throw new TypeError(`Refusing to pair ${TESTNET_CAIP2} MPP flow with Mainnet RPC "${resolved}"`);
  }
  return resolved;
}

function parseChallengeExpiresMs(expires) {
  if (expires === undefined || expires === null) return null;
  const ms = Date.parse(String(expires));
  if (!Number.isFinite(ms)) {
    throw new Error('Malformed MPP challenge expires timestamp');
  }
  return ms;
}

export function parseStellarDidPkh(source) {
  if (typeof source !== 'string' || !source) {
    throw new Error('MPP credential source DID is required');
  }
  // Accept both `did:pkh:stellar:testnet:C...` (CAIP-10) and `did:pkh:testnet:C...`
  const parts = source.split(':');
  let networkPart;
  let address;
  if (parts.length === 5 && parts[0] === 'did' && parts[1] === 'pkh' && parts[2] === 'stellar') {
    networkPart = `stellar:${parts[3]}`;
    address = parts[4];
  } else if (parts.length === 4 && parts[0] === 'did' && parts[1] === 'pkh') {
    networkPart = normalizeCaip2(parts[2]);
    address = parts[3];
  } else {
    throw new Error(`Invalid Stellar DID format: "${source}"`);
  }
  const isAccount = StrKey.isValidEd25519PublicKey(address);
  const isContract = StrKey.isValidContract(address);
  if (!isAccount && !isContract) {
    throw new Error(`Credential DID address "${address}" is neither a valid Stellar G-account nor C-contract`);
  }
  return { network: normalizeCaip2(networkPart), address, isContract };
}

function assertSingleExactTransferInvocation(invocation, expected) {
  const subs = xdrField(invocation, 'subInvocations') ?? [];
  if (subs.length > 0) {
    throw new Error('Refusing to sign MPP auth tree: unexpected sub-invocations present');
  }
  const fn = xdrField(invocation, 'function');
  if (xdrType(fn) !== 'sorobanAuthorizedFunctionTypeContractFn') {
    throw new Error('Refusing to sign MPP auth tree: unexpected authorized function type');
  }
  const contractFn = xdrField(fn, 'contractFn');
  const contractAddr = Address.fromScAddress(xdrField(contractFn, 'contractAddress')).toString();
  if (contractAddr !== expected.currency) {
    throw new Error(`Refusing to sign: auth targets "${contractAddr}" instead of "${expected.currency}"`);
  }
  const fnName = xdrText(xdrField(contractFn, 'functionName'));
  if (fnName !== 'transfer') {
    throw new Error(`Refusing to sign: auth function is "${fnName}", expected "transfer"`);
  }
  const args = xdrField(contractFn, 'args') ?? [];
  if (args.length !== 3) throw new Error('Refusing to sign: SEP-41 transfer requires 3 arguments');
  const from = Address.fromScVal(args[0]).toString();
  const to = Address.fromScVal(args[1]).toString();
  const amt = BigInt(scValToNative(args[2]));
  if (from !== expected.from || to !== expected.to || amt !== BigInt(expected.amount)) {
    throw new Error('Refusing to sign: transfer (from, to, amount) does not match MPP challenge');
  }
}

function verifyEnvelopeSingleTransferOp(tx, expected) {
  if (tx.operations.length !== 1 || tx.operations[0].type !== 'invokeHostFunction') {
    throw new Error('MPP charge transaction must contain exactly one invokeHostFunction operation');
  }
  const hostFn = xdrField(tx.operations[0], 'func');
  if (xdrType(hostFn) !== 'hostFunctionTypeInvokeContract') {
    throw new Error('Expected hostFunctionTypeInvokeContract');
  }
  const invokeArgs = xdrField(hostFn, 'invokeContract');
  const contractAddr = Address.fromScAddress(xdrField(invokeArgs, 'contractAddress')).toString();
  const fnName = xdrText(xdrField(invokeArgs, 'functionName'));
  const args = xdrField(invokeArgs, 'args') ?? [];
  if (contractAddr !== expected.currency || fnName !== 'transfer' || args.length !== 3) {
    throw new Error('Transaction operation does not match expected SEP-41 transfer');
  }
  const from = Address.fromScVal(args[0]).toString();
  const to = Address.fromScVal(args[1]).toString();
  const amt = BigInt(scValToNative(args[2]));
  if (from !== expected.from || to !== expected.to || amt !== BigInt(expected.amount)) {
    throw new Error('Transaction transfer arguments do not match expected (from, to, amount)');
  }
}

function verifySimulatedTransferEvents(events, expected) {
  const transfers = [];
  const forbiddenNames = new Set(['burn', 'clawback', 'mint']);
  for (const raw of events ?? []) {
    const ev = typeof raw?.event === 'function' ? raw.event() : (raw?.event ?? raw);
    const evType = xdrType(xdrField(ev, 'type'));
    if (evType !== 'contract') continue;
    const bodyV0 = xdrField(xdrField(ev, 'body'), 'v0');
    const topics = xdrField(bodyV0, 'topics') ?? [];
    if (topics.length === 0) continue;
    const t0 = String(scValToNative(topics[0]));
    if (forbiddenNames.has(t0)) {
      throw new Error(`Unexpected token mutation event "${t0}" in MPP charge simulation`);
    }
    if (t0 !== 'transfer') continue;
    if (topics.length < 3 || topics.length > 4) {
      throw new Error(`Invalid SEP-41 transfer event topic arity (${topics.length})`);
    }
    const from = Address.fromScVal(topics[1]).toString();
    const to = Address.fromScVal(topics[2]).toString();
    const dataNative = scValToNative(xdrField(bodyV0, 'data'));
    let rawAmount = dataNative;
    if (typeof dataNative === 'object' && dataNative !== null && 'amount' in dataNative) {
      rawAmount = dataNative.amount;
    }
    if (typeof rawAmount !== 'bigint' && typeof rawAmount !== 'number' && !(typeof rawAmount === 'string' && /^\d+$/.test(rawAmount))) {
      throw new Error('SEP-41 transfer event amount is not an integer');
    }
    const amount = BigInt(rawAmount);
    const cidRaw = xdrField(ev, 'contractId');
    const cidBytes = cidRaw?.value instanceof Uint8Array ? cidRaw.value : cidRaw;
    if (!cidBytes) continue;
    const contract = StrKey.encodeContract(Buffer.from(cidBytes));
    transfers.push({ contract, from, to, amount });
  }
  if (transfers.length !== 1) {
    throw new Error(`Expected exactly 1 CAP-46 transfer event in simulation, observed ${transfers.length}`);
  }
  const t = transfers[0];
  if (expected.serverAddress && t.from === expected.serverAddress) {
    throw new Error('Server fee-payer must never be the token sender');
  }
  if (t.contract !== expected.currency || t.from !== expected.from || t.to !== expected.to || t.amount !== BigInt(expected.amount)) {
    throw new Error('Simulated CAP-46 transfer event does not match challenge parameters');
  }
}

async function readBoundedText(response, maxBodyBytes = 1_048_576) {
  if (!response?.body || typeof response.body.getReader !== 'function') {
    const text = typeof response?.text === 'function' ? await response.text() : '';
    if (Buffer.byteLength(text, 'utf8') > maxBodyBytes) {
      throw new RangeError(`MPP response body exceeds maxBodyBytes (${maxBodyBytes})`);
    }
    return text;
  }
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
        throw new RangeError(`MPP response body exceeds maxBodyBytes (${maxBodyBytes})`);
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join('');
  } finally {
    reader.releaseLock();
  }
}

function checkMppChallenge(challenge) {
  if (challenge?.method !== 'stellar' || challenge?.intent !== 'charge') {
    throw new Error('Expected a stellar/charge MPP challenge');
  }
  const req = challenge.request;
  if (req?.methodDetails?.feePayer !== true) {
    throw new Error('Smart-Account Vault with 0-XLM agent requires server-sponsored MPP charge (feePayer=true)');
  }
  const { credentialTypes } = req.methodDetails;
  // The field is optional. Older shops that leave it out accept a signed transaction.
  if (credentialTypes !== undefined && !(Array.isArray(credentialTypes) && credentialTypes.includes('transaction'))) {
    throw new Error('The merchant does not accept a signed transaction (credentialTypes)');
  }
  const expiresMs = challenge.expires == null
    ? expiryTime(req.expires) : assertValidRfc3339(challenge.expires, 'MPP challenge expires');
  if (Number.isNaN(expiresMs)) throw new Error('Invalid MPP quote expiry.');
  if (expiresMs !== null && expiresMs <= Date.now()) {
    throw new Error('MPP challenge has already expired; refusing to sign');
  }
  const caip2 = normalizeCaip2(req.methodDetails.network ?? req.network ?? TESTNET_CAIP2);
  if (!Number.isSafeInteger(req.amount) && typeof req.amount !== 'bigint' &&
      !(typeof req.amount === 'string' && /^\d+$/.test(req.amount))) {
    throw new TypeError('MPP challenge amount must be an integer in atomic units.');
  }
  const amount = BigInt(req.amount);
  if (amount <= 0n) throw new RangeError('MPP challenge amount must be positive');
  return { expiresMs, caip2, amount };
}

/**
 * Build a sponsored pull-mode MPP `Authorization: Payment ...` header signed by the
 * zero-balance agent Ed25519 key for a Protocol 30 Smart-Account Vault (`C...`).
 */
export async function createVaultMppCredential({
  challenge,
  vaultContractId,
  agentSecret,
  invoiceId,
  rpcUrl,
  timeoutSeconds = 120,
}) {
  const { expiresMs, caip2, amount } = checkMppChallenge(challenge);
  const req = challenge.request;
  const networkPassphrase = passphraseForNetwork(caip2);
  const resolvedRpcUrl = resolveMppRpcUrl(caip2, rpcUrl);

  const signer = createVaultSmartSigner({ vaultContractId, agentSecret, invoiceId, networkPassphrase, lockNetwork: true });
  const server = new rpc.Server(resolvedRpcUrl);
  if (typeof server.getNetwork === 'function') {
    const net = await server.getNetwork();
    if (net?.passphrase && net.passphrase !== networkPassphrase) {
      throw new Error(`RPC passphrase mismatch on ${resolvedRpcUrl}: expected "${networkPassphrase}", got "${net.passphrase}"`);
    }
  }

  const placeholder = new Account(ALL_ZEROS_PLACEHOLDER, '0');
  const token = new Contract(req.currency);
  const op = token.call(
    'transfer',
    new Address(vaultContractId).toScVal(),
    new Address(req.recipient).toScVal(),
    nativeToScVal(amount, { type: 'i128' }),
  );

  const expiresSec = expiresMs !== null ? Math.floor(expiresMs / 1000) : null;
  const builder = new TransactionBuilder(placeholder, { fee: BASE_FEE, networkPassphrase }).addOperation(op);
  if (expiresSec !== null) builder.setTimebounds(0, expiresSec);
  else builder.setTimeout(timeoutSeconds);

  const unsignedTx = builder.build();
  let prepared;
  let latest;
  try {
    [prepared, latest] = await Promise.all([
      server.prepareTransaction(unsignedTx),
      server.getLatestLedger(),
    ]);
  } catch (err) {
    const match = classifySorobanContractError(err);
    if (match && err && typeof err === 'object') {
      err.code ??= match.code;
      err.sorobanErrorCode ??= match.sorobanErrorCode;
      err.status ??= match.status;
    }
    throw err;
  }
  if (expiresMs !== null && Date.now() >= expiresMs) {
    throw new Error('MPP challenge expired during simulation; refusing to sign');
  }
  const remainingSec = expiresSec !== null ? Math.max(5, expiresSec - Math.floor(Date.now() / 1000)) : timeoutSeconds;
  const approxLedgers = Math.min(60, Math.max(6, Math.ceil(remainingSec / 5) + 4));
  const validUntilLedger = latest.sequence + approxLedgers;

  const expected = { currency: req.currency, from: vaultContractId, to: req.recipient, amount };
  verifyEnvelopeSingleTransferOp(prepared, expected);

  const env = prepared.toEnvelope();
  const v1Tx = xdrField(xdrField(env, 'v1'), 'tx');
  const ops = xdrField(v1Tx, 'operations');
  const invokeOp = xdrField(xdrField(ops[0], 'body'), 'invokeHostFunctionOp');
  const authEntries = xdrField(invokeOp, 'auth') ?? [];
  if (authEntries.length !== 1) {
    throw new Error(`Simulation returned ${authEntries.length} Soroban authorization entries for vault transfer`);
  }
  assertSingleExactTransferInvocation(xdrField(authEntries[0], 'rootInvocation'), expected);
  authEntries[0] = await signer.authorizeEntry(authEntries[0], null, validUntilLedger, networkPassphrase);

  const signedXdr = env.toXDR('base64');
  const didNetwork = caip2.replace(/^stellar:/, '');
  const credential = {
    challenge,
    payload: { type: 'transaction', transaction: signedXdr },
    source: `did:pkh:stellar:${didNetwork}:${vaultContractId}`,
  };
  return {
    credential,
    authorizationHeader: serializeMppCredential(credential),
    signedXdr,
    validUntilLedger,
  };
}

/**
 * Execute a full HTTP `402` (`WWW-Authenticate: Payment`) -> pre-sign policy & commitment check ->
 * zero-balance agent Smart-Account signature -> `Authorization: Payment` -> `HTTP 200` + `Payment-Receipt`.
 */
export async function payMppFromVault({
  url,
  vaultContractId,
  agentSecret,
  invoiceId,
  rpcUrl,
  fetchImpl = globalThis.fetch,
  maxAmountAtomic = null,
  expectedPayTo = null,
  expectedAsset = null,
  expectedNetwork = null,
  commitment = null,
  approvedCommitmentHash = null,
  allowUnapprovedOrder = false,
  maxBodyBytes = 1_048_576,
}) {
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 0) {
    throw new RangeError('maxBodyBytes must be a non-negative safe integer');
  }
  const target = new URL(url);
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) {
    throw new TypeError('Expected an HTTP(S) URL without embedded credentials');
  }
  assertApprovedOrderSupplied({ commitment, approvedCommitmentHash, allowUnapprovedOrder });
  let normalizedCommitment = null;
  if (commitment) {
    normalizedCommitment = normalizePurchaseDescriptor(commitment);
    const candidateHash = computePurchaseCommitment(normalizedCommitment);
    if (approvedCommitmentHash && candidateHash !== approvedCommitmentHash) {
      throw new Error('Pre-sign MandateMismatch: candidate commitment differs from buyer-approved commitment');
    }
    const actualOrigin = `${target.protocol}//${target.host}`.toLowerCase();
    const actualQuery = canonicalizeQuery(target.search);
    if (
      normalizedCommitment.method !== 'GET'
      || normalizedCommitment.bodyHash
      || actualOrigin !== normalizedCommitment.origin
      || target.pathname !== normalizedCommitment.path
      || actualQuery !== (normalizedCommitment.query ?? '')
    ) {
      throw new Error(
        `Pre-sign MandateMismatch: request URL (${actualOrigin}${target.pathname}${actualQuery ? `?${actualQuery}` : ''}) differs from buyer commitment`,
      );
    }
  }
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
  if (normalizedCommitment && expectedNetwork !== null && expectedNetwork !== undefined
      && normalizeCaip2(expectedNetwork) !== normalizeCaip2(normalizedCommitment.network)) {
    throw new Error(`Pre-sign MandateMismatch: expectedNetwork (${expectedNetwork}) conflicts with the approved order (${normalizedCommitment.network})`);
  }

  const unpaid = await fetchImpl(target.href, { method: 'GET', redirect: 'error' });
  await unpaid.body?.cancel?.();
  if (unpaid.status !== 402) throw new Error(`Expected HTTP 402, received HTTP ${unpaid.status}`);
  const wwwAuth = unpaid.headers.get('www-authenticate');
  if (!wwwAuth) throw new Error('HTTP 402 response missing WWW-Authenticate Payment challenge');

  const resolvedExpectedNetwork = expectedNetwork ?? normalizedCommitment?.network ?? TESTNET_CAIP2;
  const resolvedExpectedAsset = expectedAsset ?? normalizedCommitment?.asset ?? null;
  const resolvedExpectedPayTo = expectedPayTo ?? normalizedCommitment?.merchant ?? null;

  // Check offers locally. Never try another offer after starting payment.
  let challenge, expiresMs, rejection;
  for (const offer of deserializeMppChallenges(wwwAuth, error => error)) {
    try {
      if (offer instanceof Error) throw offer;
      const { caip2, amount, expiresMs: expiry } = checkMppChallenge(offer);
      const req = offer.request;
      if (resolvedExpectedNetwork && caip2 !== normalizeCaip2(resolvedExpectedNetwork)) {
        throw new Error(`MPP quote network "${caip2}" does not match expected "${resolvedExpectedNetwork}"`);
      }
      if (resolvedExpectedAsset && req.currency !== resolvedExpectedAsset) {
        throw new Error(`MPP quote currency "${req.currency}" does not match expected "${resolvedExpectedAsset}"`);
      }
      if (resolvedExpectedPayTo && req.recipient !== resolvedExpectedPayTo) {
        throw new Error(`MPP quote recipient "${req.recipient}" does not match expected "${resolvedExpectedPayTo}"`);
      }
      if (maxAmountAtomic !== null && amount > BigInt(maxAmountAtomic)) {
        throw new Error(`MPP quote amount ${amount} exceeds maxAmountAtomic ${maxAmountAtomic}`);
      }
      if (normalizedCommitment && amount > BigInt(normalizedCommitment.amountBoundStroops)) {
        throw new Error(`MPP quote amount ${amount} exceeds commitment bound ${normalizedCommitment.amountBoundStroops}`);
      }
      challenge = offer;
      expiresMs = expiry;
      break;
    } catch (error) { rejection ??= error; }
  }
  if (!challenge) throw rejection;

  const { authorizationHeader } = await createVaultMppCredential({
    challenge,
    vaultContractId,
    agentSecret,
    invoiceId,
    rpcUrl,
  });

  if (expiresMs !== null && Date.now() >= expiresMs) throw new Error('MPP quote expired before sending payment.');
  let paid;
  try {
    paid = await fetchImpl(target.href, {
      method: 'GET',
      redirect: 'error',
      headers: { Authorization: authorizationHeader },
    });
  } catch (err) {
    // The signature already left this process, so the merchant may still settle it.
    throw Object.assign(new Error(
      `No response after the signed MPP payment was sent: ${err?.message || err}`,
      { cause: err },
    ), { paymentUncertain: true });
  }

  // Salvage `Payment-Receipt` BEFORE reading response body so stream errors never lose settlement proof.
  const receiptHeader = paid.headers.get('payment-receipt');
  let receipt = null;
  let receiptParseError = null;
  if (receiptHeader) {
    try {
      receipt = deserializeMppReceipt(receiptHeader);
    } catch (err) {
      receiptParseError = err;
    }
  }

  let text;
  try {
    text = await readBoundedText(paid, maxBodyBytes);
  } catch (err) {
    const deliveryErr = new Error(
      `MPP response body stream failed after HTTP ${paid.status}: ${err?.message || err}`,
      { cause: err },
    );
    deliveryErr.status = paid.status;
    deliveryErr.receipt = receipt;
    deliveryErr.txHash = receipt?.reference ?? null;
    deliveryErr.paymentUncertain = true; // the signed payment was sent and its answer is unreadable
    throw deliveryErr;
  }

  if (paid.status === 200 && receiptParseError) {
    const err = new Error(`Malformed MPP Payment-Receipt header: ${receiptParseError.message}`);
    err.status = 502;
    err.paymentUncertain = true;
    throw err;
  }

  const body = parseBody(text);
  // A proxy can replace the shop's receipt with its own 4xx after the payment settles. 402 is the shop's own refusal.
  const unexplained = paid.status >= 400 && paid.status < 500 && paid.status !== 402 && body?.paymentUncertain !== false;
  const paymentUncertain = !receipt && (body?.paymentUncertain === true || unexplained);
  const uncertainHash = paymentUncertain && /^[0-9a-f]{64}$/.test(body?.txHash) ? body.txHash : null;

  return {
    status: paid.status,
    protocol: 'mpp',
    challengeId: challenge.id,
    receipt,
    txHash: receipt?.reference ?? uncertainHash,
    ...(paymentUncertain ? { paymentUncertain, ...(invoiceId ? { invoiceId } : {}) } : {}),
    body,
  };
}

class PaymentExpired extends Error {
  constructor(reasonCode, message) {
    super(message);
    this.reasonCode = reasonCode;
  }
}

class RpcTransportError extends Error {
  constructor(step, cause) {
    super(`Soroban RPC unavailable during ${step}: ${cause?.message || cause}`);
    this.name = 'RpcTransportError';
    this.cause = cause;
  }
}

/**
 * Start a spec-compliant MPP `stellar/charge` sponsored server (`WWW-Authenticate: Payment` +
 * `Payment-Receipt`) that supports BOTH classic `G...` accounts AND Protocol 30 `C...` Smart-Account Vaults!
 */
export async function startLocalMppChargeServer({
  feePayerSecret,
  recipient,
  currency,
  amountStroops,
  network = TESTNET_CAIP2,
  rpcUrl,
  secretKey = crypto.randomBytes(32).toString('hex'),
  maxFeeStroops = 200_000,
  challengeTtlMs = 180_000,
  maxTrackedChallenges = 4_096,
  resourcePayload = { ok: true, signal: 'BTC-XLM +1.84% · Dual-Protocol MPP Verified' },
  host = '127.0.0.1',
  port = 0,
  invoices = null, // createInvoiceDesk() from sdk/merchant-invoices.mjs lets the shop issue vault invoices itself
}) {
  const caip2 = normalizeCaip2(network);
  const networkPassphrase = passphraseForNetwork(caip2);
  const resolvedRpcUrl = resolveMppRpcUrl(caip2, rpcUrl);
  const feePayerKP = Keypair.fromSecret(feePayerSecret);
  const rpcServer = new rpc.Server(resolvedRpcUrl, { timeout: 30_000 });
  // Map<challengeId, { state: 'in_flight' | 'ambiguous' | 'settled', txHash, receipt, body, retainUntilMs }>
  const challengeLedger = new Map();
  const usedHashes = new Map();

  function pruneStaleEntries(now = Date.now()) {
    for (const [id, entry] of challengeLedger) {
      if (entry.state !== 'in_flight' && entry.retainUntilMs <= now) challengeLedger.delete(id);
    }
    for (const [h, retainUntilMs] of usedHashes) {
      if (retainUntilMs <= now) usedHashes.delete(h);
    }
    while (challengeLedger.size > maxTrackedChallenges) {
      const oldest = challengeLedger.keys().next().value;
      if (!oldest) break;
      challengeLedger.delete(oldest);
    }
  }

  function makeFreshChallengeHeader(realm) {
    const expires = new Date(Date.now() + challengeTtlMs).toISOString();
    return serializeMppChallenge(createMppStellarChargeChallenge({
      realm,
      amountStroops: String(amountStroops),
      currency,
      recipient,
      externalId: crypto.randomUUID(), // two quotes in one millisecond must not share an id
      network: caip2,
      feePayer: true,
      description: 'AgentPay Guard MPP Sponsored Smart-Account Charge',
      expires,
      secretKey,
    }));
  }

  function sendProblem(res, status, realm, slug, title, detail, extra = {}) {
    if (status === 402) {
      res.setHeader('WWW-Authenticate', makeFreshChallengeHeader(realm));
    }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', PROBLEM_CONTENT_TYPE);
    return res.status(status).send(JSON.stringify({
      type: `https://coby245.github.io/agentpay-guard/problems/${slug}`,
      title,
      status,
      detail,
      ...extra,
    }));
  }

  const app = express();
  app.get('/mpp/signal', async (req, res) => {
    pruneStaleEntries();
    const realm = req.headers.host || `${host}`;
    const authHeader = req.headers.authorization;
    if (!authHeader) {
      res.setHeader('WWW-Authenticate', makeFreshChallengeHeader(realm));
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', PROBLEM_CONTENT_TYPE);
      return res.status(402).send(JSON.stringify({
        type: 'https://paymentauth.org/problems/payment-required',
        title: 'Payment Required',
        status: 402,
        detail: 'Provide an MPP stellar/charge credential in Authorization: Payment.',
      }));
    }

    let credential;
    try {
      credential = deserializeMppCredential(authHeader);
    } catch (err) {
      return sendProblem(res, 400, realm, 'invalid-mpp-credential', 'Malformed MPP Credential', err.message);
    }

    const { challenge, payload, source } = credential;
    let expectedId;
    try {
      expectedId = computeMppChallengeId(challenge, secretKey);
    } catch (err) {
      return sendProblem(res, 400, realm, 'invalid-mpp-credential', 'Malformed MPP Challenge', err.message);
    }
    if (challenge.id !== expectedId) {
      return sendProblem(res, 402, realm, 'mpp-verification-failed', 'Invalid MPP Challenge ID', 'Invalid or tampered MPP challenge HMAC id', {
        reasonCode: 'challenge_hmac_mismatch',
      });
    }
    let expiresMs = null;
    try {
      expiresMs = parseChallengeExpiresMs(challenge.expires);
    } catch (err) {
      return sendProblem(res, 402, realm, 'mpp-verification-failed', 'Malformed MPP Challenge Expiry', err.message, {
        reasonCode: 'challenge_expiry_malformed',
      });
    }
    const existing = challengeLedger.get(challenge.id);
    if (existing) {
      if (existing.state === 'ambiguous' && existing.txHash) {
        try {
          const check = await rpcServer.getTransaction(existing.txHash);
          if (check.status === 'SUCCESS' || check.status === 'FAILED') {
            confirmFeePayerTransaction(caip2, feePayerKP.publicKey(), existing.txHash);
          }
          if (check.status === 'SUCCESS') {
            const receipt = {
              method: 'stellar',
              reference: existing.txHash,
              status: 'success',
              timestamp: new Date().toISOString(),
            };
            const body = {
              ...resourcePayload,
              mppSettlement: {
                txHash: existing.txHash,
                payerVault: existing.payerVault,
                sponsoredBy: feePayerKP.publicKey(),
                reconciledRetry: true,
              },
            };
            existing.state = 'settled';
            existing.receipt = receipt;
            existing.body = body;
            res.setHeader('Payment-Receipt', serializeMppReceipt(receipt));
            res.setHeader('Cache-Control', 'no-store');
            return res.status(200).json(body);
          }
          if (check.status === 'FAILED') {
            existing.state = 'failed';
            challengeLedger.delete(challenge.id);
            usedHashes.delete(existing.txHash);
            return sendProblem(res, 402, realm, 'mpp-verification-failed', 'Payment failed',
              `Transaction ${existing.txHash} failed.`, { reasonCode: 'verification_failed' });
          } else {
            return sendProblem(
              res,
              504,
              realm,
              'payment-outcome-uncertain',
              'MPP Settlement Still Pending Confirmation',
              `Transaction ${existing.txHash} is still ${check.status} on Soroban RPC; verify before issuing a new payment.`,
              { paymentUncertain: true, txHash: existing.txHash, reasonCode: 'settlement_pending' },
            );
          }
        } catch (rpcErr) {
          return sendProblem(res, 502, realm, 'rpc-unavailable', 'Soroban RPC Unavailable', rpcErr.message, {
            paymentUncertain: true,
            txHash: existing.txHash,
          });
        }
      } else if (existing.state === 'in_flight') {
        return sendProblem(res, 402, realm, 'mpp-challenge-replay', 'MPP Challenge Concurrent Replay Rejected', 'MPP challenge is already in flight', {
          reasonCode: 'challenge_in_flight',
        });
      } else if (existing.state === 'settled') {
        return sendProblem(res, 402, realm, 'mpp-challenge-replay', 'MPP Challenge Replay Rejected', 'MPP challenge already used (replay rejected)', {
          reasonCode: 'challenge_already_settled',
          settledTxHash: existing.txHash,
        });
      }
    }

    if (expiresMs !== null && Date.now() >= expiresMs) {
      return sendProblem(res, 402, realm, 'mpp-challenge-expired', 'MPP Challenge Expired', 'MPP challenge expired; retry with the fresh WWW-Authenticate challenge.', {
        reasonCode: 'challenge_expired',
      });
    }
    if (payload?.type !== 'transaction' || typeof payload.transaction !== 'string') {
      return sendProblem(res, 400, realm, 'invalid-mpp-credential', 'Unsupported MPP Credential Payload', 'Expected pull-mode transaction credential');
    }

    const retainUntilMs = Math.max(Date.now() + 600_000, (expiresMs ?? Date.now()) + 300_000);
    const slot = { state: 'in_flight', txHash: null, payerVault: null, receipt: null, body: null, retainUntilMs };
    challengeLedger.set(challenge.id, slot);

    let release, maxTime;
    try {
      const did = parseStellarDidPkh(source);
      if (did.network !== caip2) throw new Error('Credential DID network mismatch');
      slot.payerVault = did.address;

      const clientEnv = xdr.TransactionEnvelope.fromXDR(payload.transaction, 'base64');
      const clientTx = new Transaction(clientEnv, networkPassphrase);
      if (clientTx.source !== ALL_ZEROS_PLACEHOLDER) {
        throw new Error('Expected ALL_ZEROS placeholder source on sponsored MPP charge');
      }
      if (expiresMs !== null) {
        const expSec = Math.floor(expiresMs / 1000);
        const maxTime = Number(clientTx.timeBounds?.maxTime ?? 0);
        if (!clientTx.timeBounds || maxTime <= 0 || maxTime > expSec) {
          throw new Error('Sponsored MPP transaction requires finite timeBounds.maxTime within challenge expiry');
        }
      }

      const expected = {
        currency,
        from: did.address,
        to: recipient,
        amount: BigInt(amountStroops),
      };
      verifyEnvelopeSingleTransferOp(clientTx, expected);

      const checkExpiry = () => {
        if (expiresMs !== null && Date.now() >= expiresMs) {
          throw new PaymentExpired('challenge_expired', 'The MPP challenge expired. Request a new quote.');
        }
        if (!withinTimeBounds(clientTx.timeBounds)) {
          throw new PaymentExpired('transaction_expired', 'The transaction is outside its time bounds. Request a new quote.');
        }
      };
      release = await acquireFeePayer(caip2, feePayerKP.publicKey());
      checkExpiry();
      const sponsorAcc = await rpcServer.getAccount(feePayerKP.publicKey()).catch((e) => {
        throw new RpcTransportError('getAccount', e);
      });
      const origSeq = sponsorAcc.sequenceNumber();
      const op0 = clientTx.operations[0];
      if (!(op0?.auth?.length > 0)) {
        throw new Error('Sponsored MPP transaction carries 0 Soroban authorization entries');
      }
      const rebuiltOp = Operation.invokeHostFunction({ func: op0.func, auth: op0.auth });

      const simBuilder = new TransactionBuilder(sponsorAcc, {
        fee: BASE_FEE,
        networkPassphrase,
        ...(clientTx.timeBounds ? { timebounds: clientTx.timeBounds } : {}),
      }).addOperation(rebuiltOp);
      if (!clientTx.timeBounds) simBuilder.setTimeout(120);
      const simTx = simBuilder.build();

      const sim = await rpcServer.simulateTransaction(simTx, undefined, 'enforce').catch((e) => {
        throw new RpcTransportError('simulateTransaction', e);
      });
      if (rpc.Api.isSimulationError(sim)) {
        throw new Error(`Soroban enforce simulation rejected transfer: ${String(sim.error).split('\n', 1)[0]}`);
      }
      verifySimulatedTransferEvents(sim.events, {
        ...expected,
        serverAddress: feePayerKP.publicKey(),
      });

      const submitBuilder = new TransactionBuilder(new Account(feePayerKP.publicKey(), origSeq), {
        fee: BASE_FEE,
        networkPassphrase,
        ...(clientTx.timeBounds ? { timebounds: clientTx.timeBounds } : {}),
      }).addOperation(rebuiltOp);
      if (!clientTx.timeBounds) submitBuilder.setTimeout(120);
      const preparedTx = rpc.assembleTransaction(submitBuilder.build(), sim).build();
      if (Number(preparedTx.fee) > maxFeeStroops) {
        throw new Error(`Settlement fee ${preparedTx.fee} exceeds maxFeeStroops ${maxFeeStroops}`);
      }
      checkExpiry();
      maxTime = Number(preparedTx.timeBounds.maxTime);
      preparedTx.sign(feePayerKP);

      const txHash = Buffer.from(preparedTx.hash()).toString('hex');
      if (usedHashes.has(txHash)) throw new Error('Transaction hash replay rejected');
      usedHashes.set(txHash, retainUntilMs);
      slot.txHash = txHash;
      slot.state = 'ambiguous';

      const sent = await rpcServer.sendTransaction(preparedTx).catch((e) => {
        throw new RpcTransportError('sendTransaction', e);
      });
      if (sent.status === 'ERROR' || sent.status === 'TRY_AGAIN_LATER') {
        slot.state = 'in_flight';
        usedHashes.delete(txHash);
        throw new Error(`sendTransaction returned ${sent.status}`);
      }
      if (sent.status !== 'PENDING' && sent.status !== 'DUPLICATE') {
        throw new Error(`sendTransaction returned ${sent.status}`);
      }

      let status = await rpcServer.getTransaction(txHash).catch((e) => {
        throw new RpcTransportError('getTransaction', e);
      });
      for (let i = 0; i < 30 && status.status === 'NOT_FOUND'; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        status = await rpcServer.getTransaction(txHash).catch((e) => {
          throw new RpcTransportError('getTransaction', e);
        });
      }
      if (status.status === 'FAILED') {
        slot.state = 'in_flight';
        usedHashes.delete(txHash);
        throw new Error(`On-chain MPP settlement FAILED (${txHash})`);
      }
      if (status.status !== 'SUCCESS') {
        return sendProblem(
          res,
          504,
          realm,
          'payment-outcome-uncertain',
          'MPP Settlement Confirmation Timed Out',
          `Transaction ${txHash} is still ${status.status}; retry with the same challenge or reconcile on Horizon before re-paying.`,
          { paymentUncertain: true, txHash, reasonCode: 'settlement_confirmation_timeout' },
        );
      }

      const receipt = {
        method: 'stellar',
        reference: txHash,
        status: 'success',
        timestamp: new Date().toISOString(),
      };
      const body = {
        ...resourcePayload,
        mppSettlement: {
          txHash,
          payerVault: did.address,
          sponsoredBy: feePayerKP.publicKey(),
        },
      };
      slot.state = 'settled';
      slot.receipt = receipt;
      slot.body = body;
      res.setHeader('Payment-Receipt', serializeMppReceipt(receipt));
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json(body);
    } catch (err) {
      if (slot.state !== 'ambiguous') {
        challengeLedger.delete(challenge.id);
      }
      if (err instanceof FeePayerBusy) {
        return sendProblem(res, 503, realm, 'fee-payer-busy', 'Fee Payer Busy', err.message, {
          reasonCode: 'fee_payer_busy', paymentUncertain: false,
        });
      }
      if (err instanceof PaymentExpired) {
        return sendProblem(res, 402, realm, 'mpp-challenge-expired', 'Payment Expired', err.message, {
          reasonCode: err.reasonCode,
        });
      }
      if (err instanceof RpcTransportError) {
        return sendProblem(
          res,
          502,
          realm,
          'rpc-unavailable',
          'Soroban RPC Unavailable',
          err.message,
          slot.state === 'ambiguous' && slot.txHash ? { paymentUncertain: true, txHash: slot.txHash } : {},
        );
      }
      const sorobanErr = classifySorobanContractError(err);
      const reasonCode = sorobanErr?.code === 'InvoiceAlreadyUsed'
        ? 'invoice_already_used'
        : sorobanErr?.code === 'MerchantCapExceeded'
          ? 'merchant_cap_exceeded'
          : sorobanErr?.code === 'Paused'
            ? 'vault_paused'
            : sorobanErr?.code === 'AgentSignerNotSet'
              ? 'agent_signer_not_set'
              : sorobanErr?.code === 'InvoiceCancelled'
                ? 'invoice_cancelled'
                : 'verification_failed';
      return sendProblem(
        res,
        402,
        realm,
        'mpp-verification-failed',
        'MPP Smart-Account Verification Failed',
        err.message || String(err),
        {
          reasonCode,
          ...(sorobanErr ? { sorobanErrorCode: sorobanErr.sorobanErrorCode, sorobanErrorName: sorobanErr.code } : {}),
          ...(slot.state === 'ambiguous' && slot.txHash ? { paymentUncertain: true, txHash: slot.txHash } : {}),
        },
      );
    } finally {
      release?.(slot.state === 'ambiguous' ? maxTime : 0, slot.txHash);
    }
  });

  if (invoices) {
    let waiting = 0;
    app.post(invoices.path, express.json({ limit: '8kb' }), async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      // Preserve the invoice desk's admission limit while waiting on other users of the account.
      if (waiting >= 8) return res.status(409).json({ ok: false, code: 'Busy' });
      waiting++;
      try {
        // The merchant signs invoices, even when another account sponsors the transfers.
        const result = await withInvoiceFeePayer(caip2, recipient, () => invoices.issue(req.body));
        res.status(result.ok ? 200 : 409).json(result);
      } catch (err) {
        if (err instanceof FeePayerBusy) {
          return res.status(503).json({ ok: false, code: 'Busy', detail: 'The shop is busy. Try again later.' });
        }
        // No money moves when an invoice is registered, so the buyer can simply ask again.
        res.status(503).json({ ok: false, code: 'InvoiceNotConfirmed' });
      } finally {
        waiting--;
      }
    }, (err, req, res, next) => { res.status(400).json({ ok: false, code: 'InvalidRequest' }); });
  }

  const server = createServer(app);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.off('error', reject); resolve(); });
  });
  const bound = server.address();
  return {
    url: `http://${host}:${bound.port}/mpp/signal`,
    feePayerPublicKey: feePayerKP.publicKey(),
    close: () => new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}
