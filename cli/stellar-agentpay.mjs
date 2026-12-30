#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { CliError, redactSecrets, uncertain, usage } from './lib/errors.mjs';

const command = (summary, load) => ({ summary, load });
const commands = {
  quote: command('Read an x402 or MPP price quote.', () => import('./commands/quote.mjs')),
  vault: command('Create or inspect a vault.', () => import('./commands/vault.mjs')),
  approve: command('Approve a purchase and save the order.', () => import('./commands/approve.mjs')),
  check: command('Compare a quote with an order without signing.', () => import('./commands/check.mjs')),
  invoice: command('Register a merchant invoice for an order.', () => import('./commands/invoice.mjs')),
  pay: command('Pay an approved invoice from the vault.', () => import('./commands/pay.mjs')),
  demo: command('Try a purchase with temporary Testnet accounts.', () => import('./commands/demo.mjs')),
};

const common = {
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  'config-dir': { type: 'string' },
};

function helpFor(mod) {
  const lines = mod ? [mod.summary, '', mod.usage] : [
    'AgentPay Guard for Stellar Testnet',
    '',
    'Usage',
    '  stellar agentpay <command> [options]',
    '  stellar agentpay <command> --help',
    '',
    'Commands',
    ...Object.entries(commands).map(([name, entry]) => '  ' + name.padEnd(10) + entry.summary),
  ];
  lines.push(
    '',
    'Common options',
    '  --json              Write one JSON object to stdout.',
    '  --config-dir <dir>  Use this Stellar CLI configuration directory.',
    '  -h, --help          Show help.',
    '',
    'Exit codes',
    '  0  Success',
    '  1  Error',
    '  2  Invalid command or arguments',
    '  3  Refused before payment',
    '  4  Payment outcome unknown. Check the ledger. Do not pay again.',
  );
  return { data: { help: lines.join('\n') }, text: lines };
}

function parse(args, options) {
  let parsed;
  try {
    parsed = parseArgs({ args, options, strict: true, allowPositionals: true, tokens: true });
  } catch (error) {
    if (!error.code?.startsWith('ERR_PARSE_ARGS_')) throw error;
    throw usage(error.message.split('\n')[0]);
  }
  const seen = new Set();
  for (const token of parsed.tokens) {
    if (token.kind !== 'option' || options[token.name].multiple) continue;
    if (seen.has(token.name)) throw usage('Repeated option --' + token.name + '.');
    seen.add(token.name);
  }
  return parsed;
}

async function dispatch(args, { loadCommand, createStellar, note }) {
  if (args.some((arg) => redactSecrets(arg) !== arg)) {
    throw usage('Use a Stellar CLI identity. Do not pass secret keys as arguments.');
  }
  // Discover the command before parsing the complete set of options strictly.
  const { positionals: [name] } = parseArgs({ args, options: common, strict: false });
  const mod = Object.hasOwn(commands, name) ? await loadCommand(name) : null;
  const { values, positionals } = parse(args, { ...mod?.options, ...common });
  const { help, json, 'config-dir': configDir = null, ...local } = values;
  if (configDir !== null && !configDir.trim()) throw usage('--config-dir needs a directory.');
  if (name === undefined) return helpFor(null);
  if (!mod || positionals[0] !== name) {
    throw usage('Unknown command ' + JSON.stringify(name) + '. Run stellar agentpay --help.');
  }
  if (help) return helpFor(mod);

  const factory = createStellar ?? (await import('./lib/stellar.mjs')).createStellar;
  const io = { note, stellar: factory({ configDir }), fetchImpl: globalThis.fetch, now: Date.now };
  return mod.run({ values: local, positionals: positionals.slice(1), io });
}

function paymentReferences(details) {
  const fields = {};
  for (const key of ['invoiceId', 'txHash']) {
    const value = details?.[key];
    if (typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value)) fields[key] = value;
  }
  const status = details?.status;
  if (Number.isInteger(status) && status >= 100 && status < 600) fields.status = status;
  return fields;
}

export async function main(args, {
  stdout = process.stdout,
  stderr = process.stderr,
  loadCommand = (name) => commands[name].load(),
  createStellar,
} = {}) {
  // Parse errors must also honor --json, up to the option terminator.
  const end = args.indexOf('--');
  const json = (end < 0 ? args : args.slice(0, end)).includes('--json');
  const note = (line) => stderr.write(redactSecrets(line) + '\n');
  const print = (line) => stdout.write(redactSecrets(line) + '\n');
  try {
    const { data, text } = await dispatch(args, { loadCommand, createStellar, note });
    if (json) print(JSON.stringify({ ok: true, ...data }));
    else if (text.length) print(text.join('\n'));
    return 0;
  } catch (error) {
    const failure = error instanceof CliError ? error
      : error?.paymentUncertain === true
        ? uncertain('Payment outcome unknown.', { hint: 'Check the ledger. Do not pay again.', details: error })
        : new CliError('Unexpected error while running AgentPay Guard.');
    const { code, message, hint, exitCode } = failure;
    if (json) {
      const references = exitCode === 4 ? paymentReferences(failure.details) : {};
      print(JSON.stringify({ ok: false, code, message, hint, exitCode, ...references }));
    } else {
      note(code ? '[' + code + '] ' + message : message);
      if (hint) note(hint);
    }
    return exitCode;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
