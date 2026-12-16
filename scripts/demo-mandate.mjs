// v4 proof run against the deployed XLM vault (testnet):
//   1. direct spend()            -> rejected InvoiceOnlyMode
//   2. outside-mandate invoice   -> rejected MandateMismatch
//   3. mandate invoice register  -> tx
//   4. tampered amount           -> rejected InvoiceMismatch
//   5. exact invoice payment     -> tx (1.5 XLM)
//   6. replay                    -> rejected InvoiceAlreadyUsed
// Rejects happen at simulation: nothing is signed or submitted.
// Writes the evidence into deployment.json (demoEvidence).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadWallets } from '../src/stellar.mjs';
import { computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';
import {
  loadDeployment, contractSpend, registerInvoice, spendInvoice,
  latestLedger, readMandate, readContractState,
} from '../src/contract.mjs';

const deployment = loadDeployment();
if (!deployment?.demoMandate) {
  console.error('No demoMandate in deployment.json. Run: npm run deploy:contract');
  process.exit(1);
}
const { agent, merchant } = await loadWallets();
const contractId = deployment.contractId;
const mandate = deployment.demoMandate;
const amount = Number(process.env.DEMO_AMOUNT || 1.5);
const expiryLedger = Math.min((await latestLedger()) + 200, mandate.expiryLedger);
const show = (label, r) => console.log(`${label}: ${JSON.stringify(r)}`);

const state = await readContractState(contractId, agent.publicKey());
show('vault state', { balanceXLM: state.balanceXLM, invoiceOnly: state.invoiceOnly, remainingTodayXLM: state.remainingTodayXLM });
show('mandate before', await readMandate(contractId, agent.publicKey(), mandate.mandateId));

const direct = await contractSpend({ contractId, agentKeypair: agent, merchant: merchant.publicKey(), amountXLM: amount });
show('1 direct spend (expect InvoiceOnlyMode)', direct);

const outside = await registerInvoice({
  contractId, merchantKeypair: merchant, amount,
  purposeHashHex: mandate.commitment
    ? computePurchaseCommitment({ ...mandate.commitment, sku: 'premium-market-signal-pro', path: '/api/merchant/premium-plus' })
    : crypto.createHash('sha256').update('unmandated-purpose').digest('hex'),
  expiryLedger, nonce: crypto.randomInt(1, 2 ** 31), mandateId: mandate.mandateId,
});
show('2 outside-mandate invoice (expect MandateMismatch)', outside);

const reg = await registerInvoice({
  contractId, merchantKeypair: merchant, amount,
  purposeHashHex: mandate.purposeHashHex, expiryLedger,
  nonce: crypto.randomInt(1, 2 ** 31), mandateId: mandate.mandateId,
});
show('3 register mandate invoice', reg);
if (!reg.ok) process.exit(1);

const tamper = await spendInvoice({ contractId, agentKeypair: agent, invoiceId: reg.invoiceId, merchant: merchant.publicKey(), amount: 9 });
show('4 tampered amount (expect InvoiceMismatch)', tamper);

const pay = await spendInvoice({ contractId, agentKeypair: agent, invoiceId: reg.invoiceId, merchant: merchant.publicKey(), amount });
show(`5 pay exact invoice ${amount} XLM`, pay);

const replay = await spendInvoice({ contractId, agentKeypair: agent, invoiceId: reg.invoiceId, merchant: merchant.publicKey(), amount });
show('6 replay (expect InvoiceAlreadyUsed)', replay);

show('mandate after', await readMandate(contractId, agent.publicKey(), mandate.mandateId));

deployment.demoEvidence = {
  mandateId: mandate.mandateId,
  directSpendAttempt: direct.ok ? direct.txHash : `rejected at simulation: ${direct.error}`,
  outsideMandateInvoice: outside.ok ? outside.txHash : `rejected at simulation: ${outside.error}`,
  invoiceRegister: reg.txHash,
  invoiceId: reg.invoiceId,
  invoiceTamperAttempt: tamper.ok ? tamper.txHash : `rejected at simulation: ${tamper.error}`,
  mandateInvoiceSpend: pay.txHash || null, amountXLM: amount, commitmentHash: mandate.purposeHashHex,
  invoiceReplayAttempt: replay.ok ? replay.txHash : `rejected at simulation: ${replay.error}`,
  ranAt: new Date().toISOString(),
};
fs.writeFileSync(path.resolve(process.cwd(), 'deployment.json'), JSON.stringify(deployment, null, 2) + '\n');
console.log('Wrote demoEvidence into deployment.json');
if (!pay.ok || direct.ok || outside.ok || replay.ok) process.exit(1);
