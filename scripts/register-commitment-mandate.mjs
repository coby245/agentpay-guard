// Owner script (v5): register canonical-purchase-commitment buyer
// mandates on the EXISTING v4 vaults (no redeploy) and point
// deployment.json / deployment-usdc.json demoMandate at them. The old
// label-hash mandates stay on-chain and are recorded as previousMandate.
// Reads owner secret from .env.owner via loadWallets({includeOwner:true}).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadWallets } from '../src/stellar.mjs';
import { NATIVE_SAC, registerMandate, latestLedger } from '../src/contract.mjs';
import { premiumSignalCommitment, computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';

const { owner, merchant } = await loadWallets({ includeOwner: true });
const expiryLedger = (await latestLedger()) + 1_000_000;
const nonce = () => crypto.randomInt(1, 2 ** 31);

async function upgrade(file, { asset, amountBoundStroops, maxAmount, origin, path: routePath, maxKey }) {
  const p = path.resolve(process.cwd(), file);
  const deployment = JSON.parse(fs.readFileSync(p, 'utf8'));
  const commitment = premiumSignalCommitment({
    merchant: merchant.publicKey(), asset, amountBoundStroops,
    expiryLedger, origin, path: routePath,
  });
  const purposeHashHex = computePurchaseCommitment(commitment);
  const mandate = await registerMandate({
    contractId: deployment.contractId, ownerKeypair: owner,
    merchant: merchant.publicKey(), purposeHashHex,
    maxAmount, expiryLedger, nonce: nonce(),
  });
  console.log(`${file}: mandate ${mandate.mandateId} tx ${mandate.txHash} commitment ${purposeHashHex}`);
  deployment.previousMandate = deployment.demoMandate || null;
  deployment.demoMandate = {
    mandateId: mandate.mandateId, merchant: merchant.publicKey(),
    purpose: 'premium-market-signal', purposeHashHex, commitment,
    [maxKey]: maxAmount, expiryLedger, registerTxHash: mandate.txHash,
  };
  deployment.version = 5;
  fs.writeFileSync(p, JSON.stringify(deployment, null, 2) + '\n');
  return mandate;
}

await upgrade('deployment.json', {
  asset: NATIVE_SAC, amountBoundStroops: '30000000', maxAmount: 20,
  origin: 'http://127.0.0.1:4020', path: '/api/merchant/data', maxKey: 'maxAmountXLM',
});
const usdc = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'deployment-usdc.json'), 'utf8'));
await upgrade('deployment-usdc.json', {
  asset: usdc.tokenSac, amountBoundStroops: '10000000', maxAmount: 4,
  origin: 'http://localhost:4030', path: '/api/premium-signal', maxKey: 'maxAmountUSDC',
});
console.log('Done. Old label-hash mandates recorded as previousMandate.');
