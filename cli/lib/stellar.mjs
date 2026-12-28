import { spawn } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { SOROBAN_NAME_BY_CODE } from '../../sdk/problem-details.mjs';
import { CliError, refused, uncertain, usage } from './errors.mjs';

const seed = /S[A-Z2-7]{55}/i;
const maxOutput = 1024 * 1024;
const loadStrKey = async () => (await import('@stellar/stellar-sdk/base')).StrKey;
// The vault has five errors outside the SDK's payment problem catalog.
const codes = {
  1: 'AlreadyInitialized', 2: 'NotInitialized', 4: 'InvalidAmount',
  13: 'InvoiceAlreadyRegistered', 20: 'MandateAlreadyRegistered',
  ...SOROBAN_NAME_BY_CODE,
};
const namedError = new RegExp(`\\b(?:${Object.values(codes).join('|')})\\b`);

function identityName(value) {
  if (typeof value !== 'string' || !value.trim() || value.startsWith('-') ||
      value.trim().split(/\s+/).length >= 12 || seed.test(value)) {
    throw usage('Use a Stellar CLI identity name. Never pass a secret key or seed phrase.');
  }
  return value;
}

function flags(args = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw usage('Expected named contract arguments.');
  return Object.entries(args).flatMap(([name, value]) => {
    if (!/^[a-zA-Z_]\w*(?:-\w+)*$/.test(name)) throw usage('Invalid contract argument name.');
    if (value instanceof Uint8Array) return [`--${name}`, Buffer.from(value).toString('hex')];
    if (!['string', 'boolean', 'bigint'].includes(typeof value) && !Number.isSafeInteger(value)) {
      throw usage('Use a string for large contract amounts.');
    }
    return [`--${name}`, String(value)];
  });
}

function secretError() {
  return new CliError('Stellar CLI could not export the secret key.', {
    hint: 'Check the identity and config directory. A secure store or Ledger may block key export.',
  });
}

const unconfirmed = (message) => uncertain(message, { hint: 'Check the transaction on Testnet before trying again.' });

function failure(action, diagnostic, readOnly) {
  if (action === 'secret') return secretError();
  if (action === 'public-key') return new CliError('Stellar CLI could not find the public key. Check the identity and config directory.');
  const text = stripVTControlCharacters(diagnostic);
  const id = /(?:Error\(\s*Contract\s*,\s*#|Contract\s*Error[\s:(#]*|^\s*#)(\d+)\b/im.exec(text)?.[1];
  const code = id ? codes[id] ?? `ContractError#${id}` : namedError.exec(text)?.[0];
  if (code) return refused(`Contract rejected the request (${code}).`, { code });
  if (!readOnly && /sending transaction|transaction (?:sent|submitted)|waiting for transaction/i.test(text)
      && !/transaction (?:failed|rejected)|tx_failed/i.test(text)) {
    const error = unconfirmed('Stellar CLI did not confirm the transaction.');
    const hash = /^[ \t]*(?:transaction (?:submitted|sent|hash)|tx hash)[ \t]*:[ \t]*([a-f0-9]{64})[ \t]*$/im.exec(text)?.[1];
    if (hash) error.hint += ` Transaction hash ${hash}.`;
    return error;
  }
  return new CliError(`Stellar CLI could not ${action} the contract on Testnet.`, {
    hint: 'Check the source identity, contract settings and Testnet connection.',
  });
}

export function createStellar({ bin = process.env.STELLAR_CLI || 'stellar', configDir = null, spawnImpl = spawn } = {}) {
  async function run(group, action, args, readOnly = false) {
    const argv = [...(configDir == null ? [] : ['--config-dir', configDir]), group, action, ...args];
    if ([bin, ...argv].some((s) => typeof s !== 'string' || s.includes('\0') || seed.test(s))) {
      throw usage('Invalid Stellar CLI argument. Never pass secret keys on the command line.');
    }
    const script = /\.[cm]?js$/i.test(bin);
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (/^STELLAR_(ACCOUNT|SIGN_WITH_KEY|RPC_URL|NETWORK_PASSPHRASE|SEND|INVOKE_VIEW)$/i.test(key)) delete env[key];
    }
    let stdout = '', stderr = '';
    let status;
    try {
      status = await new Promise((resolve, reject) => {
        const child = spawnImpl(script ? process.execPath : bin, script ? [bin, ...argv] : argv, {
          env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        });
        child.once('error', reject);
        child.once('close', resolve);
        child.stdout.on('error', reject).setEncoding('utf8').on('data', (s) => {
          if (stdout.length <= maxOutput) stdout += s;
        });
        child.stderr.on('error', reject).setEncoding('utf8').on('data', (s) => {
          stderr = (stderr + s).slice(-maxOutput);
        });
      });
    } catch {
      throw new CliError('Could not run Stellar CLI.', {
        code: 'StellarCliUnavailable',
        hint: 'Install Stellar CLI or set STELLAR_CLI to its executable path.',
      });
    }
    if (status !== 0) throw failure(action, stderr + '\n' + stdout, readOnly);
    if (stdout.length > maxOutput) throw new CliError('Stellar CLI output was too large.');
    return stdout.trim();
  }

  function contractArgs(source, readOnly) {
    return ['--source-account', identityName(source), '--network', 'testnet', ...(readOnly ? ['--send=no'] : []), '--'];
  }

  return {
    async publicKey(identity) {
      const StrKey = await loadStrKey();
      if (StrKey.isValidEd25519PublicKey(identity)) return identity;
      const key = await run('keys', 'public-key', [identityName(identity)]);
      if (!StrKey.isValidEd25519PublicKey(key)) throw new CliError('Stellar CLI returned an invalid public key.');
      return key;
    },

    async secret(identity) {
      const StrKey = await loadStrKey();
      const key = await run('keys', 'secret', [identityName(identity)]);
      if (!StrKey.isValidEd25519SecretSeed(key)) throw secretError();
      return key;
    },

    async invoke({ contractId, source, fn, args, readOnly = false }) {
      const StrKey = await loadStrKey();
      if (!StrKey.isValidContract(contractId)) throw usage('Expected a Stellar contract ID (C...).');
      if (typeof fn !== 'string' || !/^[a-zA-Z_]\w*$/.test(fn)) throw usage('Invalid contract function name.');
      const call = () => run('contract', 'invoke', [
        '--id', contractId, ...contractArgs(source, readOnly), fn, ...flags(args),
      ], readOnly);
      const output = await call().catch(async (error) => {
        if (error.exitCode === 4 && (fn === 'register_mandate' || fn === 'register_invoice') &&
            /^\d{1,20}$/.test(args?.nonce)) {
          error.hint += ` Vault ${contractId}. Nonce ${args.nonce}.`;
        }
        // Testnet RPC drops requests now and then. A read is safe to repeat once.
        if (!readOnly || error.exitCode !== 1 || error.code) throw error;
        await setTimeout(1_000);
        return call();
      });
      if (!output && !readOnly) return null;
      try {
        const value = JSON.parse(output, (_, v, context) =>
          typeof v === 'number' && Number.isInteger(v) && !Number.isSafeInteger(v) ? context.source : v);
        if (!seed.test(JSON.stringify(value))) return value;
      } catch { /* Never include untrusted CLI output in an error. */ }
      if (!readOnly) throw unconfirmed('Stellar CLI returned an unreadable result for the transaction.');
      throw new CliError('Stellar CLI returned an invalid contract result.');
    },

    async deploy({ wasmHash, source, args }) {
      const StrKey = await loadStrKey();
      if (!/^[a-f0-9]{64}$/i.test(wasmHash)) throw usage('Expected a 32-byte WASM hash in hex.');
      const output = await run('contract', 'deploy', [
        '--wasm-hash', wasmHash, ...contractArgs(source, false), ...flags(args),
      ]);
      if (!StrKey.isValidContract(output)) {
        throw unconfirmed('Stellar CLI did not return the ID of the deployed contract.');
      }
      return output;
    },
  };
}
