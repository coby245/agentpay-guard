import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';

const host = '127.0.0.1';
const maxBodyBytes = 16_384;
const cockpitUrl = new URL('../live/judge-cockpit.mjs', import.meta.url);
const judgeStatus = {
  ok: true,
  version: '6.6.0',
  mode: 'local-live-server',
  mcpTools: ['catalog_list', 'mandate_status', 'check_purchase', 'guarded_fetch', 'verify_receipt'],
  flagshipVault: 'CAFAXY4KCV6KXLEMDQ2B7AY62SY4ZGW7ANBHS3NA42HFDYUXL4RI5ZC4',
  usdcVault: 'CA7BE5CFSKLIS72TSY4QMGOZCU275Z64BQSERZGJVOY2WQDK722GKZJ5',
};
const orderFields = ['priceXLM', 'sku', 'query', 'asset', 'network', 'merchant'];
const scenarioIds = new Set(['happy-path', 'mpp-sponsored-charge', 'http-503-recovery', 'asset-bait-blocked']);
const usdcAsset = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const index = ['index.html', 'text/html; charset=utf-8'];
const assets = new Map([
  ['/', index],
  ['/index.html', index],
  ['/compare.mjs', ['compare.mjs', 'text/javascript; charset=utf-8']],
  ['/chaos.mjs', ['chaos.mjs', 'text/javascript; charset=utf-8']],
  ['/judge-cockpit.mjs', ['judge-cockpit.mjs', 'text/javascript; charset=utf-8']],
  ['/stellar-sdk.min.js', ['stellar-sdk.min.js', 'text/javascript; charset=utf-8']],
  ['/stellar-sdk.min.js.LICENSE.txt', ['stellar-sdk.min.js.LICENSE.txt', 'text/plain; charset=utf-8']],
]);

function sendJson(request, response, status, payload, headers = {}) {
  const body = Buffer.from(JSON.stringify(payload));
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  }).end(request.method === 'HEAD' ? undefined : body);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function readPreviewBody(request) {
  if (Number(request.headers['content-length']) > maxBodyBytes) return { status: 413 };

  const chunks = [];
  let bytes = 0;
  try {
    // Keep the socket open long enough to send a 413 if a streamed body exceeds the limit.
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      bytes += chunk.length;
      if (bytes > maxBodyBytes) return { status: 413 };
      chunks.push(chunk);
    }
    return { payload: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes))) };
  } catch {
    return { status: 400 };
  }
}

async function preview(request, response) {
  if (request.method !== 'POST') {
    return sendJson(request, response, 405, { ok: false, error: 'Method not allowed' }, { Allow: 'POST' });
  }

  const { status, payload } = await readPreviewBody(request);
  if (response.destroyed) return;
  if (status === 413) {
    return sendJson(request, response, 413, { ok: false, error: 'Request body exceeds 16384 bytes' },
      { Connection: 'close' });
  }
  if (status === 400 || !isObject(payload)) {
    return sendJson(request, response, 400, { ok: false, error: 'Expected a JSON object' });
  }

  const { action, order = {}, scenarioId = 'happy-path' } = payload;
  if (action === 'evaluate-order') {
    if (!isObject(order) || orderFields.some((field) => Object.hasOwn(order, field) &&
      typeof order[field] !== 'string' && !(field === 'priceXLM' && Number.isFinite(order[field])))) {
      return sendJson(request, response, 400, { ok: false, error: 'Invalid candidate order' });
    }
  } else if (action !== 'mcp-walkthrough' || !scenarioIds.has(scenarioId)) {
    return sendJson(request, response, 400, { ok: false, error: 'Invalid preview action or scenario' });
  }

  let cockpit;
  try {
    cockpit = await import(cockpitUrl.href);
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || error.url !== cockpitUrl.href) throw error;
    return sendJson(request, response, 503, { ok: false, error: 'Judge Cockpit module unavailable' });
  }

  const approved = cockpit.APPROVED_DESCRIPTOR;
  const approvedHash = computePurchaseCommitment(approved);
  if (approvedHash !== cockpit.APPROVED_COMMITMENT_HASH) {
    return sendJson(request, response, 500, { ok: false, error: 'Commitment hash verification failed' });
  }

  if (action === 'mcp-walkthrough') {
    const steps = cockpit.runMcpWalkthrough(scenarioId);
    const commitment = steps.find(({ tool }) => tool === 'check_purchase')
      ?.request?.params?.arguments?.commitment;
    const commitmentHash = computePurchaseCommitment(commitment);
    if (await cockpit.computeCanonicalCommitmentV2(commitment) !== commitmentHash) {
      return sendJson(request, response, 500, { ok: false, error: 'Commitment hash verification failed' });
    }
    return sendJson(request, response, 200, {
      ok: true, action, scenarioId, steps, commitmentHash, verifiedByNodeBackend: true,
    });
  }

  const candidate = Object.fromEntries(orderFields.filter((field) => Object.hasOwn(order, field))
    .map((field) => [field, order[field]]));
  const { asset, merchant, network, query, sku } = candidate;
  const assetAddress = asset === 'USDC' ? usdcAsset : asset;
  let nodeHash;
  try {
    nodeHash = computePurchaseCommitment({
      ...approved,
      asset: asset === 'XLM' ? approved.asset : assetAddress ?? approved.asset,
      merchant: merchant ?? approved.merchant,
      network: network ?? approved.network,
      query: query ?? approved.query,
      sku: sku ?? approved.sku,
    });
  } catch (error) {
    if (!(error instanceof TypeError || error instanceof RangeError || error instanceof URIError)) throw error;
    return sendJson(request, response, 400, { ok: false, error: 'Invalid candidate order' });
  }
  const result = await cockpit.evaluateCandidateOrder(candidate);
  if (result.hash !== nodeHash || result.matchesApprovedHash !== (nodeHash === approvedHash)) {
    return sendJson(request, response, 500, { ok: false, error: 'Commitment hash verification failed' });
  }
  return sendJson(request, response, 200, { ...result, ok: true, action, verifiedByNodeBackend: true });
}

export function serveLive(port = 4021) {
  return createServer(async (request, response) => {
    const path = request.url.split('?', 1)[0];
    if (path === '/api/judge/mcp-preview') {
      try {
        await preview(request, response);
      } catch {
        if (!response.destroyed && !response.headersSent) {
          sendJson(request, response, 500, { ok: false, error: 'Judge preview failed' });
        }
      }
      return;
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }

    if (path === '/api/judge/status') {
      return sendJson(request, response, 200, judgeStatus);
    }

    if (path === '/problems' || path === '/problems/') {
      try {
        const body = await readFile(new URL('../live/problems/index.html', import.meta.url));
        response.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': body.length,
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
        });
        return response.end(request.method === 'HEAD' ? undefined : body);
      } catch {
        response.writeHead(404).end();
        return;
      }
    }

    const problemMatch = /^\/problems\/([a-z0-9-]+)\/?$/.exec(path);
    if (problemMatch) {
      try {
        const body = await readFile(new URL(`../live/problems/${problemMatch[1]}/index.html`, import.meta.url));
        response.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': body.length,
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
        });
        return response.end(request.method === 'HEAD' ? undefined : body);
      } catch {
        response.writeHead(404).end();
        return;
      }
    }

    const asset = assets.get(path);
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

    response.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': body.length,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(request.method === 'HEAD' ? undefined : body);
  }).listen(port, host);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = serveLive();
  server.once('listening', () => {
    console.log(`Live verifier at http://${host}:${server.address().port}/`);
  });
}
