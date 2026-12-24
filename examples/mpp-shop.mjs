// A small Testnet shop that charges 1.5 XLM over MPP.
//   node examples/mpp-shop.mjs <identity>          issues its own invoices, signed by a Stellar CLI identity
//   node examples/mpp-shop.mjs <shop G... address> leaves invoices to `stellar agentpay invoice`
// Add --sku weekly-signal to see what happens when the shop sells something else at the same URL and price.
import { parseArgs } from 'node:util';
import { Keypair } from '@stellar/stellar-sdk';
import { createStellar } from '../cli/lib/stellar.mjs';
import { createInvoiceDesk } from '../sdk/merchant-invoices.mjs';
import { NATIVE_SAC } from '../src/contract.mjs';
import { ensureFunded } from '../src/stellar.mjs';
import { startLocalMppChargeServer } from '../x402/vault-mpp.mjs';

const PORT = 4022;
const PRICE = '1.5';
let args;
try {
  args = parseArgs({ allowPositionals: true, options: {
    sku: { type: 'string', default: 'daily-signal' }, 'config-dir': { type: 'string' },
  } });
} catch { /* Show the usage below. */ }
const [shopId] = args?.positionals ?? [];
if (args?.positionals.length !== 1 || !args.values.sku.trim()) {
  console.error('Usage: node examples/mpp-shop.mjs <identity | G... address> [--sku <item>] [--config-dir <dir>]');
  process.exit(2);
}
const { sku, 'config-dir': configDir = null } = args.values;

let recipient = shopId, invoices;
if (!/^G[A-Z2-7]{55}$/.test(shopId)) {
  let merchantKeypair;
  try { merchantKeypair = Keypair.fromSecret(await createStellar({ configDir }).secret(shopId)); }
  catch (error) {
    console.error([error.message, error.hint].filter(Boolean).join(' '));
    process.exit(1);
  }
  recipient = merchantKeypair.publicKey();
  // The shop's own catalog decides which product is sold at a URL.
  invoices = createInvoiceDesk({ merchantKeypair, catalog: [
    { url: `http://127.0.0.1:${PORT}/mpp/signal`, sku, price: PRICE, asset: NATIVE_SAC },
  ] });
}
const sponsor = Keypair.random(); // pays network fees for payments, lives in memory
await ensureFunded(sponsor.publicKey());
const shop = await startLocalMppChargeServer({
  feePayerSecret: sponsor.secret(), recipient, currency: NATIVE_SAC, network: 'stellar:testnet',
  amountStroops: '15000000', port: PORT, resourcePayload: { sku, signal: 'sample data' }, invoices,
});
console.log(`Shop open at ${shop.url}. It sells ${sku}. Press Ctrl+C to stop.`);
console.log(invoices ? 'It issues invoices itself.' : 'Register invoices with stellar agentpay invoice.');
