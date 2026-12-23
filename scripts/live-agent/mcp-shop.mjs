#!/usr/bin/env node
// Stdio MCP server for one live-agent run. It holds no keys. It forwards tool
// calls to the runner on 127.0.0.1, which talks to the shop and the vaults.
import readline from 'node:readline';
import { TOOLS } from './scenarios.mjs';

const { LIVE_AGENT_URL, LIVE_AGENT_TOKEN } = process.env;
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');

for await (const line of readline.createInterface({ input: process.stdin })) {
  let msg;
  try { msg = JSON.parse(line); } catch { continue; }
  const { id, method, params } = msg;
  if (id === undefined) continue;
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'shop', version: '1.0.0' } } });
  } else if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
  } else if (method === 'tools/call') {
    let text; let isError = false;
    try {
      const res = await fetch(LIVE_AGENT_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${LIVE_AGENT_TOKEN}` },
        body: JSON.stringify({ name: params?.name, arguments: params?.arguments ?? {} }),
      });
      text = await res.text();
      isError = !res.ok;
    } catch (e) { text = String(e?.message || e); isError = true; }
    send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError } });
  } else if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
  } else {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
  }
}
