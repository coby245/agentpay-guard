import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CliError, refused, uncertain, usage } from '../cli/lib/errors.mjs';
import { main } from '../cli/stellar-agentpay.mjs';

const entry = new URL('../cli/stellar-agentpay.mjs', import.meta.url);
const names = ['quote', 'vault', 'approve', 'check', 'invoice', 'pay', 'demo'];

async function invoke(args, run = () => ({ data: {}, text: [] })) {
  const result = { stdout: '', stderr: '', loaded: [], configs: [], calls: [] };
  result.status = await main(args, {
    stdout: { write(line) { result.stdout += line; } },
    stderr: { write(line) { result.stderr += line; } },
    createStellar(config) {
      result.configs.push(config);
      return { fake: true };
    },
    async loadCommand(name) {
      result.loaded.push(name);
      return {
        summary: 'About ' + name,
        usage: 'stellar agentpay ' + name + ' <item>\n  --source <id>',
        options: { source: { type: 'string' }, 'dry-run': { type: 'boolean' } },
        async run(input) {
          result.calls.push(input);
          return run(input);
        },
      };
    },
  });
  return result;
}

function json(result) {
  assert.match(result.stdout, /^\{[^\r\n]*\}\n$/);
  return JSON.parse(result.stdout);
}

test('the executable shows general help and sets the process exit code', () => {
  const exec = (...args) => spawnSync(process.execPath, [fileURLToPath(entry), ...args], {
    encoding: 'utf8', timeout: 3000, windowsHide: true,
  });
  const help = exec('--help');
  assert.equal(help.status, 0);
  assert.equal(help.stderr, '');
  assert.match(help.stdout, /stellar agentpay <command>/);
  assert.match(help.stdout, /Testnet/);
  for (const name of names) assert.ok(help.stdout.includes('  ' + name + ' '));
  const bad = exec('missing', '--json');
  assert.equal(bad.status, 2);
  assert.equal(json(bad).exitCode, 2);
  assert.equal(bad.stderr, '');
});

test('the default loaders import the matching command and Stellar adapter', async (t) => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL !== entry.href) return next(specifier, context);
      const source = specifier === './lib/stellar.mjs'
        ? 'export const createStellar = ({ configDir }) => ({ configDir })'
        : 'export const run = async ({ io }) => ({ text: [], data: { ...io.stellar, path: ' + JSON.stringify(specifier) + ' } })';
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
    },
  });
  t.after(() => hooks.deregister());
  for (const name of names) {
    const r = { stdout: '' };
    const stdout = { write(line) { r.stdout += line; } };
    assert.equal(await main([name, '--json', '--config-dir=local'], { stdout }), 0);
    assert.deepEqual(json(r), { ok: true, path: './commands/' + name + '.mjs', configDir: 'local' });
  }
});

test('help loads just the requested command and never initializes Stellar', async () => {
  const general = await invoke(['--json']);
  assert.match(json(general).help, /--config-dir/);
  assert.deepEqual(general.loaded, []);
  for (const name of names) {
    const r = await invoke(['--json', name, '--help']);
    assert.equal(r.status, 0);
    assert.ok(json(r).help.startsWith('About ' + name + '\n\nstellar agentpay ' + name + ' <item>'));
    assert.deepEqual(r.loaded, [name]);
    assert.deepEqual([r.configs, r.calls], [[], []]);
  }
});

test('vault gets create as a positional, local options and a configured io', async () => {
  const dir = 'keys with spaces';
  const r = await invoke(['--config-dir', dir, 'vault', 'create', '--source=buyer', '--json'], ({ io }) => {
    io.note('Creating vault');
    return { data: { vault: 'contract' }, text: ['Human output'] };
  });
  assert.equal(r.status, 0);
  assert.deepEqual(r.loaded, ['vault']);
  assert.deepEqual(r.configs, [{ configDir: dir }]);
  assert.equal(r.calls.length, 1);
  const [{ values, positionals, io }] = r.calls;
  assert.deepEqual(values, { source: 'buyer' });
  assert.deepEqual(positionals, ['create']);
  assert.deepEqual(io.stellar, { fake: true });
  assert.equal(io.fetchImpl, globalThis.fetch);
  assert.equal(io.now, Date.now);
  assert.deepEqual(json(r), { ok: true, vault: 'contract' });
  assert.equal(r.stderr, 'Creating vault\n');
});

test('option terminator preserves literal flags and human output lines', async () => {
  const r = await invoke(['approve', '--dry-run', '--config-dir=local', '--', '--json', '--help'],
    () => ({ data: {}, text: ['Preview', 'No changes'] }));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, 'Preview\nNo changes\n');
  assert.deepEqual(r.calls[0].positionals, ['--json', '--help']);
  assert.deepEqual(r.calls[0].values, { 'dry-run': true });
  assert.deepEqual(r.configs, [{ configDir: 'local' }]);
});

test('bad usage yields one JSON error before running the command', async () => {
  for (const args of [
    ['constructor', '--json'], ['../pay', '--json'], ['--bad', '--json'],
    ['pay', '--unknown', '--json'], ['pay', '--source', '--json'],
    ['pay', '--json', '--source', 'one', '--source', 'two'],
    ['--json', 'pay', '--dry-run=no'], ['--json', '--config-dir'],
    ['--json', 'pay', '--config-dir='],
  ]) {
    const r = await invoke(args);
    assert.equal(r.status, 2, args.join(' '));
    const error = json(r);
    assert.deepEqual(error, { ok: false, code: null, message: error.message, hint: null, exitCode: 2 });
    assert.ok(error.message);
    assert.equal(r.stderr, '');
    assert.deepEqual([r.configs, r.calls], [[], []]);
  }
});

test('CliError retains internal context and helpers set fixed exit codes', () => {
  const cause = new Error('internal');
  const details = { stage: 'read' };
  const err = new CliError('Read failed', { cause, details });
  assert.ok(err instanceof Error);
  assert.equal(err.name, 'CliError');
  assert.equal(err.cause, cause);
  assert.equal(err.details, details);
  assert.deepEqual([err.exitCode, err.code, err.hint], [1, null, null]);
  for (const [helper, status] of [[usage, 2], [refused, 3], [uncertain, 4]]) {
    const failure = helper('Stop', { exitCode: 1 });
    assert.ok(failure instanceof CliError);
    assert.equal(failure.exitCode, status);
  }
});

test('refusal and uncertain payment preserve public fields and never retry', async () => {
  for (const [helper, status, code] of [[refused, 3, 'MandateMismatch'], [uncertain, 4, 'Pending']]) {
    const opts = { code, hint: 'Check the order.', cause: new Error('private'), details: { hidden: true } };
    const fail = () => { throw helper('Stopped', opts); };
    const r = await invoke(['pay', '--json'], fail);
    assert.equal(r.status, status);
    assert.equal(r.calls.length, 1);
    assert.deepEqual(json(r), { ok: false, code, message: 'Stopped', hint: opts.hint, exitCode: status });
    const human = await invoke(['pay'], fail);
    assert.equal(human.stdout, '');
    assert.equal(human.stderr, '[' + code + '] Stopped\nCheck the order.\n');
  }
});

test('unexpected failures hide diagnostics and keep an uncertain payment at exit 4', async () => {
  const fail = () => { throw new Error('private diagnostics'); };
  const human = await invoke(['pay'], fail);
  assert.equal(human.status, 1);
  assert.equal(human.stdout, '');
  assert.doesNotMatch(human.stderr, /private|\bat |\.mjs/);
  const r = await invoke(['--json', 'pay'], fail);
  assert.equal(json(r).exitCode, 1);
  assert.doesNotMatch(r.stdout, /private|stack/);
  const pending = await invoke(['pay', '--json'], () => { throw { paymentUncertain: true }; });
  assert.equal(pending.status, 4);
  assert.match(json(pending).hint, /Do not pay again/);
  assert.equal(pending.calls.length, 1);
});

test('pay --json prints only available public references when settlement is uncertain', async () => {
  const invoiceId = 'ab'.repeat(32), txHash = 'cd'.repeat(32);
  const privateData = { headers: { Authorization: 'Payment signed' }, secret: 'S' + 'B'.repeat(55) };
  for (const publicData of [{ invoiceId }, { invoiceId, txHash, status: 504 }]) {
    const details = { ...privateData, ...publicData };
    const result = await invoke(['pay', '--json'], () => { throw uncertain('Pending', { details }); });
    assert.equal(result.status, 4);
    assert.deepEqual(json(result), { ok: false, code: null, message: 'Pending', hint: null, exitCode: 4, ...publicData });
  }
  const invalid = { invoiceId: privateData.secret, txHash: 'Payment signed', status: privateData.headers };
  const bad = await invoke(['pay', '--json'], () => { throw uncertain('Pending', { details: invalid }); });
  assert.deepEqual(json(bad), { ok: false, code: null, message: 'Pending', hint: null, exitCode: 4 });
  const raw = await invoke(['pay', '--json'], () => { throw { ...privateData, paymentUncertain: true, invoiceId }; });
  assert.equal(json(raw).invoiceId, invoiceId);
  assert.doesNotMatch(raw.stdout, /signed|secret|headers/);
});

test('seed-shaped text is blocked in arguments and redacted from both streams', async () => {
  const fake = 'S' + 'Z'.repeat(55);
  const bad = await invoke(['pay', '--source=' + fake, '--json']);
  assert.equal(bad.status, 2);
  assert.deepEqual(bad.loaded, []);
  const r = await invoke(['quote', '--json'], ({ io }) => {
    io.note(fake);
    return { data: { value: fake }, text: [] };
  });
  assert.equal(json(r).value, '[redacted]');
  assert.equal(r.stderr, '[redacted]\n');
  const err = await invoke(['pay', '--json'], () => { throw refused(fake, { hint: fake, code: fake }); });
  assert.equal(json(err).message, '[redacted]');
  assert.ok(!(bad.stdout + err.stdout).includes(fake));
});
