// Stellar testnet helpers: wallet bootstrap (.env), Friendbot funding,
// balance lookup, policy-approved payments and on-chain verification.
// Testnet only — this module refuses to talk to mainnet.
//
// Key separation (audit fix, 2026-12-16): the long-running server only
// needs the AGENT secret (to spend inside the allowance) plus the owner's
// PUBLIC address. The owner secret — which can withdraw the whole vault —
// lives in a separate gitignored `.env.owner` file that only the deploy /
// owner scripts read (loadWallets({ includeOwner: true })). The server
// never opens that file. For backward compatibility an OWNER_SECRET still
// present in `.env` is honoured by owner scripts, but the server still
// does not return or hold the owner keypair.
import fs from 'node:fs';
import path from 'node:path';
import * as StellarSdk from '@stellar/stellar-sdk';

export const HORIZON_URL = 'https://horizon-testnet.stellar.org';
export const EXPLORER_TX = 'https://stellar.expert/explorer/testnet/tx/';
export const horizon = new StellarSdk.Horizon.Server(HORIZON_URL);

const ENV_PATH = path.resolve(process.cwd(), '.env');
const OWNER_ENV_PATH = path.resolve(process.cwd(), '.env.owner');

function parseEnv(text) {
  const out = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

function rejectPlaceholder(name, value) {
  if (typeof value === 'string' && /^[SG]\.{2,}$/.test(value)) {
    throw new Error(`${name} contains an invalid template placeholder (${value}); replace with a real Testnet key or remove .env to auto-generate`);
  }
}

/**
 * Update keys in an env file in place, preserving every other line
 * (unknown keys like ISSUER_SECRET, comments, ordering) and always
 * leaving the file mode 0600 — including when it already existed with
 * looser permissions.
 */
export function writeEnvKeys(envPath, updates) {
  let lines = [];
  if (fs.existsSync(envPath)) lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  else lines = ['# Stellar TESTNET keys for AgentPay Guard local demo. Never use on mainnet.'];
  const seen = new Set();
  lines = lines.map((line) => {
    const m = line.match(/^([A-Z_][A-Z0-9_]*)=/);
    if (m && Object.hasOwn(updates, m[1])) {
      seen.add(m[1]);
      return `${m[1]}=${updates[m[1]]}`;
    }
    return line;
  });
  for (const [key, value] of Object.entries(updates)) {
    if (!seen.has(key)) lines.push(`${key}=${value}`);
  }
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  fs.writeFileSync(envPath, lines.join('\n') + '\n', { mode: 0o600 });
  fs.chmodSync(envPath, 0o600); // writeFileSync mode only applies on create
}

function readEnvFile(envPath) {
  if (!fs.existsSync(envPath)) return {};
  // Tighten permissions on a pre-existing secrets file on every load.
  try { fs.chmodSync(envPath, 0o600); } catch { /* read-only fs: proceed */ }
  return parseEnv(fs.readFileSync(envPath, 'utf8'));
}

/**
 * Load agent + merchant keypairs from .env, creating and funding fresh
 * testnet wallets on first run. Secrets are written only to .env /
 * .env.owner (mode 600) and are never logged.
 *
 * Returns { owner, ownerPublic, agent, merchant, port } where `owner` is
 * the owner keypair ONLY when includeOwner is true (deploy/owner
 * scripts); otherwise it is null and only ownerPublic is exposed.
 */
export async function loadWallets({ includeOwner = false } = {}) {
  const env = readEnvFile(ENV_PATH);
  const updates = {};

  for (const [k, v] of [['AGENT_SECRET', env.AGENT_SECRET], ['MERCHANT_SECRET', env.MERCHANT_SECRET], ['OWNER_PUBLIC', env.OWNER_PUBLIC], ['OWNER_SECRET', env.OWNER_SECRET]]) {
    rejectPlaceholder(k, v);
  }
  if (!env.AGENT_SECRET) { env.AGENT_SECRET = StellarSdk.Keypair.random().secret(); updates.AGENT_SECRET = env.AGENT_SECRET; }
  if (!env.MERCHANT_SECRET) { env.MERCHANT_SECRET = StellarSdk.Keypair.random().secret(); updates.MERCHANT_SECRET = env.MERCHANT_SECRET; }
  if (!env.PORT) { env.PORT = '4020'; updates.PORT = env.PORT; }

  // Owner: public address in .env; secret only in .env.owner (or legacy
  // .env). The server path never reads .env.owner.
  let ownerSecret = null;
  if (includeOwner) {
    const ownerFileExists = fs.existsSync(OWNER_ENV_PATH);
    const ownerEnv = readEnvFile(OWNER_ENV_PATH);
    rejectPlaceholder('OWNER_SECRET', ownerEnv.OWNER_SECRET);
    ownerSecret = ownerEnv.OWNER_SECRET || env.OWNER_SECRET || null;
    if (!ownerSecret) {
      if (ownerFileExists && fs.readFileSync(OWNER_ENV_PATH, 'utf8').trim() !== '') {
        throw new Error('.env.owner exists on disk but OWNER_SECRET could not be parsed; refusing to overwrite existing owner key file');
      }
      ownerSecret = StellarSdk.Keypair.random().secret();
      writeEnvKeys(OWNER_ENV_PATH, {
        OWNER_SECRET: ownerSecret,
      });
    }
  }
  let ownerPublic = env.OWNER_PUBLIC || null;
  if (!ownerPublic && ownerSecret) ownerPublic = StellarSdk.Keypair.fromSecret(ownerSecret).publicKey();
  if (!ownerPublic && env.OWNER_SECRET) {
    // Legacy layout: derive the public address once and record it so the
    // owner secret can later be moved out of .env into .env.owner.
    ownerPublic = StellarSdk.Keypair.fromSecret(env.OWNER_SECRET).publicKey();
  }
  if (!ownerPublic) {
    if (fs.existsSync(OWNER_ENV_PATH)) {
      // Owner secret exists but its public address was lost from .env.
      // Fail closed rather than silently inventing a different owner.
      throw new Error('OWNER_PUBLIC missing from .env but .env.owner exists; restore OWNER_PUBLIC (see deployment.json) or remove .env.owner to start fresh');
    }
    // First run via the server: create the owner keypair, keep ONLY its
    // secret in .env.owner, and record the public address in .env.
    const kp = StellarSdk.Keypair.random();
    ownerPublic = kp.publicKey();
    writeEnvKeys(OWNER_ENV_PATH, { OWNER_SECRET: kp.secret() });
    if (includeOwner) ownerSecret = kp.secret();
  }
  if (env.OWNER_PUBLIC !== ownerPublic) updates.OWNER_PUBLIC = ownerPublic;
  if (Object.keys(updates).length) writeEnvKeys(ENV_PATH, updates);

  const owner = includeOwner && ownerSecret ? StellarSdk.Keypair.fromSecret(ownerSecret) : null;
  const agent = StellarSdk.Keypair.fromSecret(env.AGENT_SECRET);
  const merchant = StellarSdk.Keypair.fromSecret(env.MERCHANT_SECRET);
  await ensureFunded(ownerPublic);
  await ensureFunded(agent.publicKey());
  await ensureFunded(merchant.publicKey());
  return { owner, ownerPublic, agent, merchant, port: Number(env.PORT || 4020) };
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
export async function payXLM({ fromKeypair, destination, amountXLM, memo, beforeSubmit }) {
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
  const maxTime = Number(tx.timeBounds?.maxTime) || (Math.ceil(Date.now() / 1000) + 60);
  beforeSubmit?.(Buffer.from(tx.hash()).toString('hex'), { maxTime });
  // Horizon occasionally drops the first submit; one retry is safe because the
  // transaction hash/sequence makes a duplicate submission fail harmlessly.
  try {
    return await horizon.submitTransaction(tx);
  } catch (err) {
    if (err?.response?.data?.extras?.result_codes) throw err; // real rejection
    try {
      return await horizon.submitTransaction(tx);
    } catch {
      // A rejected retry cannot establish the outcome of the original submission.
      throw err;
    }
  }
}

/** Fetch a transaction and its operations from Horizon for verification. */
export async function fetchTxWithOps(txHash) {
  const tx = await horizon.transactions().transaction(txHash).call();
  const opsPage = await horizon.operations().forTransaction(txHash).limit(StellarSdk.xdr.MAX_OPS_PER_TX).call();
  return { tx, operations: opsPage.records };
}
