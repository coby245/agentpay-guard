#!/usr/bin/env node
// AgentPay Guard MCP server (stdio, JSON-RPC 2.0, newline-delimited).
// No dependencies. Tools:
//   guarded_fetch  — fetch a URL under a declared budget + purpose, bound
//                    to an on-chain buyer mandate. `mandateId` and the
//                    canonical purchase `commitment` descriptor are
//                    REQUIRED: before any fetch or payment the server
//                    reads the mandate from the Soroban vault
//                    (simulation only), recomputes the commitment and
//                    rejects — without calling the payment webhook —
//                    unless purpose_hash, merchant and expiry match the
//                    mandate and the URL matches the committed
//                    origin/path/query. Free (200) returns data; 402
//                    over budget is rejected before any payment; within
//                    budget it delegates payment to APG_PAY_WEBHOOK
//                    (POST {url, amount, purpose, mandateId,
//                    commitmentHash} -> {receipt, headers}), otherwise
//                    rejects honestly: no payment rail here.
//   mandate_status — read a buyer mandate from the Soroban vault
//                    (deployment.json by default; simulation only).
// The server holds no keys and moves no money itself.
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { guardedFetch } from '../sdk/guarded-fetch.mjs';
import {
  computePurchaseCommitment, normalizePurchaseDescriptor, canonicalizeQuery,
} from '../sdk/purchase-commitment.mjs';
import { loadDeployment, readMandate, readContractState } from '../src/contract.mjs';

export const TOOLS = [
  {
    name: 'guarded_fetch',
    description: 'Fetch a pay-per-call URL under a hard budget, bound to an on-chain ' +
      'buyer mandate. mandateId + commitment are required and verified against the ' +
      'vault mandate (purpose_hash, merchant, expiry) before any payment; mismatch ' +
      'is rejected without calling the payment webhook. Rejects 402 quotes above ' +
      'maxAmount before paying.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        maxAmount: { type: 'number', description: 'hard per-purchase budget in token units' },
        purpose: { type: 'string', description: 'buyer purpose label, e.g. premium-market-signal' },
        mandateId: { type: 'string', description: 'hex buyer-mandate id registered on the vault (required)' },
        commitment: { type: 'object', description: 'canonical purchase commitment descriptor (see docs/purchase-commitment.md); its hash must equal the mandate purpose_hash' },
        contractId: { type: 'string', description: 'vault contract id; defaults to deployment.json' },
      },
      required: ['url', 'maxAmount', 'purpose', 'mandateId', 'commitment'],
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

/**
 * Verify a guarded_fetch request against the on-chain buyer mandate.
 * Pure given the mandate record: returns { ok, commitmentHash, reasons[] }.
 * Checks: commitment hash == mandate purpose_hash, commitment merchant ==
 * mandate merchant, commitment expiry == mandate expiry, mandate not
 * revoked/expired, and the URL is exactly the committed
 * origin + path + canonical query (v1 commitments bind no query, so a
 * v1-mandated fetch must carry no query string at all).
 */
export function verifyMandateBinding({ url, commitment, mandate }) {
  const reasons = [];
  let commitmentHash = null;
  let normalized = null;
  try {
    normalized = normalizePurchaseDescriptor(commitment);
    commitmentHash = computePurchaseCommitment(commitment);
  } catch (e) {
    return { ok: false, commitmentHash: null, reasons: [`invalid commitment: ${e?.message || e}`] };
  }
  if (!mandate) {
    return { ok: false, commitmentHash, reasons: ['mandate not found on-chain'] };
  }
  if (commitmentHash !== String(mandate.purposeHashHex).toLowerCase()) {
    reasons.push('commitment hash does not match mandate purpose_hash');
  }
  if (normalized.merchant !== mandate.merchant) {
    reasons.push(`commitment merchant ${normalized.merchant} != mandate merchant ${mandate.merchant}`);
  }
  if (Number(normalized.expiryLedger) !== Number(mandate.expiryLedger)) {
    reasons.push(`commitment expiryLedger ${normalized.expiryLedger} != mandate expiry ${mandate.expiryLedger}`);
  }
  if (mandate.revoked) reasons.push('mandate is revoked');
  if (mandate.latestLedger != null && mandate.latestLedger >= mandate.expiryLedger) {
    reasons.push(`mandate expired at ledger ${mandate.expiryLedger} (now ${mandate.latestLedger})`);
  }
  let u = null;
  try { u = new URL(url); } catch { reasons.push(`invalid url: ${url}`); }
  if (u) {
    const origin = `${u.protocol}//${u.host}`.toLowerCase();
    if (origin !== normalized.origin) {
      reasons.push(`url origin ${origin} != committed origin ${normalized.origin}`);
    }
    if (u.pathname !== normalized.path) {
      reasons.push(`url path ${u.pathname} != committed path ${normalized.path}`);
    }
    const urlQuery = canonicalizeQuery(u.search);
    if (normalized.version >= 2) {
      if (urlQuery !== normalized.query) {
        reasons.push(`url query "${urlQuery}" != committed query "${normalized.query}"`);
      }
    } else if (urlQuery !== '') {
      reasons.push('v1 commitment binds no query; url query string is not mandated');
    }
  }
  return { ok: reasons.length === 0, commitmentHash, reasons };
}

export function createCallTool({
  readMandateImpl = readMandate,
  readContractStateImpl = readContractState,
  loadDeploymentImpl = loadDeployment,
  webhook = process.env.APG_PAY_WEBHOOK,
  fetchImpl = globalThis.fetch,
} = {}) {
  return async function callTool(name, args = {}) {
    if (name === 'guarded_fetch') {
      // Mandate binding is mandatory and checked before any fetch or
      // webhook call: an unbound purchase is rejected outright.
      if (!args.mandateId || !/^[0-9a-fA-F]{64}$/.test(String(args.mandateId))) {
        return {
          decision: 'reject', amount: null, purpose: args.purpose ?? null,
          commitmentHash: null, mandateId: args.mandateId ?? null,
          reason: 'mandateId (64-hex buyer mandate id) is required; refusing unbound purchase',
        };
      }
      if (!args.commitment || typeof args.commitment !== 'object') {
        return {
          decision: 'reject', amount: null, purpose: args.purpose ?? null,
          commitmentHash: null, mandateId: args.mandateId,
          reason: 'commitment descriptor is required; refusing unbound purchase',
        };
      }
      const deployment = loadDeploymentImpl();
      const contractId = args.contractId || deployment?.contractId;
      const source = deployment?.agent;
      if (!contractId || !source) {
        throw new Error('no contractId/agent simulation source (deployment.json missing?)');
      }
      const mandate = await readMandateImpl(contractId, source, String(args.mandateId).toLowerCase());
      const binding = verifyMandateBinding({ url: args.url, commitment: args.commitment, mandate });
      if (!binding.ok) {
        return {
          decision: 'reject', amount: null, purpose: args.purpose ?? null,
          commitmentHash: binding.commitmentHash, mandateId: args.mandateId,
          reason: `mandate binding failed: ${binding.reasons.join('; ')}`,
        };
      }
      const { commitmentHash } = binding;
      const pay = async ({ url, amount, purpose, quote }) => {
        if (!webhook) {
          throw new Error('no payment rail configured (set APG_PAY_WEBHOOK); refusing to pay');
        }
        const res = await fetchImpl(webhook, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ url, amount, purpose, mandateId: args.mandateId, commitmentHash, quote }),
        });
        if (!res.ok) throw new Error(`payment webhook HTTP ${res.status}`);
        return res.json();
      };
      const r = await guardedFetch(args.url, {
        maxAmount: args.maxAmount, purpose: args.purpose,
        commitment: args.commitment, pay, fetchImpl,
      });
      return { ...r, commitmentHash, mandateId: args.mandateId };
    }
    if (name === 'mandate_status') {
      const deployment = loadDeploymentImpl();
      const contractId = args.contractId || deployment?.contractId;
      const mandateId = args.mandateId || deployment?.demoMandate?.mandateId;
      if (!contractId || !mandateId) throw new Error('no contractId/mandateId (deployment.json missing?)');
      const source = deployment?.agent;
      if (!source) throw new Error('deployment.json has no agent address for simulation source');
      const [mandate, vault] = await Promise.all([
        readMandateImpl(contractId, source, mandateId),
        readContractStateImpl(contractId, source),
      ]);
      return { contractId, mandate, vault };
    }
    throw new Error(`unknown tool: ${name}`);
  };
}

const callTool = createCallTool();

function main() {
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
            serverInfo: { name: 'agentpay-guard', version: '6.0.0' },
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
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
