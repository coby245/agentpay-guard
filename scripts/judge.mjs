// Judge bootstrap — one command from a fresh clone, no Rust, no .env:
//
//   npm install && npm run judge
//
// Creates fresh Stellar TESTNET wallets (owner/agent/merchant), funds them
// via Friendbot, uploads the committed contract wasm
// (contracts/allowance-guard.wasm, sha256 pinned below), deploys an
// invoice-only vault, registers a buyer mandate over a canonical purchase
// commitment, then runs the proof:
//   1. direct spend()                 -> rejected InvoiceOnlyMode
//   2. invoice for a tampered SKU     -> rejected MandateMismatch
//   3. mandate invoice register       -> tx
//   4. exact invoice payment 1.5 XLM  -> tx
//   5. replay same invoice            -> rejected InvoiceAlreadyUsed
// Prints every tx hash + explorer link, writes judge-evidence.json
// (gitignored). Exits non-zero if any expectation fails. Testnet only;
// the throwaway secrets are never printed or persisted.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as StellarSdk from '@stellar/stellar-sdk';
import {
  rpc, NATIVE_SAC, invokeContract, addr, i128,
  registerMandate, registerInvoice, spendInvoice, contractSpend,
  latestLedger, readMandate,
} from '../src/contract.mjs';
import {
  premiumSignalCommitment, computePurchaseCommitment,
} from '../sdk/purchase-commitment.mjs';

const EXPECTED_WASM_SHA256 =
  'a7d6f6180ab4fac27a5dedf80c335575c551d39b18acf6a02fdb10c3c096f9aa';
const EXPLORER = 'https://stellar.expert/explorer/testnet/tx/';
const step = (n, label, detail) => console.log(`[${n}] ${label}${detail ? ` — ${detail}` : ''}`);

async function fund(kp, label) {
  const res = await fetch(`https://friendbot.stellar.org/?addr=${kp.publicKey()}`);
  if (!res.ok) throw new Error(`Friendbot failed for ${label}: HTTP ${res.status}`);
  // Wait until Horizon/RPC sees the account.
  for (let i = 0; i < 30; i++) {
    try { await rpc.getAccount(kp.publicKey()); return; }
    catch { await new Promise((r) => setTimeout(r, 2000)); }
  }
  throw new Error(`account ${label} not visible after Friendbot`);
}

async function submit(signer, operation, label) {
  const account = await rpc.getAccount(signer.publicKey());
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: '1000000', networkPassphrase: StellarSdk.Networks.TESTNET,
  }).addOperation(operation).setTimeout(120).build();
  const sim = await rpc.simulateTransaction(tx);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    throw new Error(`${label} simulation failed: ${sim.error}`);
  }
  const prepared = StellarSdk.rpc.assembleTransaction(tx, sim).build();
  prepared.sign(signer);
  const sent = await rpc.sendTransaction(prepared);
  if (sent.status === 'ERROR') throw new Error(`${label} send failed`);
  let result = await rpc.getTransaction(sent.hash);
  for (let i = 0; i < 30 && result.status === 'NOT_FOUND'; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    result = await rpc.getTransaction(sent.hash);
  }
  if (result.status !== 'SUCCESS') throw new Error(`${label} tx ${result.status} ${sent.hash}`);
  return { txHash: sent.hash, returnValue: result.returnValue };
}

const started = Date.now();
const owner = StellarSdk.Keypair.random();
const agent = StellarSdk.Keypair.random();
const merchant = StellarSdk.Keypair.random();
console.log('AgentPay Guard — judge bootstrap (Stellar testnet, fresh wallets)');
console.log(`owner    ${owner.publicKey()}`);
console.log(`agent    ${agent.publicKey()}`);
console.log(`merchant ${merchant.publicKey()}`);
await Promise.all([fund(owner, 'owner'), fund(agent, 'agent'), fund(merchant, 'merchant')]);
step('setup', '3 testnet wallets funded via Friendbot');

const wasmPath = path.resolve(process.cwd(), 'contracts/allowance-guard.wasm');
const wasm = fs.readFileSync(wasmPath);
const wasmHash = crypto.createHash('sha256').update(wasm).digest();
if (wasmHash.toString('hex') !== EXPECTED_WASM_SHA256) {
  throw new Error(`wasm sha256 mismatch: ${wasmHash.toString('hex')} != ${EXPECTED_WASM_SHA256}`);
}
const upload = await submit(owner, StellarSdk.Operation.uploadContractWasm({ wasm }), 'upload wasm');
step('deploy', 'wasm uploaded', `${upload.txHash} ${EXPLORER}${upload.txHash}`);

const create = await submit(owner, StellarSdk.Operation.createCustomContract({
  address: StellarSdk.Address.fromString(owner.publicKey()),
  wasmHash, salt: crypto.randomBytes(32),
  constructorArgs: [addr(owner.publicKey()), addr(agent.publicKey()), addr(NATIVE_SAC),
    i128(10), i128(25), StellarSdk.nativeToScVal(true)], // caps 10/25, invoice-only
}), 'create vault');
const contractId = StellarSdk.scValToNative(create.returnValue);
step('deploy', `invoice-only vault ${contractId}`, `${EXPLORER}${create.txHash}`);

const allow = await invokeContract({
  contractId, method: 'add_merchant_with_cap', signer: owner,
  args: [addr(merchant.publicKey()), i128(5)],
});
const deposit = await invokeContract({
  contractId, method: 'deposit', signer: owner,
  args: [addr(owner.publicKey()), i128(50)],
});
step('deploy', 'merchant allowlisted (5 XLM/day sub-cap), 50 XLM deposited',
  `allow ${allow.txHash} · deposit ${deposit.txHash}`);

// Buyer mandate over the canonical purchase commitment: this merchant,
// this endpoint, this SKU, this asset, <=3 XLM per purchase, this expiry.
const expiryLedger = (await latestLedger()) + 1_000_000;
const commitment = premiumSignalCommitment({
  merchant: merchant.publicKey(), asset: NATIVE_SAC,
  amountBoundStroops: '30000000', expiryLedger,
});
const purposeHashHex = computePurchaseCommitment(commitment);
const mandate = await registerMandate({
  contractId, ownerKeypair: owner, merchant: merchant.publicKey(),
  purposeHashHex, maxAmount: 20, expiryLedger, nonce: crypto.randomInt(1, 2 ** 31),
});
step('mandate', `buyer mandate ${mandate.mandateId} (commitment ${purposeHashHex.slice(0, 16)}…)`,
  `${EXPLORER}${mandate.txHash}`);

const amount = 1.5;
const invoiceExpiry = Math.min((await latestLedger()) + 200, expiryLedger);
const checks = [];
const expect = (label, cond, detail) => {
  checks.push({ label, pass: Boolean(cond), detail });
  step(cond ? 'PASS' : 'FAIL', label, detail);
};

const direct = await contractSpend({
  contractId, agentKeypair: agent, merchant: merchant.publicKey(), amountXLM: amount,
});
expect('direct spend() rejected', !direct.ok && direct.error === 'InvoiceOnlyMode',
  `error=${direct.error} (simulation, nothing submitted)`);

// Same purpose label, different SKU/endpoint: commitment hash differs,
// so the contract must refuse to even register the invoice.
const tampered = { ...commitment, sku: 'premium-market-signal-pro', path: '/api/merchant/premium-plus' };
const outside = await registerInvoice({
  contractId, merchantKeypair: merchant, amount,
  purposeHashHex: computePurchaseCommitment(tampered),
  expiryLedger: invoiceExpiry, nonce: crypto.randomInt(1, 2 ** 31),
  mandateId: mandate.mandateId,
});
expect('tampered-SKU invoice rejected', !outside.ok && outside.error === 'MandateMismatch',
  `error=${outside.error} (simulation, nothing submitted)`);

const reg = await registerInvoice({
  contractId, merchantKeypair: merchant, amount, purposeHashHex,
  expiryLedger: invoiceExpiry, nonce: crypto.randomInt(1, 2 ** 31),
  mandateId: mandate.mandateId,
});
expect('mandate invoice registered', reg.ok, reg.ok ? `${EXPLORER}${reg.txHash}` : reg.error);
if (!reg.ok) process.exit(1);

const pay = await spendInvoice({
  contractId, agentKeypair: agent, invoiceId: reg.invoiceId,
  merchant: merchant.publicKey(), amount,
});
expect('exact invoice paid 1.5 XLM', pay.ok, pay.ok ? `${EXPLORER}${pay.txHash}` : pay.error);

const replay = await spendInvoice({
  contractId, agentKeypair: agent, invoiceId: reg.invoiceId,
  merchant: merchant.publicKey(), amount,
});
expect('replay rejected', !replay.ok && replay.error === 'InvoiceAlreadyUsed',
  `error=${replay.error} (simulation, nothing submitted)`);

const after = await readMandate(contractId, agent.publicKey(), mandate.mandateId);
step('mandate', `spent ${after.spent}/${after.maxAmount} XLM after proof`);

const evidence = {
  network: 'testnet', ranAt: new Date().toISOString(),
  contractId, wasmSha256: EXPECTED_WASM_SHA256,
  owner: owner.publicKey(), agent: agent.publicKey(), merchant: merchant.publicKey(),
  commitment, purposeHashHex, mandateId: mandate.mandateId,
  txs: {
    uploadWasm: upload.txHash, createContract: create.txHash,
    addMerchantWithCap: allow.txHash, deposit: deposit.txHash,
    registerMandate: mandate.txHash, registerInvoice: reg.txHash,
    payInvoice: pay.txHash || null,
  },
  rejects: {
    directSpend: direct.error, tamperedSkuInvoice: outside.error, replay: replay.error,
  },
  checks, seconds: Math.round((Date.now() - started) / 1000),
};
fs.writeFileSync(path.resolve(process.cwd(), 'judge-evidence.json'),
  JSON.stringify(evidence, null, 2) + '\n');
const failed = checks.filter((c) => !c.pass);
console.log(`\nRESULT: ${failed.length === 0 ? 'PASS' : `FAIL (${failed.length})`} ` +
  `in ${evidence.seconds}s — evidence in judge-evidence.json`);
if (failed.length) process.exit(1);
