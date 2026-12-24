// A small Testnet shop that charges 1.5 XLM over MPP.
//   node examples/mpp-shop.mjs <shop G... address>
import { Keypair } from '@stellar/stellar-sdk';
import { NATIVE_SAC } from '../src/contract.mjs';
import { ensureFunded } from '../src/stellar.mjs';
import { startLocalMppChargeServer } from '../x402/vault-mpp.mjs';

const recipient = process.argv[2];
if (!/^G[A-Z2-7]{55}$/.test(recipient ?? '')) {
  console.error('Usage: node examples/mpp-shop.mjs <shop G... address>');
  process.exit(2);
}
const sponsor = Keypair.random(); // pays network fees, lives in memory
await ensureFunded(sponsor.publicKey());
const shop = await startLocalMppChargeServer({
  feePayerSecret: sponsor.secret(), recipient, currency: NATIVE_SAC, network: 'stellar:testnet',
  amountStroops: '15000000', port: 4022, resourcePayload: { sku: 'daily-signal', signal: 'sample data' },
});
console.log(`Shop open at ${shop.url}. Press Ctrl+C to stop.`);
