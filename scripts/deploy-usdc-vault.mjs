// Deploy a second allowance-guard vault (v4, invoice-only) in Circle
// testnet USDC. Same wasm, token = USDC SAC. Testnet USDC comes from Friendbot's asset
// parameter (https://friendbot.stellar.org/?addr=...&asset=USDC:<issuer>)
// after the account exists; if that yields nothing, use faucet.circle.com.
// Writes deployment-usdc.json. Testnet only, no real funds.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as StellarSdk from '@stellar/stellar-sdk';
import { loadWallets, horizon } from '../src/stellar.mjs';
import { rpc, invokeContract, contractSpend, addr, i128, registerMandate, registerInvoice, spendInvoice, latestLedger } from '../src/contract.mjs';
import { premiumSignalCommitment, computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';

export const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5'; // Circle, Stellar testnet
export const USDC = new StellarSdk.Asset('USDC', USDC_ISSUER);
export const USDC_SAC = USDC.contractId(StellarSdk.Networks.TESTNET);

async function usdcBalance(pub) {
  const acc = await horizon.loadAccount(pub);
  const b = acc.balances.find((x) => x.asset_code === 'USDC' && x.asset_issuer === USDC_ISSUER);
  return b ? Number(b.balance) : 0;
}

async function ensureTrustline(keypair) {
  const acc = await horizon.loadAccount(keypair.publicKey());
  if (acc.balances.some((x) => x.asset_code === 'USDC' && x.asset_issuer === USDC_ISSUER)) return null;
  const tx = new StellarSdk.TransactionBuilder(acc, {
    fee: StellarSdk.BASE_FEE, networkPassphrase: StellarSdk.Networks.TESTNET,
  }).addOperation(StellarSdk.Operation.changeTrust({ asset: USDC })).setTimeout(60).build();
  tx.sign(keypair);
  const r = await horizon.submitTransaction(tx);
  console.log(`USDC trustline ${keypair.publicKey().slice(0, 8)}…: ${r.hash}`);
  return r.hash;
}

async function friendbotUsdc(pub) {
  const url = `https://friendbot.stellar.org/?addr=${pub}&asset=${encodeURIComponent(`USDC:${USDC_ISSUER}`)}`;
  const res = await fetch(url);
  console.log(`Friendbot USDC for ${pub.slice(0, 8)}…: HTTP ${res.status}`);
  return res.ok;
}

const { owner, agent, merchant } = await loadWallets({ includeOwner: true }); // owner script: reads .env.owner
console.log(`USDC SAC (testnet): ${USDC_SAC}`);
const trustlineTxs = {};
trustlineTxs.owner = await ensureTrustline(owner);
trustlineTxs.merchant = await ensureTrustline(merchant);

let balance = await usdcBalance(owner.publicKey());
if (balance <= 0) {
  await friendbotUsdc(owner.publicKey());
  balance = await usdcBalance(owner.publicKey());
}
console.log(`Owner testnet USDC balance: ${balance}`);
if (balance <= 0) {
  console.error('No testnet USDC obtained. Get some at https://faucet.circle.com (Stellar testnet), then re-run.');
  process.exit(2);
}
const depositUSDC = Math.min(3, balance); // small deposit, keep the rest in the owner wallet

const wasmPath = 'contracts/target/wasm32v1-none/release/allowance_guard.wasm';
const wasm = fs.readFileSync(path.resolve(process.cwd(), wasmPath));
const wasmHash = crypto.createHash('sha256').update(wasm).digest();

async function submit(signer, operation, label) {
  const account = await rpc.getAccount(signer.publicKey());
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: '1000000', networkPassphrase: StellarSdk.Networks.TESTNET,
  }).addOperation(operation).setTimeout(120).build();
  const sim = await rpc.simulateTransaction(tx);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) throw new Error(`${label} sim failed: ${sim.error}`);
  const prepared = StellarSdk.rpc.assembleTransaction(tx, sim).build();
  prepared.sign(signer);
  const sent = await rpc.sendTransaction(prepared);
  let result = await rpc.getTransaction(sent.hash);
  for (let i = 0; i < 30 && result.status === 'NOT_FOUND'; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    result = await rpc.getTransaction(sent.hash);
  }
  if (result.status !== 'SUCCESS') throw new Error(`${label} tx ${result.status} ${sent.hash}`);
  console.log(`${label}: ${sent.hash}`);
  return { txHash: sent.hash, returnValue: result.returnValue };
}

const upload = await submit(owner, StellarSdk.Operation.uploadContractWasm({ wasm }), 'upload wasm');
const create = await submit(owner, StellarSdk.Operation.createCustomContract({
  address: StellarSdk.Address.fromString(owner.publicKey()),
  wasmHash, salt: crypto.randomBytes(32),
  constructorArgs: [addr(owner.publicKey()), addr(agent.publicKey()), addr(USDC_SAC), i128(5), i128(10), StellarSdk.nativeToScVal(true)],
}), 'create USDC vault v4 (constructor: owner/agent/caps/invoice-only)');
const contractId = StellarSdk.scValToNative(create.returnValue);
console.log(`USDC vault contract: ${contractId}`);
const allow = await invokeContract({
  contractId, method: 'add_merchant_with_cap', signer: owner,
  args: [addr(merchant.publicKey()), i128(5)],
});
const deposit = await invokeContract({
  contractId, method: 'deposit', signer: owner,
  args: [addr(owner.publicKey()), i128(depositUSDC)],
});
console.log(`deposit ${depositUSDC} USDC: ${deposit.txHash}`);

// Buyer mandate (max 4 USDC) -> direct spend must reject ->
// outside-mandate invoice must reject -> mandate invoice pays 0.5.
const mandateExpiry = (await latestLedger()) + 1_000_000;
const commitment = premiumSignalCommitment({
  merchant: merchant.publicKey(), asset: USDC_SAC,
  amountBoundStroops: '10000000', expiryLedger: mandateExpiry,
  origin: 'http://localhost:4030', path: '/api/premium-signal',
});
const purposeHashHex = computePurchaseCommitment(commitment);
const mandate = await registerMandate({
  contractId, ownerKeypair: owner, merchant: merchant.publicKey(),
  purposeHashHex, maxAmount: 4, expiryLedger: mandateExpiry, nonce: 4,
});
console.log(`buyer mandate ${mandate.mandateId}: ${mandate.txHash}`);
const direct = await contractSpend({ contractId, agentKeypair: agent, merchant: merchant.publicKey(), amountXLM: 0.5 });
console.log(`direct spend attempt (expect InvoiceOnlyMode): ${JSON.stringify(direct)}`);
const outside = await registerInvoice({
  contractId, merchantKeypair: merchant, amount: 0.5,
  purposeHashHex: crypto.createHash('sha256').update('unmandated-purpose').digest('hex'),
  expiryLedger: (await latestLedger()) + 200, nonce: 41, mandateId: mandate.mandateId,
});
console.log(`outside-mandate invoice (expect MandateMismatch): ${JSON.stringify(outside)}`);
const reg = await registerInvoice({
  contractId, merchantKeypair: merchant, amount: 0.5, purposeHashHex,
  expiryLedger: (await latestLedger()) + 200, nonce: 42, mandateId: mandate.mandateId,
});
if (!reg.ok) throw new Error(`register invoice failed: ${reg.error}`);
const spend = await spendInvoice({ contractId, agentKeypair: agent, invoiceId: reg.invoiceId, merchant: merchant.publicKey(), amount: 0.5 });
console.log(`agent pays mandate invoice 0.5 USDC: ${JSON.stringify(spend)}`);
const replay = await spendInvoice({ contractId, agentKeypair: agent, invoiceId: reg.invoiceId, merchant: merchant.publicKey(), amount: 0.5 });
console.log(`replay attempt (expect InvoiceAlreadyUsed): ${JSON.stringify(replay)}`);

let previousUsdc = null;
try { previousUsdc = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'deployment-usdc.json'), 'utf8')); } catch {}
const deployment = {
  network: 'testnet', asset: 'USDC', issuer: USDC_ISSUER, tokenSac: USDC_SAC,
  contractId, wasmHash: wasmHash.toString('hex'),
  owner: owner.publicKey(), agent: agent.publicKey(), merchant: merchant.publicKey(),
  version: 4, invoiceOnly: true,
  perTxCapUSDC: 5, dailyCapUSDC: 10, merchantSubCapUSDC: 5, initialDepositUSDC: depositUSDC,
  txs: {
    trustlineOwner: trustlineTxs.owner, trustlineMerchant: trustlineTxs.merchant,
    uploadWasm: upload.txHash, createContract: create.txHash,
    addMerchantWithCap: allow.txHash, deposit: deposit.txHash,
    registerMandate: mandate.txHash, invoiceRegister: reg.txHash,
    mandateInvoiceSpend0_5USDC: spend.txHash || null,
  },
  demoMandate: {
    mandateId: mandate.mandateId, merchant: merchant.publicKey(),
    purpose: 'premium-market-signal', purposeHashHex, commitment,
    maxAmountUSDC: 4, expiryLedger: mandateExpiry, invoiceId: reg.invoiceId,
  },
  demoEvidence: {
    directSpendAttempt: direct.ok ? direct.txHash : `rejected at simulation: ${direct.error}`,
    outsideMandateInvoice: outside.ok ? outside.txHash : `rejected at simulation: ${outside.error}`,
    replayAttempt: replay.ok ? replay.txHash : `rejected at simulation: ${replay.error}`,
  },
  deployedAt: new Date().toISOString(),
  previous: previousUsdc ? { contractId: previousUsdc.contractId, version: previousUsdc.version || 3, deployedAt: previousUsdc.deployedAt } : null,
};
fs.writeFileSync(path.resolve(process.cwd(), 'deployment-usdc.json'), JSON.stringify(deployment, null, 2) + '\n');
console.log('Wrote deployment-usdc.json');
