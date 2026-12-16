// Stellar testnet helpers: wallet bootstrap (.env), Friendbot funding,
// balance lookup, policy-approved payments and on-chain verification.
// Testnet only — this module refuses to talk to mainnet.
import fs from 'node:fs';
import path from 'node:path';
import * as StellarSdk from '@stellar/stellar-sdk';

export const HORIZON_URL = 'https://horizon-testnet.stellar.org';
export const EXPLORER_TX = 'https://stellar.expert/explorer/testnet/tx/';
export const horizon = new StellarSdk.Horizon.Server(HORIZON_URL);

const ENV_PATH = path.resolve(process.cwd(), '.env');

function parseEnv(text) {
  const out = {};
  for (const line of text.split('\n')) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

/**
 * Load agent + merchant keypairs from .env, creating and funding fresh
 * testnet wallets on first run. Secrets are written only to .env (mode 600)
 * and are never logged.
 */
export async function loadWallets() {
  let env = {};
  if (fs.existsSync(ENV_PATH)) env = parseEnv(fs.readFileSync(ENV_PATH, 'utf8'));

  let changed = false;
  if (!env.OWNER_SECRET) { env.OWNER_SECRET = StellarSdk.Keypair.random().secret(); changed = true; }
  if (!env.AGENT_SECRET) { env.AGENT_SECRET = StellarSdk.Keypair.random().secret(); changed = true; }
  if (!env.MERCHANT_SECRET) { env.MERCHANT_SECRET = StellarSdk.Keypair.random().secret(); changed = true; }
  if (changed) {
    const body = [
      '# Stellar TESTNET keys for AgentPay Guard local demo. Never use on mainnet.',
      `OWNER_SECRET=${env.OWNER_SECRET}`,
      `AGENT_SECRET=${env.AGENT_SECRET}`,
      `MERCHANT_SECRET=${env.MERCHANT_SECRET}`,
      `PORT=${env.PORT || 4020}`,
      '',
    ].join('\n');
    fs.writeFileSync(ENV_PATH, body, { mode: 0o600 });
  }

  const owner = StellarSdk.Keypair.fromSecret(env.OWNER_SECRET);
  const agent = StellarSdk.Keypair.fromSecret(env.AGENT_SECRET);
  const merchant = StellarSdk.Keypair.fromSecret(env.MERCHANT_SECRET);
  await ensureFunded(owner.publicKey());
  await ensureFunded(agent.publicKey());
  await ensureFunded(merchant.publicKey());
  return { owner, agent, merchant, port: Number(env.PORT || 4020) };
}

export async function ensureFunded(publicKey) {
  try {
    await horizon.loadAccount(publicKey);
    return false; // already exists
  } catch (err) {
    if (err?.response?.status !== 404) throw err;
  }
  const res = await fetch(`https://friendbot.stellar.org/?addr=${publicKey}`);
  if (!res.ok) throw new Error(`Friendbot funding failed (${res.status}) for ${publicKey}`);
  return true;
}

export async function getBalanceXLM(publicKey) {
  const account = await horizon.loadAccount(publicKey);
  const native = account.balances.find((b) => b.asset_type === 'native');
  return native ? Number(native.balance) : 0;
}

/** Sign and submit a native XLM payment. Caller must run the policy check first. */
export async function payXLM({ fromKeypair, destination, amountXLM, memo }) {
  const account = await horizon.loadAccount(fromKeypair.publicKey());
  const builder = new StellarSdk.TransactionBuilder(account, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: StellarSdk.Networks.TESTNET,
  }).addOperation(
    StellarSdk.Operation.payment({
      destination,
      asset: StellarSdk.Asset.native(),
      amount: Number(amountXLM).toFixed(7),
    }),
  );
  if (memo) builder.addMemo(StellarSdk.Memo.text(String(memo).slice(0, 28)));
  const tx = builder.setTimeout(60).build();
  tx.sign(fromKeypair);
  // Horizon occasionally drops the first submit; one retry is safe because the
  // transaction hash/sequence makes a duplicate submission fail harmlessly.
  try {
    return await horizon.submitTransaction(tx);
  } catch (err) {
    if (err?.response?.data?.extras?.result_codes) throw err; // real rejection
    return horizon.submitTransaction(tx);
  }
}

/** Fetch a transaction and its operations from Horizon for verification. */
export async function fetchTxWithOps(txHash) {
  const tx = await horizon.transactions().transaction(txHash).call();
  const opsPage = await horizon.operations().forTransaction(txHash).call();
  return { tx, operations: opsPage.records };
}
