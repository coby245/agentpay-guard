// AgentPay Guard local server: dashboard + JSON API + pay-per-call merchant.
// One command: npm start  (creates/funds testnet wallets on first run)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as StellarSdk from '@stellar/stellar-sdk';
import { loadWallets, getBalanceXLM, ensureFunded, EXPLORER_TX } from './stellar.mjs';
import { store } from './store.mjs';
import { validatePolicy } from './policy.mjs';
import { attemptPayment, approvePending, buyData, currentPolicy } from './agent.mjs';
import { createInvoice, redeemInvoice, PRICE_XLM, RESOURCE } from './merchant.mjs';
import { loadDeployment, readContractState, contractSpend } from './contract.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INDEX = path.join(__dirname, '..', 'public', 'index.html');

function send(res, status, body, type = 'application/json') {
  const payload = type === 'application/json' ? JSON.stringify(body, null, 2) : body;
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(payload);
}
async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return {}; }
}

export async function createApp() {
  const { owner, agent, merchant, port } = await loadWallets();
  const deployment = loadDeployment();
  const contractId = process.env.CONTRACT_ID || deployment?.contractId || null;
  // Persist default policy (allowlist = demo merchant) on first run.
  if (!store.policy(null)) store.savePolicy(currentPolicy(merchant.publicKey()));

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (req.method === 'GET' && url.pathname === '/') {
        return send(res, 200, fs.readFileSync(INDEX, 'utf8'), 'text/html; charset=utf-8');
      }

      if (req.method === 'GET' && url.pathname === '/api/state') {
        const [agentBalance, merchantBalance] = await Promise.all([
          getBalanceXLM(agent.publicKey()),
          getBalanceXLM(merchant.publicKey()),
        ]);
        let contract = null;
        if (contractId) {
          try { contract = await readContractState(contractId, agent.publicKey()); }
          catch (e) { contract = { contractId, error: String(e?.message || e) }; }
        }
        return send(res, 200, {
          network: 'Stellar testnet',
          owner: { address: owner.publicKey() },
          contract,
          agent: { address: agent.publicKey(), balanceXLM: agentBalance },
          merchant: { address: merchant.publicKey(), balanceXLM: merchantBalance },
          policy: currentPolicy(merchant.publicKey()),
          spentTodayXLM: store.spentToday(),
          pending: store.pending(),
          audit: store.audit().slice(0, 30),
          explorerTxBase: EXPLORER_TX,
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/policy') {
        const body = await readBody(req);
        const policy = { ...currentPolicy(merchant.publicKey()), ...body };
        const errors = validatePolicy(policy);
        if (errors.length) return send(res, 400, { errors });
        store.savePolicy(policy);
        store.addAudit({ purpose: 'policy-update', destination: '-', amountXLM: 0, decision: 'POLICY_UPDATED', reasons: [JSON.stringify(policy)], txHash: null });
        return send(res, 200, { policy });
      }

      // Demo scenarios -----------------------------------------------------
      if (req.method === 'POST' && url.pathname === '/api/demo/buy-data') {
        const r = await buyData({ agent, merchant });
        return send(res, r.status, r.body);
      }
      if (req.method === 'POST' && url.pathname === '/api/demo/oversized') {
        const r = await attemptPayment({ agent, merchant, destination: merchant.publicKey(), amountXLM: 50, purpose: 'demo-oversized' });
        return send(res, r.status, r.body);
      }
      if (req.method === 'POST' && url.pathname === '/api/demo/stranger') {
        const stranger = StellarSdk.Keypair.random().publicKey();
        const r = await attemptPayment({ agent, merchant, destination: stranger, amountXLM: 1, purpose: 'demo-stranger' });
        return send(res, r.status, { ...r.body, stranger });
      }
      if (req.method === 'POST' && url.pathname === '/api/demo/large') {
        const r = await attemptPayment({ agent, merchant, destination: merchant.publicKey(), amountXLM: 8, memo: 'apg:large-order', purpose: 'demo-large' });
        return send(res, r.status, r.body);
      }
      const approveMatch = url.pathname.match(/^\/api\/approvals\/([\w-]+)\/approve$/);
      if (req.method === 'POST' && approveMatch) {
        const r = await approvePending({ agent, merchant, pendingId: approveMatch[1] });
        return send(res, r.status, r.body);
      }
      // Soroban allowance-guard demos --------------------------------------
      const contractDemo = async (res, destination, amountXLM, purpose) => {
        if (!contractId) return send(res, 503, { error: 'No contract deployed. Run: npm run deploy:contract' });
        const r = await contractSpend({ contractId, agentKeypair: agent, merchant: destination, amountXLM });
        store.addAudit({
          purpose, destination, amountXLM,
          decision: r.ok ? 'CONTRACT_SPEND' : 'CONTRACT_BLOCKED',
          reasons: [r.ok ? `Soroban spend() approved on-chain; remaining today ${r.remainingTodayXLM} XLM`
                         : `Soroban contract rejected spend(): ${r.error}`],
          txHash: r.txHash || null,
        });
        return send(res, r.ok ? 200 : 403, { contractId, destination, amountXLM, ...r });
      };
      if (req.method === 'GET' && url.pathname === '/api/contract/state') {
        if (!contractId) return send(res, 503, { error: 'No contract deployed. Run: npm run deploy:contract' });
        return send(res, 200, await readContractState(contractId, agent.publicKey()));
      }
      if (req.method === 'POST' && url.pathname === '/api/demo/contract-spend') {
        const body = await readBody(req);
        return contractDemo(res, merchant.publicKey(), Number(body.amountXLM || 2), 'demo-contract-spend');
      }
      if (req.method === 'POST' && url.pathname === '/api/demo/contract-oversized') {
        return contractDemo(res, merchant.publicKey(), 50, 'demo-contract-oversized');
      }
      if (req.method === 'POST' && url.pathname === '/api/demo/contract-stranger') {
        const stranger = StellarSdk.Keypair.random().publicKey();
        return contractDemo(res, stranger, 1, 'demo-contract-stranger');
      }
      if (req.method === 'POST' && url.pathname === '/api/fund') {
        await ensureFunded(agent.publicKey());
        // Friendbot only funds new accounts; report balance either way.
        return send(res, 200, { agentBalanceXLM: await getBalanceXLM(agent.publicKey()) });
      }

      // Merchant pay-per-call API ------------------------------------------
      if (req.method === 'GET' && url.pathname === '/api/merchant/data') {
        const invoice = createInvoice(merchant.publicKey());
        return send(res, 402, {
          error: 'Payment required',
          resource: RESOURCE,
          priceXLM: PRICE_XLM,
          invoice,
          howToPay: 'Pay priceXLM to invoice.destination with memo invoice.memo on Stellar testnet, then POST /api/merchant/redeem {invoiceId, txHash}.',
        });
      }
      if (req.method === 'POST' && url.pathname === '/api/merchant/redeem') {
        const body = await readBody(req);
        const r = await redeemInvoice(body.invoiceId, body.txHash, agent.publicKey());
        return send(res, r.status, r.body);
      }

      return send(res, 404, { error: 'not found' });
    } catch (err) {
      console.error(err);
      return send(res, 500, { error: String(err?.message || err) });
    }
  });

  return { server, owner, agent, merchant, port, contractId };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { server, owner, agent, merchant, port, contractId } = await createApp();
  server.listen(port, () => {
    console.log(`AgentPay Guard dashboard: http://localhost:${port}`);
    console.log(`Owner wallet (testnet):    ${owner.publicKey()}`);
    console.log(`Agent wallet (testnet):    ${agent.publicKey()}`);
    console.log(`Merchant wallet (testnet): ${merchant.publicKey()}`);
    console.log(`Allowance contract:        ${contractId || '(not deployed — npm run deploy:contract)'}`);
  });
}
