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
import {
  computeMppChallengeId,
  createMppStellarChargeChallenge,
  deserializeMppChallenge,
  deserializeMppCredential,
  deserializeMppReceipt,
  serializeMppChallenge,
  serializeMppCredential,
  serializeMppReceipt,
} from '../sdk/mpp-wire.mjs';
import { computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';
import { createVaultSmartSigner } from './vault-signer.mjs';

const sdk = createRequire(import.meta.url)('@stellar/stellar-sdk');
const {
  Account, Address, BASE_FEE, Contract, Keypair, Networks, Operation, StrKey, Transaction, TransactionBuilder,
  nativeToScVal, rpc, scValToNative, xdr,
} = sdk;

export const ALL_ZEROS_PLACEHOLDER = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
export const TESTNET_CAIP2 = 'stellar:testnet';
export const PUBNET_CAIP2 = 'stellar:pubnet';
export const DEFAULT_TESTNET_RPC = 'https://soroban-testnet.stellar.org';

const xdrType = (v) => (typeof v?.switch === 'function' ? v.switch().name : (v?.name ?? v?.type));
const xdrField = (obj, k) => (typeof obj?.[k] === 'function' ? obj[k]() : obj?.[k]);
const xdrText = (v) => (v instanceof Uint8Array ? Buffer.from(v).toString('utf8') : String(v ?? ''));

function passphraseForNetwork(caip2) {
  if (caip2 === PUBNET_CAIP2 || caip2 === 'pubnet' || caip2 === 'mainnet') return Networks.PUBLIC;
  if (caip2 === TESTNET_CAIP2 || caip2 === 'testnet') return Networks.TESTNET;
  throw new TypeError(`Unsupported Stellar MPP network "${caip2}"`);
}

function normalizeCaip2(network) {
  if (network === 'testnet' || network === TESTNET_CAIP2) return TESTNET_CAIP2;
  if (network === 'pubnet' || network === 'mainnet' || network === PUBNET_CAIP2) return PUBNET_CAIP2;
  throw new TypeError(`Unsupported Stellar MPP network "${network}"`);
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
  for (const raw of events ?? []) {
    const ev = typeof raw?.event === 'function' ? raw.event() : (raw?.event ?? raw);
    const evType = xdrType(xdrField(ev, 'type'));
    if (evType !== 'contract') continue;
    const bodyV0 = xdrField(xdrField(ev, 'body'), 'v0');
    const topics = xdrField(bodyV0, 'topics') ?? [];
    if (topics.length < 3) continue;
    const t0 = scValToNative(topics[0]);
    if (String(t0) !== 'transfer') continue;
    const from = Address.fromScVal(topics[1]).toString();
    const to = Address.fromScVal(topics[2]).toString();
    const dataNative = scValToNative(xdrField(bodyV0, 'data'));
    const amount = typeof dataNative === 'object' && dataNative !== null && 'amount' in dataNative
      ? BigInt(dataNative.amount)
      : BigInt(dataNative);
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

/**
 * Build a sponsored pull-mode MPP `Authorization: Payment ...` header signed by the
 * zero-balance agent Ed25519 key for a Protocol 30 Smart-Account Vault (`C...`).
 */
export async function createVaultMppCredential({
  challenge,
  vaultContractId,
  agentSecret,
  invoiceId,
  rpcUrl = DEFAULT_TESTNET_RPC,
  timeoutSeconds = 120,
}) {
  if (challenge?.method !== 'stellar' || challenge?.intent !== 'charge') {
    throw new Error('Expected a stellar/charge MPP challenge');
  }
  const req = challenge.request;
  if (req?.methodDetails?.feePayer !== true) {
    throw new Error('Smart-Account Vault with 0-XLM agent requires server-sponsored MPP charge (feePayer=true)');
  }
  const caip2 = normalizeCaip2(req.methodDetails?.network ?? TESTNET_CAIP2);
  const networkPassphrase = passphraseForNetwork(caip2);
  const amount = BigInt(req.amount);
  if (amount <= 0n) throw new RangeError('MPP challenge amount must be positive');

  const signer = createVaultSmartSigner({ vaultContractId, agentSecret, invoiceId, networkPassphrase });
  const server = new rpc.Server(rpcUrl);

  const placeholder = new Account(ALL_ZEROS_PLACEHOLDER, '0');
  const token = new Contract(req.currency);
  const op = token.call(
    'transfer',
    new Address(vaultContractId).toScVal(),
    new Address(req.recipient).toScVal(),
    nativeToScVal(amount, { type: 'i128' }),
  );

  const expiresSec = challenge.expires ? Math.floor(new Date(challenge.expires).getTime() / 1000) : null;
  const builder = new TransactionBuilder(placeholder, { fee: BASE_FEE, networkPassphrase }).addOperation(op);
  if (expiresSec) builder.setTimebounds(0, expiresSec);
  else builder.setTimeout(timeoutSeconds);

  const unsignedTx = builder.build();
  const [prepared, latest] = await Promise.all([
    server.prepareTransaction(unsignedTx),
    server.getLatestLedger(),
  ]);
  const validUntilLedger = latest.sequence + 30;

  const expected = { currency: req.currency, from: vaultContractId, to: req.recipient, amount };
  verifyEnvelopeSingleTransferOp(prepared, expected);

  const env = prepared.toEnvelope();
  const v1Tx = xdrField(xdrField(env, 'v1'), 'tx');
  const ops = xdrField(v1Tx, 'operations');
  const invokeOp = xdrField(xdrField(ops[0], 'body'), 'invokeHostFunctionOp');
  const authEntries = xdrField(invokeOp, 'auth') ?? [];
  if (authEntries.length === 0) {
    throw new Error('Simulation returned 0 Soroban authorization entries for vault transfer');
  }

  for (let i = 0; i < authEntries.length; i++) {
    assertSingleExactTransferInvocation(xdrField(authEntries[i], 'rootInvocation'), expected);
    authEntries[i] = await signer.authorizeEntry(authEntries[i], null, validUntilLedger, networkPassphrase);
  }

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
  rpcUrl = DEFAULT_TESTNET_RPC,
  fetchImpl = globalThis.fetch,
  maxAmountAtomic = null,
  expectedPayTo = null,
  expectedAsset = null,
  expectedNetwork = TESTNET_CAIP2,
  commitment = null,
  approvedCommitmentHash = null,
}) {
  const target = new URL(url);
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) {
    throw new TypeError('Expected an HTTP(S) URL without embedded credentials');
  }
  if (commitment && approvedCommitmentHash) {
    const candidateHash = computePurchaseCommitment(commitment);
    if (candidateHash !== approvedCommitmentHash) {
      throw new Error('Pre-sign MandateMismatch: candidate commitment differs from buyer-approved commitment');
    }
  }

  const unpaid = await fetchImpl(target.href, { method: 'GET', redirect: 'error' });
  await unpaid.body?.cancel?.();
  if (unpaid.status !== 402) throw new Error(`Expected HTTP 402, received HTTP ${unpaid.status}`);
  const wwwAuth = unpaid.headers.get('www-authenticate');
  if (!wwwAuth) throw new Error('HTTP 402 response missing WWW-Authenticate Payment challenge');

  const challenge = deserializeMppChallenge(wwwAuth);
  if (challenge.method !== 'stellar' || challenge.intent !== 'charge') {
    throw new Error(`Unsupported MPP method/intent: ${challenge.method}/${challenge.intent}`);
  }
  const req = challenge.request;
  const quotedNetwork = normalizeCaip2(req.methodDetails?.network ?? TESTNET_CAIP2);
  const quotedAmount = BigInt(req.amount);

  if (expectedNetwork && quotedNetwork !== normalizeCaip2(expectedNetwork)) {
    throw new Error(`MPP quote network "${quotedNetwork}" does not match expected "${expectedNetwork}"`);
  }
  if (expectedAsset && req.currency !== expectedAsset) {
    throw new Error(`MPP quote currency "${req.currency}" does not match expected "${expectedAsset}"`);
  }
  if (expectedPayTo && req.recipient !== expectedPayTo) {
    throw new Error(`MPP quote recipient "${req.recipient}" does not match expected "${expectedPayTo}"`);
  }
  if (maxAmountAtomic !== null && quotedAmount > BigInt(maxAmountAtomic)) {
    throw new Error(`MPP quote amount ${quotedAmount} exceeds maxAmountAtomic ${maxAmountAtomic}`);
  }
  if (commitment && quotedAmount > BigInt(commitment.amountBoundStroops)) {
    throw new Error(`MPP quote amount ${quotedAmount} exceeds commitment bound ${commitment.amountBoundStroops}`);
  }

  const { authorizationHeader } = await createVaultMppCredential({
    challenge,
    vaultContractId,
    agentSecret,
    invoiceId,
    rpcUrl,
  });

  const paid = await fetchImpl(target.href, {
    method: 'GET',
    redirect: 'error',
    headers: { Authorization: authorizationHeader },
  });
  const text = await paid.text();
  const receiptHeader = paid.headers.get('payment-receipt');
  const receipt = receiptHeader ? deserializeMppReceipt(receiptHeader) : null;
  let body = text;
  try { body = JSON.parse(text); } catch { /* plain text */ }

  return {
    status: paid.status,
    protocol: 'mpp',
    challengeId: challenge.id,
    receipt,
    txHash: receipt?.reference ?? null,
    body,
  };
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
  rpcUrl = DEFAULT_TESTNET_RPC,
  secretKey = crypto.randomBytes(32).toString('hex'),
  maxFeeStroops = 200_000,
  resourcePayload = { ok: true, signal: 'BTC-XLM +1.84% · Dual-Protocol MPP Verified' },
  host = '127.0.0.1',
  port = 0,
}) {
  const caip2 = normalizeCaip2(network);
  const networkPassphrase = passphraseForNetwork(caip2);
  const feePayerKP = Keypair.fromSecret(feePayerSecret);
  const rpcServer = new rpc.Server(rpcUrl);
  const usedChallenges = new Set();
  const usedHashes = new Set();

  const app = express();
  app.get('/mpp/signal', async (req, res) => {
    const realm = req.headers.host || `${host}`;
    const authHeader = req.headers.authorization;
    if (!authHeader) {
      const expires = new Date(Date.now() + 180_000).toISOString();
      const challenge = createMppStellarChargeChallenge({
        realm,
        amountStroops: String(amountStroops),
        currency,
        recipient,
        network: caip2,
        feePayer: true,
        description: 'AgentPay Guard MPP Sponsored Smart-Account Charge',
        expires,
        secretKey,
      });
      res.setHeader('WWW-Authenticate', serializeMppChallenge(challenge));
      res.setHeader('Cache-Control', 'no-store');
      return res.status(402).json({
        type: 'https://paymentauth.org/problems/payment-required',
        title: 'Payment Required',
        status: 402,
        detail: 'Provide an MPP stellar/charge credential in Authorization: Payment.',
      });
    }

    let credential;
    try {
      credential = deserializeMppCredential(authHeader);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }

    const { challenge, payload, source } = credential;
    const expectedId = computeMppChallengeId(challenge, secretKey);
    if (challenge.id !== expectedId) {
      return res.status(402).json({ error: 'Invalid or tampered MPP challenge HMAC id' });
    }
    if (challenge.expires && Date.now() > new Date(challenge.expires).getTime()) {
      return res.status(402).json({ error: 'MPP challenge expired' });
    }
    if (usedChallenges.has(challenge.id)) {
      return res.status(402).json({ error: 'MPP challenge already used (replay rejected)' });
    }
    if (payload?.type !== 'transaction' || typeof payload.transaction !== 'string') {
      return res.status(400).json({ error: 'Expected pull-mode transaction credential' });
    }

    usedChallenges.add(challenge.id);
    let broadcastReachedNetwork = false;
    try {
      const did = parseStellarDidPkh(source);
      if (did.network !== caip2) throw new Error('Credential DID network mismatch');

      const clientEnv = xdr.TransactionEnvelope.fromXDR(payload.transaction, 'base64');
      const clientTx = new Transaction(clientEnv, networkPassphrase);
      if (clientTx.source !== ALL_ZEROS_PLACEHOLDER) {
        throw new Error('Expected ALL_ZEROS placeholder source on sponsored MPP charge');
      }
      if (challenge.expires && clientTx.timeBounds) {
        const expSec = Math.floor(new Date(challenge.expires).getTime() / 1000);
        if (Number(clientTx.timeBounds.maxTime) > expSec) {
          throw new Error('Transaction timeBounds.maxTime exceeds challenge expiry');
        }
      }

      const expected = {
        currency,
        from: did.address,
        to: recipient,
        amount: BigInt(amountStroops),
      };
      verifyEnvelopeSingleTransferOp(clientTx, expected);

      // Rebuild outer envelope with server feePayer and simulate in ENFORCE auth mode!
      // For `C...` Smart-Account Vaults, Soroban executes `CustomAccountInterface::__check_auth`
      // on-chain against live ledger state (verifying agent Ed25519 signature, mandate hash, caps, & cancellation)!
      const sponsorAcc = await rpcServer.getAccount(feePayerKP.publicKey());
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

      const sim = await rpcServer.simulateTransaction(simTx, undefined, 'enforce');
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
      preparedTx.sign(feePayerKP);

      const txHash = Buffer.from(preparedTx.hash()).toString('hex');
      if (usedHashes.has(txHash)) throw new Error('Transaction hash replay rejected');
      usedHashes.add(txHash);

      const sent = await rpcServer.sendTransaction(preparedTx);
      broadcastReachedNetwork = sent.status === 'PENDING' || sent.status === 'DUPLICATE';
      if (sent.status !== 'PENDING') {
        throw new Error(`sendTransaction returned ${sent.status}`);
      }

      let status = await rpcServer.getTransaction(txHash);
      for (let i = 0; i < 30 && status.status === 'NOT_FOUND'; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        status = await rpcServer.getTransaction(txHash);
      }
      if (status.status !== 'SUCCESS') {
        throw new Error(`On-chain MPP settlement ended with status ${status.status}`);
      }

      const receipt = {
        method: 'stellar',
        reference: txHash,
        status: 'success',
        timestamp: new Date().toISOString(),
      };
      res.setHeader('Payment-Receipt', serializeMppReceipt(receipt));
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({
        ...resourcePayload,
        mppSettlement: {
          txHash,
          payerVault: did.address,
          sponsoredBy: feePayerKP.publicKey(),
        },
      });
    } catch (err) {
      if (!broadcastReachedNetwork) usedChallenges.delete(challenge.id);
      return res.status(402).json({
        type: 'https://coby245.github.io/agentpay-guard/problems/mpp-verification-failed',
        title: 'MPP Smart-Account Verification Failed',
        status: 402,
        detail: err.message || String(err),
      });
    }
  });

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
