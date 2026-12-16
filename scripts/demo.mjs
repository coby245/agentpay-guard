// End-to-end demo against a locally started server, using real Stellar
// testnet transactions. Run: npm run demo
import { createApp } from '../src/server.mjs';

const { server, agent, merchant } = await createApp();
// Loopback only: the demo must never expose the token-guarded write API
// (or the dashboard page that embeds the token) to the LAN.
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
console.log('Agent   :', agent.publicKey());
console.log('Merchant:', merchant.publicKey());

// Fetch the dashboard like a browser would; it embeds the local API token.
const dashboard = await (await fetch(base + '/')).text();
const token = dashboard.match(/const APG_TOKEN=['"]([^'"]+)['"]/)?.[1];
if (!token) throw new Error('dashboard did not embed an API token');
const authHeaders = { 'Content-Type': 'application/json', 'x-apg-token': token };

async function call(label, method, path) {
  const res = await fetch(base + path, {
    method,
    headers: method === 'POST' ? authHeaders : undefined,
    body: method === 'POST' ? '{}' : undefined,
  });
  const body = await res.json();
  console.log(`\n=== ${label} -> HTTP ${res.status} ===`);
  console.log(JSON.stringify(body, null, 2));
  return { status: res.status, body };
}

try {
  const buy = await call('1. Pay-per-call: 402 invoice -> pay 1.5 XLM -> data released', 'POST', '/api/demo/buy-data');
  await call('2. Oversized 50 XLM (expect 403 BLOCKED)', 'POST', '/api/demo/oversized');
  await call('3. Stranger wallet (expect 403 BLOCKED)', 'POST', '/api/demo/stranger');
  const large = await call('4. Large 8 XLM (expect 202 NEEDS_APPROVAL)', 'POST', '/api/demo/large');
  if (large.body.pendingId) {
    await call('5. Human approves the 8 XLM payment', 'POST', `/api/approvals/${large.body.pendingId}/approve`);
  }
  // Replay protection: redeeming the same invoice/tx again must fail.
  if (buy.body.invoice && buy.body.payment?.txHash) {
    const res = await fetch(base + '/api/merchant/redeem', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ invoiceId: buy.body.invoice.id, txHash: buy.body.payment.txHash }),
    });
    console.log(`\n=== 6. Replay same tx hash (expect 409) -> HTTP ${res.status} ===`);
    console.log(JSON.stringify(await res.json(), null, 2));
  }
  const state = await (await fetch(base + '/api/state')).json();
  console.log('\n=== Final state ===');
  console.log('Agent balance   :', state.agent.balanceXLM, 'XLM');
  console.log('Merchant balance:', state.merchant.balanceXLM, 'XLM');
  console.log('Spent today     :', state.spentTodayXLM, 'XLM');
} finally {
  server.close();
}
