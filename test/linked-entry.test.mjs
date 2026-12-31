import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { symlinkSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';

function run(...args) {
  const result = spawnSync(process.execPath, args, {
    cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 15_000, windowsHide: true,
    input: '{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n',
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

for (const [dir, file, ...args] of [['bin', 'agentpay-guard.mjs', 'mcp'], ['mcp', 'server.mjs']]) {
  test(`linked ${file} serves the MCP tool list`, t => {
    const link = join(import.meta.dirname, 'linked-' + randomUUID());
    symlinkSync(join(import.meta.dirname, '..', dir), link, 'junction');
    t.after(() => unlinkSync(link));
    const entry = join(link, file);
    if (dir === 'bin') assert.match(run(entry, '--version'), /^\d+\.\d+\.\d+$/);
    const reply = JSON.parse(run(entry, ...args));
    assert.equal(reply.id, 2);
    assert.equal(reply.result.tools.length, 5);
  });
}

test('importing the CLI and MCP server does not run either entry point', () => {
  assert.equal(run('--input-type=module', '-e', "import './bin/agentpay-guard.mjs'; import './mcp/server.mjs'"), '');
});
