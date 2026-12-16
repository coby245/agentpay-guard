// Deploy a second allowance-guard vault denominated in Circle testnet USDC.
// Same wasm (v3, constructor-initialized), token = USDC SAC. Testnet USDC comes from Friendbot's asset
// parameter (https://friendbot.stellar.org/?addr=...&asset=USDC:<issuer>)
// after the account exists; if that yields nothing, use faucet.circle.com.
// Writes deployment-usdc.json. Testnet only, no real funds.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as StellarSdk from '@stellar/stellar-sdk';
import { loadWallets, horizon } from '../src/stellar.mjs';
import { rpc, invokeContract, contractSpend, addr, i128 } from '../src/contract.mjs';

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
const depositUSDC = Math.min(10, balance); // deposit part, keep the rest in the owner wallet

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
  constructorArgs: [addr(owner.publicKey()), addr(agent.publicKey()), addr(USDC_SAC), i128(5), i128(10)],
}), 'create USDC vault (constructor: owner/agent/caps)');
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

const spend = await contractSpend({
  contractId, agentKeypair: agent, merchant: merchant.publicKey(), amountXLM: 2,
});
console.log(`agent spend 2 USDC via vault: ${JSON.stringify(spend)}`);

const deployment = {
  network: 'testnet', asset: 'USDC', issuer: USDC_ISSUER, tokenSac: USDC_SAC,
  contractId, wasmHash: wasmHash.toString('hex'),
  owner: owner.publicKey(), agent: agent.publicKey(), merchant: merchant.publicKey(),
  perTxCapUSDC: 5, dailyCapUSDC: 10, merchantSubCapUSDC: 5, initialDepositUSDC: depositUSDC,
  txs: {
    trustlineOwner: trustlineTxs.owner, trustlineMerchant: trustlineTxs.merchant,
    uploadWasm: upload.txHash, createContract: create.txHash,
    addMerchantWithCap: allow.txHash, deposit: deposit.txHash,
    demoSpend2USDC: spend.txHash || null,
  },
  deployedAt: new Date().toISOString(),
};
fs.writeFileSync(path.resolve(process.cwd(), 'deployment-usdc.json'), JSON.stringify(deployment, null, 2) + '\n');
console.log('Wrote deployment-usdc.json');
