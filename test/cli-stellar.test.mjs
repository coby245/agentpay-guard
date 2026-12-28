import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { StrKey } from '@stellar/stellar-sdk/base';
import { createStellar } from '../cli/lib/stellar.mjs';
import { CliError } from '../cli/lib/errors.mjs';

const account = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 1));
const contractId = StrKey.encodeContract(Buffer.alloc(32, 2));
const wasmHash = 'ab'.repeat(32);
const source = 'buyer & partner';
const configDir = join(import.meta.dirname, 'Stellar config (thử nghiệm)');
const bin = join(import.meta.dirname, 'Program Files', 'Stellar CLI', 'stellar.exe');
const call = { contractId, source, fn: 'get_state' };

const fake = String.raw`
const argv = process.argv.slice(1);
const [group, action, name] = argv.slice(argv[0] === '--config-dir' ? 2 : 0);
const fn = argv[argv.indexOf('--') + 1];
process.stderr.write('Warning from Stellar CLI\r\n');
function fail(message) {
  process.stderr.write(message);
  process.exitCode = 1;
}
if (group === 'keys' && action === 'public-key') {
  console.log(name === 'invalid' ? 'invalid' : '${account}');
} else if (group === 'keys' && action === 'secret') {
  if (name === 'agent') {
    process.stdin.pipe(process.stdout);
  } else {
    process.stdout.write('private-output');
    if (name !== 'invalid') fail('Secure store or Ledger: private-diagnostic');
  }
} else if (group === 'contract' && action === 'deploy') {
  console.log(argv.includes('invalid') ? 'invalid' : '${contractId}');
} else if (group === 'contract' && action === 'invoke') {
  if (argv.includes('--timeout')) {
    fail(argv[argv.indexOf('--timeout') + 1] + '\nWaiting for transaction\nRPC timeout: private-diagnostic');
  } else switch (fn) {
    case 'get_state': console.log('{"balance":90071992547409931234,"paused":false}'); break;
    case 'register_mandate': console.log(JSON.stringify('bd'.repeat(32))); break;
    case 'register_invoice': fail('HostError: Error(Contract, \x1b[31m#16\x1b[0m)'); break;
    case 'replay': fail('Contract Error\nInvoiceAlreadyUsed: invoice was paid'); break;
    case 'duplicate': fail('HostError: Error(Contract, #13)'); break;
    case 'unknown': fail('HostError: Error(Contract, #800)'); break;
    case 'pending': fail('Sending transaction... connection lost'); break;
    case 'offline': fail('RPC connection failed on attempt #16: private-diagnostic'); break;
    case 'failed': fail('Sending transaction…\nTransaction failed'); break;
    case 'malformed': console.log('private-output'); break;
    case 'deposit': break;
    default: console.log(JSON.stringify(argv));
  }
} else fail('Unexpected arguments');
`;

function fixture(dir = configDir, path = bin) {
  const calls = [];
  const stellar = createStellar({
    bin: path, configDir: dir,
    spawnImpl(executable, argv, options) {
      calls.push({ executable, argv, shell: options.shell });
      const args = executable === process.execPath ? argv.slice(1) : argv;
      const agent = args.includes('secret') && args.at(-1) === 'agent';
      const child = spawn(process.execPath, ['--input-type=module', '-e', fake, '--', ...args], {
        ...options, stdio: agent ? ['pipe', ...options.stdio.slice(1)] : options.stdio,
      });
      if (agent) child.stdin.end(StrKey.encodeEd25519SecretSeed(randomBytes(32)) + '\r\n');
      return child;
    },
  });
  return { stellar, calls };
}

function safeError(exitCode) {
  return (error) => error instanceof CliError && error.exitCode === exitCode &&
    error.cause === undefined && !/private-|S[A-Z2-7]{55}/.test(error.message + JSON.stringify(error));
}

test('public keys bypass the CLI, identity lookup uses argv and no shell', async () => {
  const { stellar, calls } = fixture();
  assert.equal(await stellar.publicKey(account), account);
  assert.equal(calls.length, 0);
  assert.equal(await stellar.publicKey(source), account);
  assert.deepEqual(calls, [{
    executable: bin, argv: ['--config-dir', configDir, 'keys', 'public-key', source], shell: false,
  }]);
  await assert.rejects(stellar.publicKey('invalid'), safeError(1));
});

test('agent key is read from a private pipe and export failures are safe', async () => {
  const { stellar, calls } = fixture(null);
  assert.ok(StrKey.isValidEd25519SecretSeed(await stellar.secret('agent')));
  assert.deepEqual(calls[0].argv, ['keys', 'secret', 'agent']);
  for (const identity of ['ledger', 'invalid']) {
    await assert.rejects(stellar.secret(identity), (e) =>
      safeError(1)(e) && /secure store/i.test(e.hint) && /Ledger/.test(e.hint));
  }
});

test('a CLI script path with spaces is passed intact to Node without a shell', async () => {
  const script = join(configDir, 'fake stellar.mjs');
  const { stellar, calls } = fixture(null, script);
  assert.equal(await stellar.publicKey('buyer'), account);
  assert.deepEqual(calls, [{
    executable: process.execPath, argv: [script, 'keys', 'public-key', 'buyer'], shell: false,
  }]);
});

test('seeds, phrases, options and unsafe amounts are rejected before spawn', async () => {
  const { stellar, calls } = fixture();
  const secret = StrKey.encodeEd25519SecretSeed(randomBytes(32));
  await assert.rejects(stellar.secret(secret), safeError(2));
  await assert.rejects(stellar.publicKey('--help'), safeError(2));
  await assert.rejects(stellar.invoke({ ...call, source: secret }), safeError(2));
  await assert.rejects(stellar.invoke({ ...call, args: { merchant: secret } }), safeError(2));
  await assert.rejects(stellar.deploy({ wasmHash, source: 'word '.repeat(12) }), safeError(2));
  await assert.rejects(stellar.invoke({ ...call, args: { amount: 2 ** 60 } }), safeError(2));
  assert.equal(calls.length, 0);
});

test('read-only invokes pin Testnet and parse JSON without rounding large integers', async () => {
  const { stellar, calls } = fixture();
  assert.deepEqual(await stellar.invoke({ ...call, readOnly: true }), {
    balance: '90071992547409931234', paused: false,
  });
  assert.deepEqual(calls[0].argv, [
    '--config-dir', configDir, 'contract', 'invoke', '--id', contractId,
    '--source-account', source, '--network', 'testnet', '--send=no', '--', 'get_state',
  ]);
});

test('write arguments reach the child intact, bytes are hex and stroops stay exact', async () => {
  const { stellar } = fixture();
  const amount = '123456789012345678901234567890';
  const args = { purpose_hash: Buffer.alloc(32, 0xab), max_amount: amount, nonce: 11n };
  assert.deepEqual(await stellar.invoke({ ...call, fn: 'echo', args }), [
    '--config-dir', configDir, 'contract', 'invoke', '--id', contractId, '--source-account', source,
    '--network', 'testnet', '--', 'echo', '--purpose_hash', wasmHash, '--max_amount', amount, '--nonce', '11',
  ]);
  assert.equal(await stellar.invoke({ ...call, fn: 'register_mandate', args }), 'bd'.repeat(32));
  assert.equal(await stellar.invoke({ ...call, fn: 'deposit' }), null);
});

test('deploy uses the installed hash and passes constructor arguments after --', async () => {
  const { stellar, calls } = fixture(null);
  const args = { owner: account, per_tx_cap: '20000000', invoice_only: true };
  assert.equal(await stellar.deploy({ wasmHash, source, args }), contractId);
  assert.deepEqual(calls[0].argv, [
    'contract', 'deploy', '--wasm-hash', wasmHash, '--source-account', source, '--network', 'testnet',
    '--', '--owner', account, '--per_tx_cap', '20000000', '--invoice_only', 'true',
  ]);
  // The transaction may have gone through, so the caller must check before deploying again.
  await assert.rejects(stellar.deploy({ wasmHash, source: 'invalid' }), (e) => safeError(4)(e) && /Check the transaction/.test(e.hint));
});

test('contract refusals have exit 3, other failures and uncertain sends stay distinct', async () => {
  const { stellar, calls } = fixture();
  for (const [fn, code] of [
    ['register_invoice', 'MandateMismatch'], ['replay', 'InvoiceAlreadyUsed'],
    ['duplicate', 'InvoiceAlreadyRegistered'], ['unknown', 'ContractError#800'],
  ]) {
    await assert.rejects(stellar.invoke({ ...call, fn }), (e) => safeError(3)(e) && e.code === code);
  }
  await assert.rejects(stellar.invoke({ ...call, fn: 'offline' }), safeError(1));
  await assert.rejects(stellar.invoke({ ...call, fn: 'failed' }), safeError(1));
  await assert.rejects(stellar.invoke({ ...call, fn: 'malformed', readOnly: true }), safeError(1));
  await assert.rejects(stellar.invoke({ ...call, fn: 'pending' }), safeError(4));
  assert.equal(calls.length, 8);
});

test('a registration timeout keeps the vault, nonce and a clearly labeled transaction hash', async () => {
  const { stellar, calls } = fixture();
  const hash = 'CD'.repeat(32), nonce = '9007199254740993';
  const cases = [
    ['register_mandate', `Transaction submitted: ${hash}`, true],
    ['register_invoice', `Transaction hash: ${hash}`, true],
    ['register_invoice', `Purpose hash: ${hash}`, false],
    ['register_mandate', `Transaction submitted: ${hash}0`, false],
    ['register_mandate', `Transaction submitted: ${hash}z`, false],
  ];
  for (const [fn, timeout, valid] of cases) {
    await assert.rejects(stellar.invoke({ ...call, fn, args: { nonce, timeout } }), e =>
      safeError(4)(e) && e.hint.includes(contractId) && e.hint.includes(nonce) && e.hint.includes(hash) === valid);
  }
  assert.equal(calls.length, cases.length);
});

test('missing executable gives a safe, actionable error', async () => {
  const stellar = createStellar({ bin });
  await assert.rejects(stellar.publicKey('buyer'), (e) => safeError(1)(e) && /STELLAR_CLI/.test(e.hint));
});
