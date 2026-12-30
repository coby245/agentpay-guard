// Run from the repository root with a funded Testnet identity: node examples/api-shop.mjs shop
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { Keypair } from '@stellar/stellar-sdk';
import { createStellar } from '../cli/lib/stellar.mjs';
import { createInvoiceDesk } from '../sdk/merchant-invoices.mjs';
import { NATIVE_SAC, parseExactStroops } from '../src/contract.mjs';
import { ensureFunded } from '../src/stellar.mjs';
import { startLocalMppChargeServer } from '../x402/vault-mpp.mjs';

// Edit the route, product code, XLM price and paid response here.
const path = '/api/forecast';
const sku = 'forecast-v1';
const price = '0.37';
const resourcePayload = { sku, city: 'Hue', forecast: 'Light rain' };

export async function startApiShop({ merchantKeypair, feePayerSecret, port = 4023 }, invoiceApi) {
  const server = createServer();
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const host = `127.0.0.1:${server.address().port}`;
  const url = `http://${host}${path}`;
  try {
    const invoices = createInvoiceDesk({ merchantKeypair, catalog: [{ url, sku, price, asset: NATIVE_SAC }] }, invoiceApi);
    const mpp = await startLocalMppChargeServer({
      feePayerSecret, recipient: merchantKeypair.publicKey(), currency: NATIVE_SAC,
      amountStroops: String(parseExactStroops(price)), resourcePayload, invoices,
    });

    // The MPP helper serves a fixed GET path. Keep its invoice handler and forward only these two routes.
    server.on('request', (req, res) => {
      const buy = req.method === 'GET' && req.url === path;
      const issue = req.method === 'POST' && req.url === invoices.path;
      if (!buy && !issue) return res.writeHead(404).end();
      const headers = { host };
      if (buy && req.headers.authorization) headers.authorization = req.headers.authorization;
      if (issue && req.headers['content-type']) headers['content-type'] = req.headers['content-type'];
      const target = buy ? mpp.url : new URL(invoices.path, mpp.url);
      const upstream = request(target, { method: req.method, headers }, reply => {
        res.writeHead(reply.statusCode, reply.headers); // Includes WWW-Authenticate or Payment-Receipt.
        reply.on('error', () => res.destroy());
        reply.pipe(res);
      });
      upstream.on('error', () => {
        if (res.headersSent) res.destroy();
        else res.writeHead(502).end();
      });
      req.on('error', () => upstream.destroy());
      if (issue) req.pipe(upstream);
      else upstream.end();
    });
    return { url, close: async () => { server.close(); await mpp.close(); } };
  } catch (error) {
    server.close();
    throw error;
  }
}

if (import.meta.main) {
  const merchantKeypair = Keypair.fromSecret(await createStellar().secret(process.argv[2]));
  const sponsor = Keypair.random();
  await ensureFunded(sponsor.publicKey());
  const shop = await startApiShop({ merchantKeypair, feePayerSecret: sponsor.secret() });
  console.log(`Shop open at ${shop.url}. It sells ${sku} for ${price} XLM. Press Ctrl+C to stop.`);
}
