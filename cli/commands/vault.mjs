import { StrKey } from '@stellar/stellar-sdk';
import { EXPLORER_CONTRACT, NATIVE_SAC, parseExactStroops } from '../../src/contract.mjs';
import { CliError, uncertain, usage as usageError } from '../lib/errors.mjs';
import { formatUnits } from '../lib/quote.mjs';

const WASM_HASH = '11843f097042ea78de56fba3d76a2b0386a3bdf4687e67fa37636184c0712aba';
const USDC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const MAX_I128 = (1n << 127n) - 1n;

export const summary = 'Create or inspect an AgentPay Guard vault on Stellar Testnet.';
export const usage = `stellar agentpay vault create --source <owner> --agent <identity> --merchant <G...|identity>
  [--token native|usdc|C...] [--deposit 5] [--per-payment 2] [--per-day 10]
stellar agentpay vault show <C...> --source <identity>

Create uses the owner's Stellar CLI identity and requires invoices for payments.
The default token is native XLM. Use tokens with 7 decimal places.
The daily limit applies to both the vault and the merchant.
Show reads the vault state without sending a transaction.`;
export const options = {
  source: { type: 'string' }, agent: { type: 'string' }, merchant: { type: 'string' },
  token: { type: 'string' }, deposit: { type: 'string' },
  'per-payment': { type: 'string' }, 'per-day': { type: 'string' },
};

function identity(value, name) {
  if (!value?.trim() || value.startsWith('-') || /S[A-Z2-7]{55}/i.test(value)) {
    throw usageError(`Provide a Stellar CLI identity for --${name}.`);
  }
  return value;
}

function amount(value, name) {
  const n = parseExactStroops(value);
  if (n === null || n <= 0n || n > MAX_I128) {
    throw usageError(`--${name} needs a positive amount with up to 7 decimals within the i128 range.`);
  }
  return n.toString();
}

function stateAmount(value) {
  if (!(typeof value === 'string' || typeof value === 'bigint' || Number.isSafeInteger(value)) ||
      !/^\d{1,39}$/.test(value) || BigInt(value) > MAX_I128) {
    throw new CliError('Invalid amount returned by get_state.');
  }
  return String(value);
}

function result(vault, fields) {
  const explorer = EXPLORER_CONTRACT + vault;
  const data = { network: 'stellar:testnet', vault, ...fields, explorer };
  const text = [
    `Testnet vault  ${vault}`, `Owner  ${data.owner}`, `Agent  ${data.agent}`, `Token  ${data.token}`,
    `Per payment  ${formatUnits(data.perPaymentStroops)}   Per day  ${formatUnits(data.perDayStroops)}`,
    `Invoices required  ${data.invoiceOnly ? 'yes' : 'no'}`,
  ];
  if (data.merchant) {
    text.push(`Merchant  ${data.merchant}`, `Deposited  ${formatUnits(data.depositStroops)}`);
  } else {
    text.push(`Paused  ${data.paused ? 'yes' : 'no'}`, `Balance  ${formatUnits(data.balanceStroops)}`,
      `Spent today  ${formatUnits(data.spentTodayStroops)}   Remaining today  ${formatUnits(data.remainingTodayStroops)}`);
  }
  return { data, text: [...text, explorer] };
}

async function create(values, { stellar, note }) {
  const { source, token: choice = 'native' } = values;
  const agentId = identity(values.agent, 'agent');
  const merchantId = identity(values.merchant, 'merchant');
  const token = choice === 'native' ? NATIVE_SAC : choice === 'usdc' ? USDC : choice;
  if (!StrKey.isValidContract(token)) throw usageError('Use --token native, usdc or a contract ID (C...).');
  const depositStroops = amount(values.deposit ?? '5', 'deposit');
  const perPaymentStroops = amount(values['per-payment'] ?? '2', 'per-payment');
  const perDayStroops = amount(values['per-day'] ?? '10', 'per-day');

  const owner = await stellar.publicKey(source);
  const agent = await stellar.publicKey(agentId);
  const merchant = await stellar.publicKey(merchantId);
  if (![owner, agent, merchant].every(key => StrKey.isValidEd25519PublicKey(key))) {
    throw new CliError('Expected public account addresses for the owner, agent and merchant.');
  }
  const agentHex = Buffer.from(StrKey.decodeEd25519PublicKey(agent)).toString('hex');
  note(`Deploying a Testnet vault for ${owner}.`);
  const vault = await stellar.deploy({
    wasmHash: WASM_HASH, source,
    args: { owner, agent, token, per_tx_cap: perPaymentStroops, daily_cap: perDayStroops, invoice_only: true },
  });
  if (!StrKey.isValidContract(vault)) {
    throw uncertain('Could not confirm the deployed vault ID.', { hint: 'Check Testnet before creating another vault.' });
  }
  const steps = [
    ['add_merchant_with_cap', { merchant, cap: perDayStroops }, `Created vault ${vault}. Adding merchant ${merchant}.`],
    ['set_agent_signer', { agent_pubkey: agentHex }, `Registering the agent public key ${agent}.`],
    ['deposit', { from: owner, amount: depositStroops }, `Depositing ${formatUnits(depositStroops)} into the vault.`],
  ];
  for (const [fn, args, progress] of steps) {
    try {
      note(progress);
      await stellar.invoke({ contractId: vault, source, fn, args });
    } catch (error) {
      const failure = error instanceof CliError ? error : new CliError('Could not confirm the step.');
      throw new CliError(`Vault ${vault} was created. Setup stopped at ${fn}. ${failure.message}`, {
        exitCode: failure.exitCode, code: failure.code, details: { vault, step: fn },
        hint: failure.hint ?? 'Check the transaction on Testnet. Running create again would deploy another vault.',
      });
    }
  }
  return result(vault, {
    owner, agent, merchant, token, depositStroops, perPaymentStroops, perDayStroops, invoiceOnly: true,
  });
}

async function show(vault, source, stellar) {
  const state = await stellar.invoke({ contractId: vault, source, fn: 'get_state', args: {}, readOnly: true });
  const address = value => StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value);
  if (!state || !address(state.owner) || !address(state.agent) || !StrKey.isValidContract(state.token) ||
      typeof state.paused !== 'boolean' || typeof state.invoice_only !== 'boolean') {
    throw new CliError('Invalid vault state returned by get_state.');
  }
  return result(vault, {
    owner: state.owner, agent: state.agent, token: state.token, paused: state.paused, invoiceOnly: state.invoice_only,
    perPaymentStroops: stateAmount(state.per_tx_cap), perDayStroops: stateAmount(state.daily_cap),
    balanceStroops: stateAmount(state.balance), spentTodayStroops: stateAmount(state.spent_today),
    remainingTodayStroops: stateAmount(state.remaining_today),
  });
}

export async function run({ values, positionals, io }) {
  const [action, vault] = positionals;
  if (action !== 'create' && action !== 'show') throw usageError('Use vault create or vault show.');
  const source = identity(values.source, 'source');
  try {
    if (action === 'create') {
      if (positionals.length !== 1) throw usageError('Vault create takes no positional arguments.');
      return await create(values, io);
    }
    if (positionals.length !== 2 || !StrKey.isValidContract(vault) || Object.keys(values).some(k => k !== 'source')) {
      throw usageError('Use stellar agentpay vault show <C...> --source <identity>.');
    }
    return await show(vault, source, io.stellar);
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(`Could not ${action} the vault on Testnet.`);
  }
}
