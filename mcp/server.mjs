#!/usr/bin/env node
// AgentPay Guard MCP server (stdio, JSON-RPC 2.0, newline-delimited).
// No dependencies. Tools:
//   guarded_fetch  — fetch a URL under a declared budget + purpose +
//                    optional canonical purchase commitment. Free (200)
//                    returns data; 402 over budget is rejected before any
//                    payment; within budget it delegates payment to
//                    APG_PAY_WEBHOOK if configured (POST {url, amount,
//                    purpose, commitmentHash} -> {receipt, headers}),
//                    otherwise rejects honestly: no payment rail here.
//   mandate_status — read a buyer mandate from the Soroban vault
//                    (deployment.json by default; simulation only).
// The server holds no keys and moves no money itself.
import readline from 'node:readline';
import { guardedFetch } from '../sdk/guarded-fetch.mjs';
import { computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';
import { loadDeployment, readMandate, readContractState } from '../src/contract.mjs';

const TOOLS = [
  {
    name: 'guarded_fetch',
    description: 'Fetch a pay-per-call URL under a hard budget and buyer purpose. ' +
      'Rejects 402 quotes above maxAmount before paying. Optional commitment ' +
      'descriptor is hashed (canonical purchase commitment) and passed to the payment rail.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        maxAmount: { type: 'number', description: 'hard per-purchase budget in token units' },
        purpose: { type: 'string', description: 'buyer purpose label, e.g. premium-market-signal' },
        commitment: { type: 'object', description: 'canonical purchase commitment descriptor (see docs/purchase-commitment.md)' },
      },
      required: ['url', 'maxAmount', 'purpose'],
    },
  },
  {
    name: 'mandate_status',
    description: 'Read buyer mandate + vault state from Stellar testnet (simulation only, no signing).',
    inputSchema: {
      type: 'object',
      properties: {
        mandateId: { type: 'string', description: 'hex mandate id; defaults to deployment.json demoMandate' },
        contractId: { type: 'string', description: 'vault contract id; defaults to deployment.json' },
      },
    },
  },
];

async function callTool(name, args = {}) {
  if (name === 'guarded_fetch') {
    const commitmentHash = args.commitment ? computePurchaseCommitment(args.commitment) : null;
    const webhook = process.env.APG_PAY_WEBHOOK;
    const pay = async ({ url, amount, purpose, quote }) => {
      if (!webhook) {
        throw new Error('no payment rail configured (set APG_PAY_WEBHOOK); refusing to pay');
      }
      const res = await fetch(webhook, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url, amount, purpose, commitmentHash, quote }),
      });
      if (!res.ok) throw new Error(`payment webhook HTTP ${res.status}`);
      return res.json();
    };
    const r = await guardedFetch(args.url, {
      maxAmount: args.maxAmount, purpose: args.purpose, pay,
    });
    return { ...r, commitmentHash };
  }
  if (name === 'mandate_status') {
    const deployment = loadDeployment();
    const contractId = args.contractId || deployment?.contractId;
    const mandateId = args.mandateId || deployment?.demoMandate?.mandateId;
    if (!contractId || !mandateId) throw new Error('no contractId/mandateId (deployment.json missing?)');
    const source = deployment?.agent;
    if (!source) throw new Error('deployment.json has no agent address for simulation source');
    const [mandate, vault] = await Promise.all([
      readMandate(contractId, source, mandateId),
      readContractState(contractId, source),
    ]);
    return { contractId, mandate, vault };
  }
  throw new Error(`unknown tool: ${name}`);
}

const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0', id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'agentpay-guard', version: '5.0.0' },
        },
      });
    } else if (method === 'notifications/initialized' || method?.startsWith('notifications/')) {
      // no response
    } else if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    } else if (method === 'tools/call') {
      try {
        const result = await callTool(params?.name, params?.arguments || {});
        send({
          jsonrpc: '2.0', id,
          result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: false },
        });
      } catch (e) {
        send({
          jsonrpc: '2.0', id,
          result: { content: [{ type: 'text', text: String(e?.message || e) }], isError: true },
        });
      }
    } else if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
    } else if (id != null) {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
    }
  } catch (e) {
    if (id != null) send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(e?.message || e) } });
  }
});
