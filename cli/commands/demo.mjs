import { randomBytes } from 'node:crypto';
import {
  Account, Address, Contract, Keypair, Networks, Operation, StrKey, TransactionBuilder, nativeToScVal, scValToNative,
} from '@stellar/stellar-sdk';
import { computePurchaseCommitment, premiumSignalCommitment } from '../../sdk/purchase-commitment.mjs';
import {
  NATIVE_SAC, RPC_URL, addr, i128, invokeContract, parseCheckAuthError, readMandate,
  registerInvoice, registerMandate, rpc, toStroops,
} from '../../src/contract.mjs';
import { CliError, uncertain, usage as badUsage } from '../lib/errors.mjs';

export const summary = 'Try a purchase with temporary Testnet accounts.';
export const usage = `stellar agentpay demo

Run a local MPP shop and pay it on Stellar Testnet. Requires internet access.
Friendbot funds new accounts. Keys stay in memory.`;
export const options = {};

const WASM = '11843f097042ea78de56fba3d76a2b0386a3bdf4687e67fa37636184c0712aba';
const NETWORK = 'stellar:testnet';
const PRICE = '1.5';
const AMOUNT = String(toStroops(PRICE));
const SKU = 'daily-signal';
const OTHER = 'weekly-signal';
const HEX = /^[a-f0-9]{64}$/;
const txUrl = hash => `https://stellar.expert/explorer/testnet/tx/${hash}`;
const bytes = value => nativeToScVal(value, { type: 'bytes' });
const transaction = source => new TransactionBuilder(source, { fee: '1000000', networkPassphrase: Networks.TESTNET });

function check(ok, message) {
  if (!ok) throw new CliError(message);
}

async function fund(key, fetchImpl) {
  const res = await fetchImpl(`https://friendbot.stellar.org/?addr=${key}`, {
    redirect: 'error', signal: AbortSignal.timeout(30_000),
  });
  await res.body?.cancel();
  check(res.ok, `Friendbot returned HTTP ${res.status}.`);
}

async function deploy(owner, agent) {
  const source = owner.publicKey();
  const op = Operation.createCustomContract({
    address: Address.fromString(source), wasmHash: Buffer.from(WASM, 'hex'), salt: randomBytes(32),
    constructorArgs: [addr(source), addr(agent.publicKey()), addr(NATIVE_SAC), i128(2), i128(10), nativeToScVal(true)],
  });
  const tx = transaction(await rpc.getAccount(source)).addOperation(op).setTimeout(120).build();
  const prepared = await rpc.prepareTransaction(tx);
  prepared.sign(owner);
  const sent = await rpc.sendTransaction(prepared);
  check(sent.status === 'PENDING' || sent.status === 'DUPLICATE', 'Testnet did not accept the vault deployment.');
  const result = await rpc.pollTransaction(sent.hash, { attempts: 30 });
  check(result.status === 'SUCCESS', 'Vault deployment was not confirmed.');
  return { contractId: scValToNative(result.returnValue), ledger: result.ledger };
}

// The host can mask the MPP rejection as Auth/InvalidAction. Ask the vault for the exact error without signing.
async function replayError(contractId, agent, merchant, invoiceId) {
  const op = new Contract(contractId).call('spend_invoice', bytes(Buffer.from(invoiceId, 'hex')), addr(merchant), i128(PRICE));
  const tx = transaction(new Account(agent, '0')).addOperation(op).setTimeout(60).build();
  const sim = await rpc.simulateTransaction(tx);
  return sim.error && parseCheckAuthError(sim);
}

const live = {
  deploy, invokeContract, registerMandate, readMandate, registerInvoice, replayError,
  loadMpp: () => import('../../x402/vault-mpp.mjs'),
  getTransaction: hash => rpc.getTransaction(hash),
};

function paymentLink(result) {
  const hash = [result.txHash, result.receipt?.reference].find(value => typeof value === 'string' && HEX.test(value));
  return hash && txUrl(hash);
}

function checkOutcome(result, confirmedPurchase) {
  if (!result?.paymentUncertain) return;
  const hint = `Do not pay again. Check ${paymentLink(result) ?? 'the Testnet ledger'}.`;
  throw uncertain(confirmedPurchase ? 'The paid invoice check did not finish.' : 'MPP payment outcome unknown.', {
    hint: confirmedPurchase ? `${confirmedPurchase} ${hint}` : hint,
  });
}

export async function run({ positionals, io }, api = live) {
  if (positionals.length) throw badUsage('Usage: stellar agentpay demo');
  let stage = 'funding the Testnet accounts';
  let shop, explorer, confirmedPurchase;
  try {
    const owner = Keypair.random(), seller = Keypair.random(), agent = Keypair.random();
    const merchant = seller.publicKey();
    io.note('Funding the buyer and shop with Friendbot. The agent stays unfunded.');
    const [mpp] = await Promise.all([api.loadMpp(), fund(owner.publicKey(), io.fetchImpl), fund(merchant, io.fetchImpl)]);
    stage = 'creating the Testnet vault';
    io.note('Creating an invoice-based vault on Testnet...');
    const { contractId, ledger } = await api.deploy(owner, agent);
    check(StrKey.isValidContract(contractId) && Number.isSafeInteger(ledger), 'Invalid vault deployment result.');
    const configure = async (method, ...args) => {
      const result = await api.invokeContract({ contractId, method, signer: owner, args });
      check(HEX.test(result.txHash), `Missing Testnet transaction for ${method}.`);
    };
    await configure('add_merchant_with_cap', addr(merchant), i128(5));
    stage = 'starting the local MPP shop';
    shop = await mpp.startLocalMppChargeServer({
      feePayerSecret: seller.secret(), recipient: merchant, currency: NATIVE_SAC, amountStroops: AMOUNT,
      network: NETWORK, rpcUrl: RPC_URL, resourcePayload: { sku: SKU },
    });
    const { origin, pathname } = new URL(shop.url);
    const expiryLedger = ledger + 17_280;
    const commitment = premiumSignalCommitment({
      merchant, asset: NATIVE_SAC, amountBoundStroops: AMOUNT, expiryLedger, origin, path: pathname, sku: SKU,
    });
    const purposeHashHex = computePurchaseCommitment(commitment);
    stage = 'registering the approval';
    io.note(`Approving ${SKU} for ${PRICE} XLM...`);
    const { mandateId } = await api.registerMandate({
      contractId, ownerKeypair: owner, merchant, purposeHashHex, maxAmount: PRICE, expiryLedger, nonce: 1,
    });
    check(HEX.test(mandateId), 'Invalid mandate ID.');
    const invoice = hash => api.registerInvoice({
      contractId, merchantKeypair: seller, amount: PRICE, purposeHashHex: hash, expiryLedger, nonce: 1, mandateId,
    });
    const readApproval = () => api.readMandate(contractId, owner.publicKey(), mandateId);
    const [approved] = await Promise.all([
      readApproval(),
      configure('set_agent_signer', bytes(agent.rawPublicKey())),
    ]);
    check(approved?.purposeHashHex === purposeHashHex && approved.merchant === merchant && approved.spent === 0 &&
      approved.maxAmount === Number(PRICE) && approved.expiryLedger === expiryLedger && approved.revoked === false,
      'The Testnet approval differs from the order.');

    stage = 'checking the substitute item';
    const wrong = await invoice(computePurchaseCommitment({ ...commitment, sku: OTHER }));
    check(wrong.ok === false && wrong.blockedBy === 'soroban-contract' && wrong.error === 'MandateMismatch',
      'Expected the vault to reject the substitute item with MandateMismatch.');

    stage = 'funding the vault and registering the approved invoice';
    io.note('Registering the approved invoice and funding the vault...');
    const [right] = await Promise.all([invoice(purposeHashHex), configure('deposit', addr(owner.publicKey()), i128(5))]);
    const { invoiceId } = right;
    check(right.ok === true && HEX.test(invoiceId), 'The shop could not register the approved invoice.');
    const pay = () => mpp.payMppFromVault({
      url: shop.url, vaultContractId: contractId, agentSecret: agent.secret(), invoiceId, rpcUrl: RPC_URL,
      maxAmountAtomic: AMOUNT, commitment, approvedCommitmentHash: purposeHashHex, fetchImpl: io.fetchImpl,
    });
    stage = 'paying the approved invoice';
    io.note('Paying through the local MPP shop...');
    const paid = await pay();
    checkOutcome(paid);
    explorer = paymentLink(paid);
    const { txHash, receipt, body } = paid;
    check(paid.status === 200 && paid.challengeId && HEX.test(txHash) && receipt?.method === 'stellar' && receipt.status === 'success' &&
      receipt.reference === txHash && body?.sku === SKU && body.mppSettlement?.payerVault === contractId &&
      body.mppSettlement.txHash === txHash, 'Expected the approved item and a matching MPP receipt.');
    stage = 'verifying the payment on Testnet';
    const [settlement, debited] = await Promise.all([api.getTransaction(txHash), readApproval()]);
    check(settlement.status === 'SUCCESS' && Number.isSafeInteger(settlement.ledger) && settlement.ledger > ledger,
      'Testnet did not confirm the payment.');
    check(debited?.spent === Number(PRICE) && debited.remaining === 0, 'The vault did not spend the approved amount.');
    confirmedPurchase = `Testnet confirmed the purchase. ${explorer}`;

    stage = 'checking the paid invoice';
    io.note('Checking whether the shop can charge the same invoice again...');
    const replay = await pay();
    checkOutcome(replay, confirmedPurchase);
    const reason = replay.body?.reasonCode;
    check(replay.status === 402 && !replay.receipt && !replay.txHash && replay.challengeId && replay.challengeId !== paid.challengeId &&
      (reason === 'invoice_already_used' || (reason === 'verification_failed' &&
        replay.body.detail?.startsWith('Soroban enforce simulation rejected transfer:'))),
      'Expected MPP to reject a second payment for the same invoice.');
    const error = await api.replayError(contractId, agent.publicKey(), merchant, invoiceId);
    check(error === 'InvoiceAlreadyUsed', 'Expected the contract to report InvoiceAlreadyUsed.');
    return {
      data: {
        network: NETWORK, protocol: 'mpp', vault: contractId, mandateId, invoiceId, sku: SKU, amountStroops: AMOUNT,
        substitute: { sku: OTHER, error: wrong.error }, txHash, explorer, ledger: settlement.ledger,
        replay: { status: replay.status, error },
      },
      text: [
        `1. Buyer approved ${SKU} for ${PRICE} XLM on Testnet.`,
        `2. Vault rejected ${OTHER} at the same price (${wrong.error}).`,
        `3. Agent paid ${PRICE} XLM for ${SKU} via MPP. ${explorer}`,
        `4. Vault rejected a second payment for the same invoice (${error}).`,
      ],
    };
  } catch (err) {
    checkOutcome(err, confirmedPurchase);
    const failure = err instanceof CliError ? err : new CliError(`Demo failed while ${stage}.`);
    if (explorer && !failure.hint) failure.hint = confirmedPurchase ?? `Do not pay again. Check the payment at ${explorer}`;
    throw failure;
  } finally {
    if (shop) await shop.close();
  }
}
