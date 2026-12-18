// Deploy the Soroban allowance-guard v4 to Stellar TESTNET:
// upload wasm -> create contract constructor(owner, agent, native SAC,
// 10/25 XLM caps, invoice_only=true) -> allowlist merchant (5/day
// sub-cap) -> deposit 50 XLM -> owner registers buyer mandate.
// Writes public deployment.json (contract ID + tx hashes, no secrets).
// Uses the committed WASM by default on a fresh checkout. To rebuild it:
//   stellar contract build --manifest-path contracts/Cargo.toml
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as StellarSdk from '@stellar/stellar-sdk';
import { loadWallets } from '../src/stellar.mjs';
import { rpc, NATIVE_SAC, invokeContract, addr, i128, registerMandate, latestLedger } from '../src/contract.mjs';
import { premiumSignalCommitment, computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';

const WASM_CANDIDATES = [
  process.env.WASM_PATH,
  'contracts/target/wasm32v1-none/release/allowance_guard.wasm',
  'contracts/target/wasm32v1-none/release/allowance_guard.optimized.wasm',
  'target/wasm32v1-none/release/allowance_guard.wasm',
  'contracts/allowance-guard.wasm',
].filter(Boolean);
const wasmPath = WASM_CANDIDATES.find((p) => fs.existsSync(path.resolve(process.cwd(), p)));
if (!wasmPath) {
  console.error('Wasm not found. Build first: stellar contract build --manifest-path contracts/Cargo.toml');
  process.exit(1);
}
const wasm = fs.readFileSync(path.resolve(process.cwd(), wasmPath));
const wasmHash = crypto.createHash('sha256').update(wasm).digest();
console.log(`Wasm: ${wasmPath} (${wasm.length} bytes) sha256=${wasmHash.toString('hex')}`);

async function submit(signer, operation, label) {
  const account = await rpc.getAccount(signer.publicKey());
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: '1000000',
    networkPassphrase: StellarSdk.Networks.TESTNET,
  }).addOperation(operation).setTimeout(120).build();
  const sim = await rpc.simulateTransaction(tx);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    throw new Error(`${label} simulation failed: ${sim.error}`);
  }
  const prepared = StellarSdk.rpc.assembleTransaction(tx, sim).build();
  prepared.sign(signer);
  const sent = await rpc.sendTransaction(prepared);
  if (sent.status === 'ERROR') throw new Error(`${label} send failed: ${JSON.stringify(sent.errorResult || sent)}`);
  let result = await rpc.getTransaction(sent.hash);
  for (let i = 0; i < 30 && result.status === 'NOT_FOUND'; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    result = await rpc.getTransaction(sent.hash);
  }
  if (result.status !== 'SUCCESS') throw new Error(`${label} tx ${result.status} ${sent.hash}`);
  console.log(`${label}: ${sent.hash}`);
  return { txHash: sent.hash, returnValue: result.returnValue };
}

const { owner, agent, merchant } = await loadWallets({ includeOwner: true }); // owner script: reads .env.owner
console.log(`Owner:    ${owner.publicKey()}`);
console.log(`Agent:    ${agent.publicKey()}`);
console.log(`Merchant: ${merchant.publicKey()}`);
console.log(`Native SAC (testnet): ${NATIVE_SAC}`);

const upload = await submit(owner, StellarSdk.Operation.uploadContractWasm({ wasm }), 'upload wasm');

const salt = crypto.randomBytes(32);
// Constructor args set owner/agent/token/caps atomically at creation —
// no uninitialized window for a front-runner to claim the vault.
const create = await submit(owner, StellarSdk.Operation.createCustomContract({
  address: StellarSdk.Address.fromString(owner.publicKey()),
  wasmHash,
  salt,
  constructorArgs: [addr(owner.publicKey()), addr(agent.publicKey()), addr(NATIVE_SAC), i128(10), i128(25), StellarSdk.nativeToScVal(true)],
}), 'create contract v4 (constructor: owner/agent/caps/invoice-only)');
const contractId = StellarSdk.scValToNative(create.returnValue);
console.log(`Contract ID: ${contractId}`);

const allow = await invokeContract({
  contractId, method: 'add_merchant_with_cap', signer: owner, args: [addr(merchant.publicKey()), i128(5)],
});
console.log(`add_merchant_with_cap (5 XLM/day sub-cap): ${allow.txHash}`);

const deposit = await invokeContract({
  contractId, method: 'deposit', signer: owner, args: [addr(owner.publicKey()), i128(50)],
});
console.log(`deposit 50 XLM: ${deposit.txHash}`);

// Buyer mandate: owner authorizes agent purchases of exactly this
// purpose from this merchant, up to 20 XLM total, ~58 days.
const mandateExpiry = (await latestLedger()) + 1_000_000;
const commitment = premiumSignalCommitment({
  merchant: merchant.publicKey(), asset: NATIVE_SAC,
  amountBoundStroops: '30000000', expiryLedger: mandateExpiry,
});
const purposeHashHex = computePurchaseCommitment(commitment);
const mandate = await registerMandate({
  contractId, ownerKeypair: owner, merchant: merchant.publicKey(),
  purposeHashHex, maxAmount: 20, expiryLedger: mandateExpiry, nonce: 4,
});
console.log(`buyer mandate ${mandate.mandateId}: ${mandate.txHash}`);

let previous = null;
try { previous = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'deployment.json'), 'utf8')); } catch {}
const deployment = {
  network: 'testnet',
  contractId,
  wasmHash: wasmHash.toString('hex'),
  nativeSac: NATIVE_SAC,
  owner: owner.publicKey(),
  agent: agent.publicKey(),
  merchant: merchant.publicKey(),
  version: 4,
  invoiceOnly: true,
  perTxCapXLM: 10,
  dailyCapXLM: 25,
  merchantSubCapXLM: 5,
  initialDepositXLM: 50,
  txs: {
    uploadWasm: upload.txHash,
    createContract: create.txHash,
    addMerchantWithCap: allow.txHash,
    deposit: deposit.txHash,
    registerMandate: mandate.txHash,
  },
  demoMandate: {
    mandateId: mandate.mandateId, merchant: merchant.publicKey(),
    purpose: 'premium-market-signal', purposeHashHex, commitment,
    maxAmountXLM: 20, expiryLedger: mandateExpiry,
  },
  deployedAt: new Date().toISOString(),
  previous: previous ? { contractId: previous.contractId, version: previous.version || 1, deployedAt: previous.deployedAt } : null,
};
fs.writeFileSync(path.resolve(process.cwd(), 'deployment.json'), JSON.stringify(deployment, null, 2) + '\n');
console.log('Wrote deployment.json');
