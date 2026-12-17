import { Asset, Networks } from '@stellar/stellar-sdk';
import { cases, mandateExpiry, merchant } from '../live/compare.mjs';
import { premiumSignalCommitment, verifyPurchaseCommitment } from '../sdk/purchase-commitment.mjs';

// Keep the approved hash independent of the candidate request.
const approvedHash = cases[0].hash;
const args = process.argv.slice(2);
if (args.length > 2) {
  console.error('Usage: node scripts/check-request.mjs [query] [sku] (use "?" for an empty query)');
  process.exit(1);
}
const [query = '', sku = 'premium-market-signal'] = args;
const request = premiumSignalCommitment({
  merchant,
  asset: Asset.native().contractId(Networks.TESTNET),
  amountBoundStroops: '30000000',
  expiryLedger: mandateExpiry,
  query,
  sku,
});
const check = verifyPurchaseCommitment(request, approvedHash, { amountStroops: '15000000' });
console.log('Offline SDK check | 1.5 XLM');
console.log('Approved hash:', approvedHash);
console.log('Request hash:', check.commitmentHash ?? 'invalid descriptor');
if (check.ok) {
  console.log('Request matches the recorded approval.');
} else {
  console.error('Stop before invoicing:', check.reasons.join(', '));
  process.exitCode = 1;
}
