// Deploy a second allowance-guard vault denominated in a self-issued
// testnet stablecoin asset (APGUSD) to prove the contract is token-generic
// (any SEP-41 SAC). This is NOT Circle USDC: Circle's testnet faucet is
// captcha-gated (faucet.circle.com) and Friendbot no longer funds USDC,
// so deploy-usdc-vault.mjs is ready to run once faucet USDC is obtained.
// Writes deployment-token.json. Testnet only, no real funds.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as StellarSdk from '@stellar/stellar-sdk';
import { loadWallets, horizon } from '../src/stellar.mjs';
import { rpc, invokeContract, contractSpend, addr, i128 } from '../src/contract.mjs';

// Issuer keypair is generated once and kept in .env (gitignored).
function loadIssuer() {
  const envPath = path.resolve(process.cwd(), '.env');
  const text = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  const m = text.match(/^ISSUER_SECRET=(.+)$/m);
  if (m) return StellarSdk.Keypair.fromSecret(m[1].trim());
  const kp = StellarSdk.Keypair.random();
  fs.appendFileSync(envPath, `ISSUER_SECRET=${kp.secret()}\n`, { mode: 0o600 });
  return kp;
}
const issuer = loadIssuer();
export const USDC_ISSUER = issuer.publicKey();
export const USDC = new StellarSdk.Asset('APGUSD', USDC_ISSUER);
export const USDC_SAC = USDC.contractId(StellarSdk.Networks.TESTNET);
const assetCode = USDC.getCode();

async function usdcBalance(pub) {
  const acc = await horizon.loadAccount(pub);
  const b = acc.balances.find((x) => x.asset_code === 'APGUSD' && x.asset_issuer === USDC_ISSUER);
  return b ? Number(b.balance) : 0;
}

async function ensureTrustline(keypair) {
  const acc = await horizon.loadAccount(keypair.publicKey());
  if (acc.balances.some((x) => x.asset_code === 'APGUSD' && x.asset_issuer === USDC_ISSUER)) return null;
  const tx = new StellarSdk.TransactionBuilder(acc, {
    fee: StellarSdk.BASE_FEE, networkPassphrase: StellarSdk.Networks.TESTNET,
  }).addOperation(StellarSdk.Operation.changeTrust({ asset: USDC })).setTimeout(60).build();
  tx.sign(keypair);
  const r = await horizon.submitTransaction(tx);
  console.log(`${assetCode} trustline ${keypair.publicKey().slice(0, 8)}…: ${r.hash}`);
  return r.hash;
}

async function friendbotUsdc(pub) {
  const url = `https://friendbot.stellar.org/?addr=${pub}&asset=${encodeURIComponent(`USDC:${USDC_ISSUER}`)}`;
  const res = await fetch(url);
  console.log(`Friendbot ${assetCode} for ${pub.slice(0, 8)}…: HTTP ${res.status}`);
  return res.ok;
}

const { owner, agent, merchant } = await loadWallets({ includeOwner: true }); // owner script: reads .env.owner
console.log(`${assetCode} SAC (testnet): ${USDC_SAC}`);
await (await import('../src/stellar.mjs')).ensureFunded(issuer.publicKey());
const trustlineTxs = {};
trustlineTxs.owner = await ensureTrustline(owner);
trustlineTxs.merchant = await ensureTrustline(merchant);

let balance = await usdcBalance(owner.publicKey());
if (balance < 20) {
  const acc = await horizon.loadAccount(issuer.publicKey());
  const tx = new StellarSdk.TransactionBuilder(acc, {
    fee: StellarSdk.BASE_FEE, networkPassphrase: StellarSdk.Networks.TESTNET,
  }).addOperation(StellarSdk.Operation.payment({
    destination: owner.publicKey(), asset: USDC, amount: '1000',
  })).setTimeout(60).build();
  tx.sign(issuer);
  const r = await horizon.submitTransaction(tx);
  console.log(`Issued 1000 ${assetCode} to owner: ${r.hash}`);
  balance = await usdcBalance(owner.publicKey());
}
console.log(`Owner ${assetCode} balance: ${balance}`);
const depositUSDC = Math.min(20, balance);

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

try {
  const sac = await submit(owner, StellarSdk.Operation.createStellarAssetContract({ asset: USDC }), `create ${assetCode} SAC`);
  console.log(`SAC created: ${sac.txHash}`);
} catch (e) { console.log(`SAC create skipped (may already exist): ${e.message}`); }
const upload = await submit(owner, StellarSdk.Operation.uploadContractWasm({ wasm }), 'upload wasm');
const create = await submit(owner, StellarSdk.Operation.createCustomContract({
  address: StellarSdk.Address.fromString(owner.publicKey()),
  wasmHash, salt: crypto.randomBytes(32),
  constructorArgs: [addr(owner.publicKey()), addr(agent.publicKey()), addr(USDC_SAC), i128(10), i128(25), StellarSdk.nativeToScVal(false)],
}), `create ${assetCode} vault (constructor)`);
const contractId = StellarSdk.scValToNative(create.returnValue);
console.log(`${assetCode} vault contract: ${contractId}`);
const allow = await invokeContract({
  contractId, method: 'add_merchant_with_cap', signer: owner,
  args: [addr(merchant.publicKey()), i128(5)],
});
const deposit = await invokeContract({
  contractId, method: 'deposit', signer: owner,
  args: [addr(owner.publicKey()), i128(depositUSDC)],
});
console.log(`deposit ${depositUSDC} ${assetCode}: ${deposit.txHash}`);

const spend = await contractSpend({
  contractId, agentKeypair: agent, merchant: merchant.publicKey(), amountXLM: 2,
});
console.log(`agent spend 2 ${assetCode} via vault: ${JSON.stringify(spend)}`);

const deployment = {
  network: 'testnet', asset: 'APGUSD (self-issued testnet demo stablecoin, not Circle USDC)', issuer: USDC_ISSUER, tokenSac: USDC_SAC,
  contractId, wasmHash: wasmHash.toString('hex'),
  owner: owner.publicKey(), agent: agent.publicKey(), merchant: merchant.publicKey(),
  perTxCapUSDC: 10, dailyCapUSDC: 25, merchantSubCapUSDC: 5, initialDepositUSDC: depositUSDC,
  txs: {
    trustlineOwner: trustlineTxs.owner, trustlineMerchant: trustlineTxs.merchant,
    uploadWasm: upload.txHash, createContract: create.txHash,
    addMerchantWithCap: allow.txHash, deposit: deposit.txHash,
    demoSpend2USDC: spend.txHash || null,
  },
  deployedAt: new Date().toISOString(),
};
fs.writeFileSync(path.resolve(process.cwd(), 'deployment-token.json'), JSON.stringify(deployment, null, 2) + '\n');
console.log('Wrote deployment-token.json');
