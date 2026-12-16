import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

const host = '127.0.0.1';
const index = ['index.html', 'text/html; charset=utf-8'];
const assets = new Map([
  ['/', index],
  ['/index.html', index],
  ['/compare.mjs', ['compare.mjs', 'text/javascript; charset=utf-8']],
  ['/stellar-sdk.min.js', ['stellar-sdk.min.js', 'text/javascript; charset=utf-8']],
  ['/stellar-sdk.min.js.LICENSE.txt', ['stellar-sdk.min.js.LICENSE.txt', 'text/plain; charset=utf-8']],
]);

export function serveLive(port = 4021) {
  return createServer(async (request, response) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }

    const asset = assets.get(request.url.split('?', 1)[0]);
    if (!asset) {
      response.writeHead(404).end();
      return;
    }

    const [filename, contentType] = asset;
    let body;
    try {
      body = await readFile(new URL(`../live/${filename}`, import.meta.url));
    } catch {
      console.error(`Could not read live/${filename}`);
      response.writeHead(500).end();
      return;
    }

    response.writeHead(200, { 'Content-Type': contentType, 'Content-Length': body.length });
    response.end(request.method === 'HEAD' ? undefined : body);
  }).listen(port, host);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = serveLive();
  server.once('listening', () => {
    console.log(`Live verifier at http://${host}:${server.address().port}/`);
  });
}
