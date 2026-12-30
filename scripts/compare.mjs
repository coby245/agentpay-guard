import * as sdk from '@stellar/stellar-sdk';
import * as comparison from '../live/compare.mjs';
import { computePurchaseCommitment, premiumSignalCommitment } from '../sdk/purchase-commitment.mjs';

const { cases, merchant, mandateExpiry, runComparison, comparisonStatus,
  verifyFlagshipCapabilities, runSecurityDrills } = comparison;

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
  console.error('The comparison still spans different ledgers after three attempts.');
  process.exitCode = 2;
} else if (status !== 'MATCH') {
  if (rows.some(row => row.detail === 'The reference mandate has expired.')) {
    console.error(`The demo mandate expired at ledger ${mandateExpiry}. This check does not use your wallet.`);
    console.error('Check the saved demo with npm run judge -- --offline');
  } else {
    console.error('Inspect each verdict and detail above.');
  }
  process.exitCode = 1;
}

if (process.argv.includes('--capabilities', 2)) {
  const capabilities = await verifyFlagshipCapabilities(sdk);
  console.log(JSON.stringify(capabilities, null, 2));
  if (capabilities.ok !== true) process.exitCode = 1;
}

if (process.argv.includes('--drills', 2)) {
  const drills = await runSecurityDrills(sdk);
  console.log(JSON.stringify(drills, null, 2));
  if (drills.ok !== true) process.exitCode = 1;
}
