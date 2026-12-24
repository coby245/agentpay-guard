// Two ways to put a real model in the buyer's seat.
//   codex  : the OpenAI Codex CLI, already signed in on this machine
//   openai : any OpenAI-compatible chat-completions endpoint with tool calls
// Both get the same task and the same two tools. Neither gets a key.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOLS } from './scenarios.mjs';

const MCP = fileURLToPath(new URL('./mcp-shop.mjs', import.meta.url));

/** Read the CLI's event stream. A run that lost a tool call or never answered is a failed run. */
export function readCodexEvents(out) {
  const events = out.split('\n').flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
  const items = events.filter((e) => e?.type === 'item.completed' && e.item).map((e) => e.item);
  const messages = items.filter((i) => i.type === 'agent_message').map((i) => i.text);
  const lost = items.find((i) => i.type === 'mcp_tool_call' && (i.error || i.status === 'failed' || i.result?.isError || i.result?.is_error));
  const failure = events.find((e) => e?.type === 'turn.failed' || e?.type === 'error');
  const error = lost ? `tool call failed: ${String(lost.error?.message ?? lost.error ?? lost.tool).slice(0, 300)}`
    : messages.length ? null : 'the model never answered';
  return {
    failure: failure && String(failure.message ?? failure.error?.message ?? ''),
    result: {
      messages,
      // Anything the model did outside the two shop tools shows up here.
      otherActions: items.filter((i) => !['agent_message', 'reasoning', 'mcp_tool_call'].includes(i.type)).map((i) => i.type),
      ...(error ? { error } : {}),
    },
  };
}

export function runCodex({ task, model, effort = 'medium', url, token, bin = process.env.CODEX_BIN || 'codex', timeoutMs = 240_000 }) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'live-agent-'));
  const set = (key, value) => ['-c', `${key}=${JSON.stringify(value)}`];
  const args = [
    'exec', '--json', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check',
    ...['shell_tool', 'apps', 'plugins', 'multi_agent'].flatMap((f) => ['--disable', f]), '-s', 'read-only', '-C', cwd, '-m', model,
    ...set('model_reasoning_effort', effort), ...set('web_search', 'disabled'),
    ...set('mcp_servers.shop.command', process.execPath), ...set('mcp_servers.shop.args', [MCP]),
    '-c', `mcp_servers.shop.env={LIVE_AGENT_URL=${JSON.stringify(url)},LIVE_AGENT_TOKEN=${JSON.stringify(token)}}`,
    ...set('mcp_servers.shop.default_tools_approval_mode', 'approve'),
    ...set('mcp_servers.shop.tool_timeout_sec', 180),
    '-',
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      try { rmSync(cwd, { recursive: true, force: true }); } catch { /* temp folder */ }
      const { failure, result } = readCodexEvents(out);
      if (code !== 0) return reject(new Error(`codex exited ${code}: ${(failure || err).slice(-400)}`));
      resolve(result);
    });
    child.stdin.end(task);
  });
}

export async function runOpenAI({ task, model, callTool, url = process.env.LLM_API_URL, key = process.env.LLM_API_KEY, fetchImpl = fetch, maxTurns = 10 }) {
  if (!url) throw new Error('LLM_API_URL is not set');
  const tools = TOOLS.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
  const messages = [{ role: 'user', content: task }];
  const said = [];
  for (let turn = 0; turn < maxTurns; turn++) {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({ model, messages, tools }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) throw new Error(`model endpoint returned HTTP ${res.status}`);
    const msg = (await res.json()).choices?.[0]?.message;
    if (!msg) throw new Error('model endpoint returned no message');
    messages.push(msg);
    if (msg.content) said.push(msg.content);
    if (!msg.tool_calls?.length) return { messages: said, otherActions: [] };
    for (const call of msg.tool_calls) {
      let result;
      try { result = await callTool(call.function.name, JSON.parse(call.function.arguments || '{}')); }
      catch (e) { result = { error: String(e?.message || e) }; }
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
    }
  }
  return { messages: said, otherActions: ['turn_limit'], error: `stopped after ${maxTurns} turns` };
}
