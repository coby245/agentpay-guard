import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { serveLive } from '../scripts/serve-live.mjs';

test('live verifier serves only its static assets on loopback', { timeout: 10_000 }, async (t) => {
  const server = serveLive(0);
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  await once(server, 'listening');

  const { address, port } = server.address();
  assert.equal(address, '127.0.0.1');
  const base = `http://${address}:${port}`;

  for (const [path, filename, contentType] of [
    ['/', 'index.html', 'text/html; charset=utf-8'],
    ['/index.html', 'index.html', 'text/html; charset=utf-8'],
    ['/compare.mjs', 'compare.mjs', 'text/javascript; charset=utf-8'],
    ['/stellar-sdk.min.js?v=1', 'stellar-sdk.min.js', 'text/javascript; charset=utf-8'],
    ['/stellar-sdk.min.js.LICENSE.txt', 'stellar-sdk.min.js.LICENSE.txt', 'text/plain; charset=utf-8'],
  ]) {
    const expected = await readFile(new URL(`../live/${filename}`, import.meta.url));
    const response = await fetch(`${base}${path}`);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('content-type'), contentType, path);
    assert.ok(Buffer.from(await response.arrayBuffer()).equals(expected), `${path} serves ${filename}`);
  }

  const head = await fetch(`${base}/`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(Number(head.headers.get('content-length')),
    (await readFile(new URL('../live/index.html', import.meta.url))).length);
  assert.equal(await head.text(), '');

  assert.equal((await fetch(`${base}/README.md`)).status, 404);
  assert.equal((await fetch(`${base}/scripts/`)).status, 404);

  const post = await fetch(`${base}/`, { method: 'POST' });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('allow'), 'GET, HEAD');
});
