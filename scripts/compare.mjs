import * as sdk from '@stellar/stellar-sdk';
import { cases, merchant, mandateExpiry, runComparison, comparisonStatus } from '../live/compare.mjs';
import { computePurchaseCommitment, premiumSignalCommitment } from '../sdk/purchase-commitment.mjs';

const base = premiumSignalCommitment({
  merchant, asset: sdk.Asset.native().contractId(sdk.Networks.TESTNET),
  amountBoundStroops: '30000000', expiryLedger: mandateExpiry,
});
const inputs = [base, { ...base, query: 'tier=pro' }, { ...base, sku: base.sku + '-pro' }];
const hashes = inputs.map(computePurchaseCommitment);
if (cases.some(({ hash }, i) => hash !== hashes[i])) {
  throw new Error('The SDK and browser fixtures disagree. No simulations were requested.');
}
console.log('TESTNET | register_invoice | unsigned simulations | 1.5 XLM | SDK hashes verified');
const rows = await runComparison(sdk);
console.log(JSON.stringify(rows.map((row, i) => ({ name: cases[i].name, ...row })), null, 2));
const status = comparisonStatus(rows);
console.log(status);
if (status === 'SPLIT_LEDGER') {
  console.error('These responses span different ledgers. Run npm run compare again for a single-ledger comparison.');
  process.exitCode = 2;
} else if (status !== 'MATCH') {
  console.error('Inspect each verdict and detail above. For an expired fixture see README.md.');
  process.exitCode = 1;
}
