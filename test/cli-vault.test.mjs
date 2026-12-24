import assert from 'node:assert/strict';
import test from 'node:test';
import { parseArgs } from 'node:util';
import { Asset, Networks, StrKey } from '@stellar/stellar-sdk';
import { options, run, summary, usage } from '../cli/commands/vault.mjs';
import { CliError, refused, uncertain } from '../cli/lib/errors.mjs';
import { main } from '../cli/stellar-agentpay.mjs';

const publicKey = byte => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, byte));
const owner = publicKey(1);
const agentBytes = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
const agent = StrKey.encodeEd25519PublicKey(agentBytes);
const merchant = publicKey(3);
const vault = StrKey.encodeContract(Buffer.alloc(32, 4));
const native = Asset.native().contractId(Networks.TESTNET);
const usdc = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const create = ['create', '--source', 'buyer', '--agent', 'bot', '--merchant', 'shop'];
const show = ['show', vault, '--source', 'reader'];
const steps = ['add_merchant_with_cap', 'set_agent_signer', 'deposit'];
const state = {
  owner, agent, token: usdc, paused: true, invoice_only: false, per_tx_cap: '20000000',
  daily_cap: '100000000', spent_today: 0, remaining_today: '100000000', balance: '9007199254740993',
};

function fixture({ failAt, error, reply = state } = {}) {
  const calls = [], notes = [], lookups = [];
  const stellar = {
    async publicKey(name) {
      lookups.push(name);
      return ({ buyer: owner, bot: agent, shop: merchant })[name] ?? name;
    },
    async deploy(input) {
      calls.push(input);
      if (failAt === 'deploy') throw error;
      return vault;
    },
    async invoke(input) {
      calls.push(input);
      if (input.fn === failAt) throw error;
      return input.fn === 'get_state' ? reply : null;
    },
  };
  const io = { stellar, note: line => notes.push(line) };
  const execute = args => run({ ...parseArgs({ args, options, allowPositionals: true }), io });
  return { execute, calls, notes, lookups, stellar };
}

test('vault help describes both commands and create uses the Testnet defaults in order', async () => {
  assert.doesNotMatch(summary, /\n/);
  assert.match(usage, /vault create/);
  assert.match(usage, /vault show/);
  const { execute, calls, notes, lookups } = fixture();
  const { data, text } = await execute(create);
  assert.deepEqual(lookups, ['buyer', 'bot', 'shop']);
  const common = { contractId: vault, source: 'buyer' };
  assert.deepEqual(calls, [
    {
      source: 'buyer', wasmHash: '11843f097042ea78de56fba3d76a2b0386a3bdf4687e67fa37636184c0712aba',
      args: { owner, agent, token: native, per_tx_cap: '20000000', daily_cap: '100000000', invoice_only: true },
    },
    { ...common, fn: steps[0], args: { merchant, cap: '100000000' } },
    { ...common, fn: steps[1], args: { agent_pubkey: agentBytes.toString('hex') } },
    { ...common, fn: steps[2], args: { from: owner, amount: '50000000' } },
  ]);
  assert.equal(data.network, 'stellar:testnet');
  assert.equal(data.vault, vault);
  assert.equal(data.invoiceOnly, true);
  assert.equal(data.explorer, 'https://stellar.expert/explorer/testnet/contract/' + vault);
  assert.ok(notes.some(line => line.includes(vault)));
  assert.ok(text.some(line => line.includes(vault)));
  assert.doesNotThrow(() => JSON.stringify(data));
});

test('USDC, a public merchant address and exact amounts from one stroop to i128 max', async () => {
  const { execute, calls } = fixture();
  const { data, text } = await execute([...create.slice(0, -1), merchant, '--token', 'usdc',
    '--deposit', '900719925.4740993', '--per-payment', '0.0000001',
    '--per-day', '17014118346046923173168730371588.4105727']);
  assert.equal(calls[0].args.token, usdc);
  assert.equal(calls[0].args.per_tx_cap, '1');
  assert.equal(calls[0].args.daily_cap, ((1n << 127n) - 1n).toString());
  assert.deepEqual(calls[1].args, { merchant, cap: calls[0].args.daily_cap });
  assert.equal(calls[3].args.amount, '9007199254740993');
  assert.equal(data.depositStroops, calls[3].args.amount);
  assert.match(text.join('\n'), /900719925\.4740993/);
});

test('accepts explicit native and custom token contract IDs', async () => {
  const custom = StrKey.encodeContract(Buffer.alloc(32, 7));
  for (const [token, expected] of [['native', native], [custom, custom]]) {
    const { execute, calls } = fixture();
    await execute([...create, '--token', token]);
    assert.equal(calls[0].args.token, expected);
  }
});

test('invalid arguments stop before key lookup or deployment', async () => {
  const { execute, calls, lookups } = fixture();
  for (const args of [
    [], ['other'], ['create'], create.slice(0, -2), [...create, 'extra'], [...create.slice(0, -1), ' '],
    ['create', '--source', 'buyer', '--merchant', 'shop'], [...create, '--token', owner],
    [...create, '--token', 'unknown'], [...create, '--deposit', '0'], [...create, '--per-day=-1'],
    [...create, '--per-payment', '0.00000001'], [...create, '--deposit', '1e3'],
    [...create, '--per-day', '17014118346046923173168730371588.4105728'],
    ['show', vault], ['show', owner, '--source', 'buyer'], [...show, 'extra'], [...show, '--deposit', '1'],
  ]) {
    await assert.rejects(execute(args), { name: 'CliError', exitCode: 2 });
  }
  assert.deepEqual(lookups, []);
  assert.deepEqual(calls, []);
});

test('invalid public key stops before deploy', async () => {
  const { execute, calls } = fixture();
  await assert.rejects(execute([...create.slice(0, -1), 'invalid']), CliError);
  assert.deepEqual(calls, []);
});

test('deployment failure preserves the CLI error and skips all invokes', async () => {
  const error = new CliError('Deployment failed.');
  const { execute, calls } = fixture({ failAt: 'deploy', error });
  await assert.rejects(execute(create), err => err === error);
  assert.equal(calls.length, 1);
});

for (const [index, failAt] of steps.entries()) {
  test(`reports the deployed vault and stops at ${failAt} without retrying`, async () => {
    const error = [refused('Rejected.', { code: 'InvalidAmount' }), new Error('raw diagnostic'),
      uncertain('No confirmation.', { hint: 'Check Testnet before retrying.' })][index];
    const { execute, calls } = fixture({ failAt, error });
    await assert.rejects(execute(create), err => {
      assert.ok(err instanceof CliError);
      assert.equal(err.exitCode, [3, 1, 4][index]);
      assert.equal(err.code, error.code ?? null);
      assert.ok(err.message.includes(vault) && err.message.includes(failAt));
      assert.doesNotMatch(err.message, /raw diagnostic/);
      assert.deepEqual(err.details, { vault, step: failAt });
      if (error.hint) assert.equal(err.hint, error.hint);
      return true;
    });
    assert.deepEqual(calls.map(c => c.fn ?? 'deploy'), ['deploy', ...steps.slice(0, index + 1)]);
  });
}

test('show reads get_state without signing and formats exact balances and flags', async () => {
  const { execute, calls, lookups } = fixture();
  const { data, text } = await execute(show);
  assert.deepEqual(calls, [{ contractId: vault, source: 'reader', fn: 'get_state', args: {}, readOnly: true }]);
  assert.deepEqual(lookups, []);
  assert.equal(data.balanceStroops, state.balance);
  assert.equal(data.spentTodayStroops, '0');
  assert.equal(data.token, usdc);
  assert.equal(data.paused, true);
  assert.equal(data.invoiceOnly, false);
  assert.match(text.join('\n'), /Balance +900719925\.4740993/);
  assert.match(text.join('\n'), /Spent today +0 +Remaining today +10/);
});

test('show rejects missing or invalid state fields', async () => {
  for (const reply of [null, {}, { ...state, invoice_only: 'false' }, { ...state, balance: 'invalid' },
    { ...state, daily_cap: ['100'] }, { ...state, remaining_today: -1 },
    { ...state, spent_today: Number.MAX_SAFE_INTEGER + 1 }, { ...state, balance: String(1n << 127n) }]) {
    await assert.rejects(fixture({ reply }).execute(show), { name: 'CliError', exitCode: 1 });
  }
});

test('vault create --json keeps the address and unconfirmed deposit step in the error output', async () => {
  const error = uncertain('Deposit not confirmed.', { hint: 'Check Testnet before retrying.' });
  const { stellar, calls } = fixture({ failAt: 'deposit', error });
  let output = '';
  const exit = await main(['vault', ...create, '--json'], {
    createStellar: () => stellar,
    stdout: { write(chunk) { output += chunk; } }, stderr: { write() {} },
  });
  const failure = JSON.parse(output);
  assert.equal(exit, 4);
  assert.equal(failure.ok, false);
  assert.equal(failure.exitCode, exit);
  assert.ok(failure.message.includes(vault) && failure.message.includes('deposit'));
  assert.equal(failure.hint, error.hint);
  assert.equal(calls.length, 4);
});
