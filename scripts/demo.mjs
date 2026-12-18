// End-to-end demo against a locally started server, using real Stellar
// testnet transactions. Run: npm run demo
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';

// The server reads the API token when its module loads.
const token = process.env.APG_API_TOKEN ||= randomBytes(24).toString('hex');
const { createApp } = await import('../src/server.mjs');
const { server, agent, merchant } = await createApp();
const authHeaders = { 'Content-Type': 'application/json', 'x-apg-token': token };
const isTxHash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);

try {
  server.listen(Number(process.env.PORT || 0), '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  console.log('Agent   :', agent.publicKey());
  console.log('Merchant:', merchant.publicKey());

  async function call(label, path, status, matches, payload = {}) {
    const options = payload === null ? undefined : {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify(payload),
    };
    const res = await fetch(base + path, options);
    console.log(`\n=== ${label} -> HTTP ${res.status} ===`);
    const body = await res.json();
    if (payload !== null || res.status !== status) console.log(JSON.stringify(body, null, 2));
    if (res.status !== status || !matches(body)) {
      throw new Error(`${label}: expected HTTP ${status} and the stated outcome, got HTTP ${res.status}`);
    }
    return body;
  }

  const buy = await call('1. Pay-per-call: 402 invoice -> pay 1.5 XLM -> data released',
    '/api/demo/buy-data', 200, (body) =>
      body?.invoice?.id && body.payment?.decision === 'APPROVED' &&
      isTxHash(body.payment.txHash) && body.merchant?.data);
  await call('2. Oversized 50 XLM (expect 403 BLOCKED)',
    '/api/demo/oversized', 403, (body) => body?.decision === 'BLOCKED');
  await call('3. Stranger wallet (expect 403 BLOCKED)',
    '/api/demo/stranger', 403, (body) => body?.decision === 'BLOCKED');
  const large = await call('4. Large 8 XLM (expect 202 NEEDS_APPROVAL)',
    '/api/demo/large', 202, (body) =>
      body?.decision === 'NEEDS_APPROVAL' && typeof body.pendingId === 'string' &&
      /^[\w-]+$/.test(body.pendingId));
  await call('5. Human approves the 8 XLM payment',
    `/api/approvals/${large.pendingId}/approve`, 200, (body) =>
      body?.decision === 'APPROVED' && isTxHash(body.txHash));
  await call('6. Replay same tx hash (expect 409 replay rejected)',
    '/api/merchant/redeem', 409, (body) =>
      typeof body?.error === 'string' && body.error.includes('(replay rejected)'),
    { invoiceId: buy.invoice.id, txHash: buy.payment.txHash });

  const state = await call('Final state', '/api/state', 200, (body) =>
    [body?.agent?.balanceXLM, body?.merchant?.balanceXLM, body?.spentTodayXLM].every(Number.isFinite), null);
  console.log('Agent balance   :', state.agent.balanceXLM, 'XLM');
  console.log('Merchant balance:', state.merchant.balanceXLM, 'XLM');
  console.log('Spent today     :', state.spentTodayXLM, 'XLM');
} finally {
  server.close();
}
