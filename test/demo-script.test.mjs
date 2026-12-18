import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const demo = fileURLToPath(new URL('../scripts/demo.mjs', import.meta.url));
const invoice = { id: 'invoice-for-test' };
const payment = { decision: 'APPROVED', txHash: 'a'.repeat(64) };
const steps = [
  { path: '/api/demo/buy-data', status: 200, body: { invoice, payment, merchant: { data: {} } } },
  { path: '/api/demo/oversized', status: 403, body: { decision: 'BLOCKED' } },
  { path: '/api/demo/stranger', status: 403, body: { decision: 'BLOCKED' } },
  { path: '/api/demo/large', status: 202, body: { decision: 'NEEDS_APPROVAL', pendingId: 'pending-for-test' } },
  { path: '/api/approvals/pending-for-test/approve', status: 200, body: { ...payment, txHash: 'b'.repeat(64) } },
  { path: '/api/merchant/redeem', status: 409, body: { error: 'invoice already redeemed (replay rejected)' },
    payload: { invoiceId: invoice.id, txHash: payment.txHash } },
  { path: '/api/state', status: 200, body: { agent: { balanceXLM: 1 }, merchant: { balanceXLM: 1 }, spentTodayXLM: 9.5 } },
];

function runDemo({ token, responses = steps } = {}) {
  const asModule = (source) => 'data:text/javascript,' + encodeURIComponent(source);
  const server = asModule(`
    import assert from 'node:assert/strict';
    import { EventEmitter } from 'node:events';

    // Read the token at import time, just like src/server.mjs.
    const token = process.env.APG_API_TOKEN;
    const provided = ${JSON.stringify(token ?? null)};
    if (provided === null) assert.match(token ?? '', /^[a-f0-9]{48}$/);
    else assert.ok(token === provided, 'the configured token must be preserved');

    const responses = ${JSON.stringify(responses)};
    let next = 0;
    globalThis.fetch = async (url, options) => {
      const step = responses[next++];
      assert.equal(url, 'http://127.0.0.1:4101' + step.path);
      if (step.path === '/api/state') {
        assert.equal(options, undefined);
      } else {
        assert.equal(options.method, 'POST');
        assert.equal(options.headers['Content-Type'], 'application/json');
        assert.ok(options.headers['x-apg-token'] === token, 'write request must carry the server token');
        assert.deepEqual(JSON.parse(options.body), step.payload ?? {});
      }
      return new Response(JSON.stringify(step.body), { status: step.status });
    };

    export async function createApp() {
      const server = Object.assign(new EventEmitter(), {
        listen(port, host) {
          assert.equal(port, 4101);
          assert.equal(host, '127.0.0.1');
          queueMicrotask(() => this.emit('listening'));
        },
        address: () => ({ port: 4101 }),
        close: () => assert.equal(next, responses.length),
      });
      return {
        server,
        agent: { publicKey: () => 'test-agent' },
        merchant: { publicKey: () => 'test-merchant' },
      };
    }
  `);
  const preload = asModule(`
    import { registerHooks } from 'node:module';
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === '../src/server.mjs') return { url: ${JSON.stringify(server)}, shortCircuit: true };
        return nextResolve(specifier, context);
      },
    });
  `);
  const env = { ...process.env, PORT: '4101' };
  delete env.APG_API_TOKEN;
  if (token !== undefined) env.APG_API_TOKEN = token;
  const result = spawnSync(process.execPath, ['--import', preload, demo], {
    env, encoding: 'utf8', timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

test('demo completes all six steps without fetching the dashboard', () => {
  const result = runDemo();
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /6\. Replay .* -> HTTP 409/);
  assert.match(result.stdout, /Spent today\s+: 9\.5 XLM/);
  assert.doesNotMatch(result.stdout + result.stderr, /\b[a-f0-9]{48}\b/i);
});

test('demo uses an existing API token without printing it', () => {
  const token = 'configured-token-for-offline-test';
  const result = runDemo({ token });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(!(result.stdout + result.stderr).includes(token), 'the configured token appeared in output');
});

for (const [index, step] of steps.entries()) {
  test(`demo exits nonzero for an unexpected result from ${step.path}`, () => {
    const responses = [...steps.slice(0, index), { ...step, body: {} }];
    const result = runDemo({ responses });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Error: .*expected HTTP \d+ and the stated outcome/);
    assert.equal([...result.stdout.matchAll(/ -> HTTP /g)].length, index + 1);
  });
}

test('demo exits nonzero for an unexpected HTTP status even with the correct body', () => {
  const result = runDemo({ responses: [{ ...steps[0], status: 500 }] });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /expected HTTP 200 .* got HTTP 500/);
});
