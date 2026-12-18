#!/usr/bin/env node
// `node ./bin/agentpay-guard.mjs` — Unified CLI entrypoint for AI agents, MCP hosts, and Stellar developers.
//
// Subcommands:
//   agentpay-guard mcp                     Start the 5-tool stdio JSON-RPC 2.0 MCP server
//   agentpay-guard judge [--json|--offline] Run the 31-check live Soroban Testnet & Chaos audit
//   agentpay-guard check [query] [sku]     Verify a candidate HTTP 402 request against v2 commitment
//   agentpay-guard problem [preset-id]     Emit RFC 9457 application/problem+json for an attack vector
//   agentpay-guard live                    Launch the local Smart-Account Vault Web Terminal
//   agentpay-guard pilot [flags]           Run the consent-gated developer pilot trial
//   agentpay-guard pilot:verify <dir|file> Validate collected pilot-session@1 JSON reports
//   agentpay-guard mainnet:check [--offline] Probe live Stellar Mainnet Protocol 30 & SAC footprints
//   agentpay-guard mainnet:init            Generate disposable .env.mainnet (mode 0600) in current directory

import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ATTACK_PRESETS,
  COCKPIT_VERSION,
  evaluateCandidateOrder,
  formatOrderProblemDetails,
} from '../live/judge-cockpit.mjs';

const SCRIPT_MAP = Object.freeze({
  mcp: '../mcp/server.mjs',
  judge: '../scripts/judge.mjs',
  check: '../scripts/check-request.mjs',
  live: '../scripts/serve-live.mjs',
  pilot: '../scripts/pilot-session.mjs',
  'pilot:verify': '../scripts/verify-pilot-reports.mjs',
  'pq:verify': '../scripts/verify-pq-owner-testnet.mjs',
  'mainnet:check': '../scripts/verify-mainnet-readiness.mjs',
  'mainnet:init': '../scripts/mainnet-micro-proof.mjs',
});

function printHelp() {
  console.log([
    `AgentPay Guard v${COCKPIT_VERSION} · Soroban Protocol 30 Smart-Account Mandate Firewall (x402 v2 + MPP)`,
    '',
    'Usage: agentpay-guard <command> [options]',
    '',
    'Commands:',
    '  mcp                       Start 5-tool stdio MCP server for Claude / Cursor / Codex / Stellar Skills',
    '  judge [--json] [--offline] Run 31-check Cockpit + 17 v6.4 + CAP-0087 PQ + 18-check Public Mainnet audit',
    '  check [query] [sku]       Check a candidate request against the canonical v2 buyer commitment',
    '  problem [preset-id]       Print RFC 9457 application/problem+json for a blocked quote preset',
    '  live                      Start local Smart-Account Vault Terminal on http://127.0.0.1:4021',
    '  pilot [--self-test]       Run interactive or self-test developer pilot session',
    '  pilot:verify <dir|file>   Validate collected pilot-session@1 JSON reports (defaults to docs/pilot-results)',
    '  pq:verify                 Verify Protocol 30 CAP-0087 ML-DSA-65 Post-Quantum Owner offline & live on Testnet',
    '  mainnet:check [--offline] Verify 18-check Stellar Public Mainnet Vault (CC3PEUCL…EBD2) & SAC footprints',
    '  mainnet:init              Create/inspect disposable .env.mainnet burner keys in current directory',
    '',
    `Attack presets for 'problem': ${ATTACK_PRESETS.filter((p) => p.id !== 'approved-signal').map((p) => p.id).join(', ')}`,
  ].join('\n'));
}

async function runCli(argv = process.argv.slice(2)) {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    printHelp();
    return 0;
  }
  if (sub === '--version' || sub === '-v' || sub === 'version') {
    console.log(COCKPIT_VERSION);
    return 0;
  }
  if (sub === 'problem') {
    const presetId = rest[0] || 'prompt-injected-query';
    const preset = ATTACK_PRESETS.find((p) => p.id === presetId);
    if (!preset) {
      console.error(`Unknown preset "${presetId}". Available: ${ATTACK_PRESETS.map((p) => p.id).join(', ')}`);
      return 1;
    }
    const evaluation = await evaluateCandidateOrder(preset.order);
    const problem = formatOrderProblemDetails(evaluation);
    console.log(JSON.stringify(problem ?? { ok: true, status: 200, preset: presetId }, null, 2));
    return 0;
  }

  const relTarget = SCRIPT_MAP[sub];
  if (!relTarget) {
    console.error(`Unknown subcommand "${sub}". Run 'agentpay-guard --help' for available commands.`);
    return 1;
  }
  const scriptPath = fileURLToPath(new URL(relTarget, import.meta.url));
  const childArgs = sub === 'mainnet:init'
    ? ['--init', ...rest]
    : sub === 'pq:verify'
      ? ['--verify', ...rest]
      : rest;

  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...childArgs], { stdio: 'inherit' });
    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? 1));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    console.error(err.message || String(err));
    process.exitCode = 1;
  });
}

export { runCli };
