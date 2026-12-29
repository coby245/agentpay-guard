import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { serveLive } from './serve-live.mjs';
import { writeStandalone } from './standalone.mjs';
import { createApp } from '../src/server.mjs';
import * as StellarSdk from '@stellar/stellar-sdk';

const require = createRequire(import.meta.url);
const rpcOrigin = 'https://soroban-testnet.stellar.org/';
const rpcHeaders = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': '*',
  'content-type': 'application/json',
};
const timeout = 10_000;
const viewports = [
  { width: 320, height: 700 },
  { width: 768, height: 900 },
  { width: 1440, height: 900 },
];
const coreIds = [
  'themeToggle', 'run', 'quote', 'priceResult', 'runDrills', 'walletFundBtn', 'walletDeployBtn',
  'walletPayBtn', 'walletRefundBtn', 'payments', 'verifyCapabilities', 'refundCase', 'legacy',
  'offline', 'refreshVault',
];
const panels = ['comparison', 'safetyDrills', 'browserWallet', 'payments'];
const routes = [
  ['/', 'text/html'],
  ['/index.html', 'text/html'],
  ['/compare.mjs', 'text/javascript'],
  ['/stellar-sdk.min.js', 'text/javascript'],
  ['/stellar-sdk.min.js.LICENSE.txt', 'text/plain'],
];

// Legacy authorization entry supported by the bundled browser SDK. The digest
// and signature were computed independently with Node's native SHA-256 and Ed25519.
const signingVector = {
  entryXdr: 'AAAAAQAAAAEKC+OKFXyrrIwcNB+DHtSxzJrfA0J5baDmjlHil18ijgAAAAAAAAAqAAAAAAAAAAEAAAAAAAAAAdeSi3LCcDzP6vfrn/TvTVBKVai5efybRQ6iyEK00c5hAAAACHRyYW5zZmVyAAAAAwAAABIAAAABCgvjihV8q6yMHDQfgx7Uscya3wNCeW2g5o5R4pdfIo4AAAASAAAAAAAAAADNF4uHrVk9NOCUHgULz1/5Ai41a9p3lo82Wa8mXJNYVwAAAAoAAAAAAAAAAAAAAAAA5OHAAAAAAA==',
  vaultContractId: 'CAFAXY4KCV6KXLEMDQ2B7AY62SY4ZGW7ANBHS3NA42HFDYUXL4RI5ZC4',
  validUntilLedgerSeq: 6276188,
  invoiceIdHex: 'ab'.repeat(32),
  digestHex: 'b851b60efe6f80f2fa839c440ad767a94af27d107e664dc2795dd0c6a6973d22',
  publicKeyHex: 'ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c',
  signatureHex: '4dc58d1a6194d4fef85b6c29c0ee5c05a9d8144cceb41255cc559245e6b159f67e2a29176b06124a3c8d30817a268cf7e0416d0d1f89f59aa6ad62b57714700c',
};

async function checkAsset(url, route, type, allowMissing = false) {
  const response = await fetch(new URL(route, url), { signal: AbortSignal.timeout(10_000) });
  if (allowMissing && response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  assert.equal(response.status, 200, route);
  assert.ok(response.headers.get('content-type')?.startsWith(type), `Unexpected content type for ${route}`);
  const body = await response.text();
  assert.ok(body.trim(), `Empty response for ${route}`);
  return body;
}

async function checkStatic(url) {
  const [html] = await Promise.all(routes.map(([route, type]) => checkAsset(url, route, type)));
  assert.ok(html.includes('<script src="stellar-sdk.min.js"></script>'), 'Missing SDK script');
  assert.ok(html.includes("import('./compare.mjs')"), 'Missing relative comparison module import');
  const expectsChaos = /\bid=["']runChaos["']|\bimport\s*\(\s*['"]\.\/chaos\.mjs['"]/.test(html);
  const expectsCockpit = /\bimport\s*\(\s*['"]\.\/judge-cockpit\.mjs['"]/.test(html);
  assert.ok(expectsChaos && expectsCockpit, 'Missing v6.6 Judge Cockpit or Chaos Simulator hooks in HTML');
  const http = routes.map(([route]) => route);
  if (await checkAsset(url, '/chaos.mjs', 'text/javascript', !expectsChaos) !== null) http.push('/chaos.mjs');
  if (expectsCockpit) {
    await checkAsset(url, '/judge-cockpit.mjs', 'text/javascript');
    http.push('/judge-cockpit.mjs');
  }
  return { http, html, expectsChaos, expectsCockpit };
}

function rpcBody(postData) {
  let id = null;
  if (postData) {
    try { id = JSON.parse(postData)?.id ?? null; } catch { /* invalid or non-JSON RPC body */ }
  }
  return JSON.stringify({
    jsonrpc: '2.0', id,
    error: { code: -32000, message: 'Live RPC is exercised by the separate Testnet proof.' },
  });
}

async function tryPlaywright() {
  const configured = process.env.APG_PLAYWRIGHT_MODULE;
  let resolved;
  try {
    resolved = require.resolve(configured || 'playwright');
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return { reason: configured ? 'Cannot resolve APG_PLAYWRIGHT_MODULE.' : 'Playwright is unavailable.' };
  }
  const failures = [];
  try {
    const { chromium } = require(resolved);
    for (const channel of ['chrome', 'msedge', undefined]) {
      try {
        const browser = await chromium.launch({ channel, headless: true, timeout });
        return {
          driver: 'playwright', engine: channel ?? 'chromium', version: browser.version(),
          close: () => browser.close(),
          async newPage(viewport, observe, reply) {
            const page = await browser.newPage({ viewport, colorScheme: 'light', reducedMotion: 'reduce' });
            page.on('console', (message) => {
              if (message.type() === 'error') observe.consoleErrors.push(message.text());
            });
            page.on('pageerror', (error) => observe.pageErrors.push(error.message));
            page.on('response', (response) => {
              if (response.status() === 404) observe.notFound.push(response.url());
            });
            await page.route(rpcOrigin + '**', async (route) => {
              const request = route.request();
              const preflight = request.method() === 'OPTIONS';
              return route.fulfill({
                headers: rpcHeaders,
                status: preflight ? 204 : 200,
                body: preflight ? '' : await reply(request.postData()),
              });
            });
            return {
              evaluate: (fn, arg) => page.evaluate(fn, arg),
              click: (selector) => page.locator(selector).click({ timeout }),
              async navigate(url) {
                const response = await page.goto(url, { waitUntil: 'load', timeout });
                if (url.startsWith('http:')) assert.equal(response?.status(), 200);
              },
              reload: () => page.reload({ waitUntil: 'load', timeout }),
              setOffline: (offline) => page.context().setOffline(offline),
              close: () => page.close(),
            };
          },
        };
      } catch (error) {
        failures.push((channel ?? 'chromium') + ': ' + error.message.split('\n')[0]);
      }
    }
  } catch (error) {
    failures.push(error.message);
  }
  return { reason: failures.join('; ') };
}

async function poll(read, description) {
  const deadline = Date.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await delay(50);
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for ' + description);
}

function browserExecutables() {
  const commands = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser',
    'microsoft-edge', 'microsoft-edge-stable'];
  if (process.platform === 'win32') {
    return [
      ...[process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]
        .filter(Boolean)
        .flatMap((directory) => [
          join(directory, 'Google/Chrome/Application/chrome.exe'),
          join(directory, 'Microsoft/Edge/Application/msedge.exe'),
          join(directory, 'Chromium/Application/chrome.exe'),
        ]),
      'chrome.exe', 'msedge.exe', 'chromium.exe',
    ];
  }
  if (process.platform === 'darwin') {
    return [
      ...['/Applications', process.env.HOME && join(process.env.HOME, 'Applications')].filter(Boolean)
        .flatMap((directory) => ['Google Chrome', 'Microsoft Edge', 'Chromium']
          .map((name) => join(directory, name + '.app/Contents/MacOS', name))),
      ...commands,
    ];
  }
  return commands;
}

async function connectCdp(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error('Timed out opening Chrome DevTools WebSocket'));
    }, timeout);
    socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    socket.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('Chrome DevTools WebSocket failed to open'));
    }, { once: true });
  });
  const pending = new Map();
  const sessions = new Map();
  let sequence = 0;
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    const command = pending.get(message.id);
    if (command) {
      pending.delete(message.id);
      clearTimeout(command.timer);
      if (message.error) command.reject(new Error(command.method + ': ' + message.error.message));
      else command.resolve(message.result);
    } else {
      sessions.get(message.sessionId)?.(message.method, message.params);
    }
  });
  socket.addEventListener('close', () => {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(new Error('Chrome DevTools WebSocket closed'));
    }
    pending.clear();
  });
  return {
    sessions,
    close: () => socket.close(),
    send(method, params = {}, sessionId) {
      return new Promise((resolve, reject) => {
        if (socket.readyState !== WebSocket.OPEN) {
          reject(new Error('Chrome DevTools WebSocket is unavailable'));
          return;
        }
        const id = ++sequence;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error('Chrome DevTools timed out: ' + method));
        }, timeout);
        pending.set(id, { method, resolve, reject, timer });
        socket.send(JSON.stringify({ id, method, params, sessionId }));
      });
    },
  };
}

async function newCdpPage(cdp, viewport, observe, reply) {
  const { browserContextId } = await cdp.send('Target.createBrowserContext');
  let sessionId;
  const close = async () => {
    cdp.sessions.delete(sessionId);
    await cdp.send('Target.disposeBrowserContext', { browserContextId });
  };
  try {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId });
    ({ sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true }));
    const send = (method, params) => cdp.send(method, params, sessionId);
    let loads = 0;
    const documentStatuses = new Map();
    cdp.sessions.set(sessionId, async (method, params) => {
      if (method === 'Page.loadEventFired') loads++;
      if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {
        observe.consoleErrors.push(params.args.map((arg) => arg.value ?? arg.description).join(' '));
      }
      if (method === 'Runtime.exceptionThrown') {
        const { exception, text } = params.exceptionDetails;
        observe.pageErrors.push(exception?.description ?? text);
      }
      if (method === 'Network.responseReceived') {
        const { response, type, loaderId } = params;
        if (type === 'Document') documentStatuses.set(loaderId, response.status);
        if (response.status === 404) observe.notFound.push(response.url);
      }
      if (method === 'Log.entryAdded' && params.entry.level === 'error') {
        observe.consoleErrors.push(params.entry.text);
      }
      if (method === 'Fetch.requestPaused') {
        const preflight = params.request.method === 'OPTIONS';
        send('Fetch.fulfillRequest', {
          requestId: params.requestId,
          responseCode: preflight ? 204 : 200,
          responseHeaders: Object.entries(rpcHeaders).map(([name, value]) => ({ name, value })),
          body: preflight ? '' : Buffer.from(await reply(params.request.postData)).toString('base64'),
        }).catch((error) => observe.pageErrors.push(error.message));
      }
    });
    await Promise.all([
      send('Page.enable'), send('Runtime.enable'), send('Network.enable'), send('Log.enable'),
      send('Fetch.enable', { patterns: [{ urlPattern: rpcOrigin + '*' }] }),
      send('Emulation.setDeviceMetricsOverride', { ...viewport, deviceScaleFactor: 1, mobile: false }),
      send('Emulation.setEmulatedMedia', { features: [
        { name: 'prefers-color-scheme', value: 'light' },
        { name: 'prefers-reduced-motion', value: 'reduce' },
      ] }),
    ]);
    const evaluate = async (fn, arg) => {
      const { result, exceptionDetails } = await send('Runtime.evaluate', {
        expression: '(' + fn.toString() + ')(' + JSON.stringify(arg) + ')',
        awaitPromise: true, returnByValue: true,
      });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    };
    const load = async (method, params) => {
      const before = loads;
      const result = await send(method, params);
      if (result.errorText) throw new Error(result.errorText);
      await poll(() => loads > before, 'page load');
      return result;
    };
    return {
      evaluate,
      async click(selector) {
        const point = await poll(() => evaluate((target) => {
          const element = document.querySelector(target);
          if (!element || element.disabled || !element.getClientRects().length) return null;
          element.scrollIntoView({ block: 'center', inline: 'center' });
          const { x, y, width, height } = element.getBoundingClientRect();
          const center = { x: x + width / 2, y: y + height / 2 };
          return element.contains(document.elementFromPoint(center.x, center.y)) ? center : null;
        }, selector), 'clickable ' + selector);
        for (const type of ['mousePressed', 'mouseReleased']) {
          await send('Input.dispatchMouseEvent', { ...point, type, button: 'left', clickCount: 1 });
        }
      },
      async navigate(url) {
        const { loaderId } = await load('Page.navigate', { url });
        if (url.startsWith('http:')) assert.equal(documentStatuses.get(loaderId), 200);
      },
      reload: () => load('Page.reload'),
      setOffline: (offline) => send('Network.emulateNetworkConditions', {
        offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
      }),
      close,
    };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

async function launchCdp(executable, profile) {
  const child = spawn(executable, [
    '--headless=new', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
    '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking',
    ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []),
    'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  const exited = new AbortController();
  let startupError;
  child.once('error', (error) => { startupError = error; });
  child.once('close', () => exited.abort());
  let cdp;
  const close = async () => {
    if (cdp) {
      await cdp.send('Browser.close').catch(() => {});
      cdp.close();
      await delay(2_000, null, { signal: exited.signal }).catch(() => {});
    }
    if (!exited.signal.aborted) {
      child.kill();
      await delay(2_000, null, { signal: exited.signal }).catch(() => {});
    }
  };
  try {
    const endpoint = await poll(async () => {
      if (startupError) throw startupError;
      if (exited.signal.aborted) throw new Error('Browser exited before exposing DevTools');
      const endpointFile = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch((error) => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      const [port, path] = endpointFile.trim().split(/\r?\n/);
      return /^\d+$/.test(port) && /^\/devtools\/browser\/[\w-]+$/.test(path)
        ? 'ws://127.0.0.1:' + port + path : null;
    }, 'DevToolsActivePort');
    cdp = await connectCdp(endpoint);
    const { product } = await cdp.send('Browser.getVersion');
    return {
      driver: 'cdp',
      engine: /(?:msedge|microsoft[- ]edge)/i.test(executable) ? 'msedge' : 'chromium',
      version: product,
      close,
      newPage: (viewport, observe, reply) => newCdpPage(cdp, viewport, observe, reply),
    };
  } catch (error) {
    await close();
    throw error;
  }
}

async function launchBrowser(directory) {
  const reasons = [];
  if (process.env.APG_BROWSER_DRIVER !== 'cdp') {
    const playwright = await tryPlaywright();
    if (playwright.driver) return playwright;
    reasons.push(playwright.reason);
  }
  if (typeof WebSocket !== 'function') {
    return { reason: [...reasons, 'Chrome DevTools fallback requires native WebSocket (Node 22/24).'].join(' ') };
  }
  const candidates = process.env.APG_BROWSER_EXECUTABLE ? [process.env.APG_BROWSER_EXECUTABLE] : browserExecutables();
  for (const executable of new Set(candidates)) {
    try {
      const profile = await mkdtemp(join(directory, 'profile-'));
      return await launchCdp(executable, profile);
    } catch (error) {
      reasons.push(executable + ': ' + (error.code || error.message));
    }
  }
  return { reason: reasons.join('\n') };
}

async function checkPage(browser, url, viewport, check, startOffline = false, reply = rpcBody) {
  const observe = { consoleErrors: [], pageErrors: [], notFound: [] };
  const page = await browser.newPage(viewport, observe, reply);
  let error;
  try {
    if (startOffline) await page.setOffline(true);
    await page.navigate(url);
    await check(page);
  } catch (cause) {
    error = cause.message;
  } finally {
    await page.close();
  }
  return {
    ok: !error && Object.values(observe).every((entries) => entries.length === 0),
    ...observe, ...(error && { error }),
  };
}

async function checkSigningVector(page) {
  const signed = await page.evaluate(async (vector) => {
    const comparison = await import('./compare.mjs');
    const sdk = window.StellarSdk;
    const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    const bytes = (value) => Uint8Array.from(value.match(/../g), (byte) => parseInt(byte, 16));
    const entry = sdk.xdr.SorobanAuthorizationEntry.fromXDR(vector.entryXdr, 'base64');
    const agentKeypair = sdk.Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(7));
    const result = await comparison.signBrowserVaultX402Entry(sdk, { ...vector, entry, agentKeypair });
    const typed = typeof result.credentials !== 'function';
    const credentials = typed ? result.credentials.address : result.credentials().address();
    const [invoice, signature] = typed
      ? credentials.signature.map.map(({ val }) => sdk.scValToNative(val))
      : credentials.signature().map().map((field) => field.val().bytes());
    const key = await crypto.subtle.importKey('raw', bytes(vector.publicKeyHex), 'Ed25519', false, ['verify']);
    return {
      invoiceIdHex: hex(invoice),
      signatureHex: hex(signature),
      validUntilLedgerSeq: typed ? credentials.signatureExpirationLedger : credentials.signatureExpirationLedger(),
      verified: await crypto.subtle.verify('Ed25519', key, signature, bytes(vector.digestHex)),
    };
  }, signingVector);
  assert.deepEqual(signed, {
    invoiceIdHex: signingVector.invoiceIdHex,
    signatureHex: signingVector.signatureHex,
    validUntilLedgerSeq: signingVector.validUntilLedgerSeq,
    verified: true,
  }, 'Browser signing output did not match the Ed25519 vector');
}

async function checkLayout(page, layouts, state, viewport) {
  const sizes = await page.evaluate(() => ({
    innerWidth, innerHeight, scrollWidth: document.documentElement.scrollWidth,
  }));
  layouts.push({ state, ...sizes });
  assert.equal(sizes.innerWidth, viewport.width, state + ' width');
  assert.equal(sizes.innerHeight, viewport.height, state + ' height');
  assert.ok(sizes.scrollWidth <= sizes.innerWidth, 'Horizontal overflow in ' + state);
}

const exists = (page, selector) => page.evaluate((query) => Boolean(document.querySelector(query)), selector);
const content = (page, selector) => page.evaluate((query) => document.querySelector(query)?.textContent, selector);
const theme = (page) => page.evaluate(() => document.documentElement.getAttribute('data-theme'));

async function checkChaos(page) {
  await page.click('#runChaos');
  await poll(async () => /\b12\s*\/\s*12\b/.test(await content(page, '#chaosCount') ?? ''), '12 Chaos checks');
  const verdicts = await page.evaluate(() =>
    Array.from(document.querySelectorAll('#chaosGrid .chaos-card .state'), ({ textContent }) => textContent));
  assert.equal(verdicts.length, 12, 'Expected 12 rendered Chaos verdicts');
  assert.ok(verdicts.every((verdict) => /^HELD\b/.test(verdict)), 'Unexpected Chaos verdicts: ' + verdicts.join(', '));
}

async function checkTripwire(page) {
  const id = await page.evaluate(() => document.querySelector('#chaosGrid [data-tripwire]')?.dataset.tripwire);
  if (!id) return false;
  const button = '[data-tripwire="' + id + '"]';
  await page.click(button);
  await poll(async () => /TRIPWIRE CAUGHT FAULT/.test(await content(page, '#chaosCount') ?? ''), 'injected fault');
  assert.match(await content(page, button), /Restore Guard/);
  await page.click(button);
  await poll(async () => /\b12\s*\/\s*12\b/.test(await content(page, '#chaosCount') ?? ''), 'restored guard');
  return true;
}

async function checkPreset(page) {
  assert.match(await content(page, '.layer-card h3'), /Quote check \(price, asset, network, payee\)/);
  await page.click('[data-preset="approved-signal"]');
  const approved = 'c94c0db7571073745735df6e34aff11aefaa827925d5f9836bacc1f5e376082a';
  await poll(async () => (await content(page, '#tamperHash'))?.includes(approved), 'approved commitment hash');
  await page.click('[data-preset="prompt-injected-query"]');
  await poll(async () => {
    const hash = (await content(page, '#tamperHash'))?.match(/\b[a-f0-9]{64}\b/)?.[0];
    const verdict = await content(page, '#layer2Verdict');
    return hash && hash !== approved && /^Predicted BLOCKED .*(MandateMismatch|#16)/.test(verdict ?? '');
  }, 'tampered-query commitment and Soroban verdict');
}

async function checkQuoteStates(page) {
  const change = async (id, value, reason) => {
    await page.evaluate(([id, value]) => {
      const field = document.getElementById(id);
      field.value = value;
      field.dispatchEvent(new Event(field.tagName === 'SELECT' ? 'change' : 'input'));
    }, [id, value]);
    await poll(async () => (await content(page, '#customSimResult'))?.startsWith('Blocked') &&
      (await content(page, '#layer1Verdict'))?.includes(reason), 'quote state ' + reason);
    assert.ok(await exists(page, '#copyCustomXdr:disabled'));
  };
  for (const amount of ['-5', '0', '0.00000001']) {
    await change('quote', amount, 'InvalidQuoteAmount');
    assert.ok(await exists(page, '#simulateCustomOrder:disabled'));
    assert.ok(await exists(page, '#tamperHash:not([title])'));
    assert.match(await content(page, '#tamperHash'), /Invalid amount/);
  }
  await change('quote', '3.1', 'QuoteAmountExceeded');
  assert.match(await content(page, '#layer2Verdict'), /blocked by Layer 1/);
  assert.ok(!await exists(page, '#layer2Verdict.good'));
  await change('quote', '25', 'QuoteAmountExceeded');
  assert.match(await content(page, '#layer2Verdict'), /MandateExceeded.*#18/);
  await change('quote', '999999999999999999999', 'QuoteAmountExceeded');
  assert.ok(await exists(page, '#simulateCustomOrder:enabled'));
  assert.match(await content(page, '#simulateCustomOrder'), /blocked order .*unsigned/);
  await page.click('[data-preset="approved-signal"]');
  await change('tamperNetwork', 'stellar:pubnet', 'QuoteNetworkMismatch');
  assert.ok(await exists(page, '#simulateCustomOrder:disabled'));
  assert.match(await content(page, '#customSimResult'), /stellar:testnet/);
  await page.click('[data-preset="approved-signal"]');
  await poll(async () => (await content(page, '#customSimResult'))?.startsWith('Ready to simulate'), 'valid order restored');
  assert.ok(await exists(page, '#simulateCustomOrder:enabled'));
  assert.ok(await exists(page, '#tamperQuery[placeholder*="empty"]'));
}

async function checkSandboxReview(page) {
  for (const button of ['#walletFundBtn', '#walletAutoBtn']) {
    await page.click(button);
    await poll(() => exists(page, '#testnetReview[open]'), 'sandbox review');
    assert.ok(await exists(page, '#reviewContinue:disabled'));
    assert.match(await content(page, '#reviewAddress'), /Owner G[A-Z2-7]{55}/);
    if (button === '#walletAutoBtn') {
      assert.match(await content(page, '#reviewAmount'), /10 XLM.*1\.5 XLM/);
      assert.match(await content(page, '#reviewFees'), /resource fees/);
    }
    await page.click('#reviewConsent');
    assert.ok(await exists(page, '#reviewContinue:enabled'));
    await page.click('#reviewCancel');
    await poll(async () => (await content(page, '#walletStatus'))?.includes('cancelled'), 'cancel review');
    await poll(() => exists(page, '#walletFundBtn:enabled'), 'wallet controls restored after dialog close');
    assert.equal(await page.evaluate(() => sessionStorage.getItem('apg-v64-browser-wallet')), null);
  }
}

async function checkVarialReview(page) {
  // An isolated browser stub only. No extension, funding or signature is needed.
  await page.evaluate(() => {
    const sdk = window.StellarSdk;
    window.reviewTest = { address: sdk.Keypair.random().publicKey(), signatures: 0, network: sdk.Networks.PUBLIC };
    window.freighterApi = {
      isConnected: () => ({ isConnected: true }),
      requestAccess: () => ({ address: window.reviewTest.address }),
      getNetworkDetails: () => ({ networkPassphrase: window.reviewTest.network }),
      signTransaction: () => { window.reviewTest.signatures++; throw new Error('Unexpected signature request'); },
    };
  });
  await page.click('#connectVarialBtn');
  await poll(async () => (await content(page, '#varialBadge')) === 'Switch to Testnet', 'Varial wrong network');
  assert.ok(await exists(page, '#varialSignMandateBtn:disabled'));
  await page.evaluate(() => { window.reviewTest.network = window.StellarSdk.Networks.TESTNET; });
  await page.click('#connectVarialBtn');
  await poll(() => exists(page, '#varialSignMandateBtn:enabled'), 'Varial Testnet connected');
  await page.click('#varialSignMandateBtn');
  await poll(() => exists(page, '#testnetReview[open]'), 'Varial setup review');
  assert.ok(await exists(page, '#reviewContinue:disabled'));
  assert.match(await content(page, '#reviewAmount'), /5 XLM/);
  assert.equal(await content(page, '#reviewAddress'), 'Varial · ' + await page.evaluate(() => window.reviewTest.address));
  await page.click('#reviewCancel');
  await poll(async () => (await content(page, '#varialStatusOut'))?.includes('Setup cancelled'), 'Varial cancelled');
  assert.equal(await page.evaluate(() => window.reviewTest.signatures), 0);
}

async function checkOrderFix(page) {
  const state = () => page.evaluate(() => ({
    steps: document.querySelectorAll('#orderFixSteps tr').length,
    runDisabled: document.getElementById('runOrderFix').disabled,
    pickHidden: document.getElementById('orderPickField').hidden,
    confirmHidden: document.getElementById('orderConfirmField').hidden,
  }));
  assert.equal((await state()).steps, 2, 'Wrong-item steps');
  await page.click('#orderFixSwitch');
  assert.ok(await exists(page, '[data-fix="switch-item"][aria-pressed="true"]'), 'Switch did not open');
  assert.equal((await state()).steps, 4, 'Switch-item steps');
  await page.click('[data-fix="cancel"]');
  assert.deepEqual(await state(), { steps: 3, runDisabled: true, pickHidden: true, confirmHidden: false },
    'Cancelling must wait for confirmation');
  await page.click('#orderConfirm');
  assert.equal((await state()).runDisabled, false, 'Confirmation did not enable the check');
  await page.click('[data-fix="wrong-item"]');
}

async function checkOfflineCockpit(page) {
  assert.match(await content(page, '#rpcStatusText') ?? '', /^Offline/, 'Footer claims a connection while offline');
  await page.click('#runJudgeSuite');
  await poll(async () => {
    const score = await content(page, '#judgeScore');
    return /\b12\s*\/\s*12\b/.test(score ?? '') && /\b19\b/.test(score) && /offline/i.test(score);
  }, 'offline Judge Cockpit score (12 Chaos checks and 19 live checks pending)');
}

async function checkOrderSimulations(browser, url) {
  const sequence = 6464513;
  // Minimal ledger header and close metadata, plus the public Testnet shop account.
  const header = Buffer.alloc(324), metadata = Buffer.alloc(412);
  header.writeUInt32BE(30);
  header.writeUInt32BE(sequence, 148);
  header.copy(metadata, 36);
  const shop = {
    key: 'AAAAAAAAAADNF4uHrVk9NOCUHgULz1/5Ai41a9p3lo82Wa8mXJNYVw==',
    xdr: 'AAAAAAAAAADNF4uHrVk9NOCUHgULz1/5Ai41a9p3lo82Wa8mXJNYVwAAABdKMJskAF/bUQAAAAcAAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAIAAAAAAAAAAAAAAAAAAAADAAAAAABf23UAAAAAayKrLw==',
    lastModifiedLedgerSeq: 6282101, extXdr: 'AAAAAA==',
  };
  const invoice = StellarSdk.nativeToScVal(Buffer.alloc(32, 1), { type: 'bytes' }).toXDR('base64');
  const marker = StellarSdk.nativeToScVal(true, { type: 'bool' }).toXDR('base64');
  const state = StellarSdk.nativeToScVal({ balance: 1n, remaining_today: 1n, paused: false, invoice_only: true })
    .toXDR('base64');
  let mode, cases, skuCalls, reads, release, signer;
  const hold = body => new Promise(resolve => { release = () => resolve(body); });
  function reply(body) {
    if (!mode) return rpcBody(body);
    const { id, method, params } = JSON.parse(body);
    const send = result => JSON.stringify({ jsonrpc: '2.0', id, result });
    // In the score test the comparison gets a bad ledger and all other audit stages lose RPC.
    if (mode === 'score' && method !== 'simulateTransaction' && reads.has(method)) return rpcBody(body);
    reads.add(method);
    if (method === 'getLatestLedger') return send({ sequence, protocolVersion: 30,
      headerXdr: header.toString('base64'), metadataXdr: metadata.toString('base64') });
    if (method === 'getLedgerEntries') return send({ entries: [shop], latestLedger: sequence });
    if (method !== 'simulateTransaction') return rpcBody(body);
    const tx = Buffer.from(params.transaction, 'base64');
    const order = cases.find(row => tx.includes(Buffer.from(row.hash, 'hex')))?.name;
    if (order === 'sku') skuCalls++;
    const latestLedger = mode === 'missing' ? undefined : ['score', 'invalid'].includes(mode) ? 5000000000 : mode === 'stale' ? sequence - 6
      : mode === 'boundary' ? sequence - 5 : mode === 'expired' ? sequence + 200
      : order === 'sku' && (mode === 'splitAll' || (mode === 'split' && skuCalls === 1)) ? sequence + 1 : sequence;
    const good = xdr => send({ latestLedger, transactionData: Buffer.alloc(32).toString('base64'), events: [],
      minResourceFee: '100', results: [{ auth: [], xdr }] });
    const refused = code => send({ latestLedger, error: 'HostError: Error(Contract, #' + code + ')', events: [] });
    if (tx.includes('get_state')) return mode === 'hold' ? hold(good(state)) : good(state);
    if (tx.includes('is_refunded') || tx.includes('is_cancelled')) return good(marker);
    if (tx.includes('get_agent_signer')) return good(signer);
    if (tx.includes('refund_invoice')) return refused(mode === 'wrongCodes' ? 230 : 23);
    if (tx.includes('spend_invoice')) return refused(mode === 'wrongCodes' ? 260 : 26);
    // Keep unrelated drills from simulating an RPC outage during a successful comparison.
    if (!order && mode === 'ok') return send({ latestLedger, error: 'Unmodelled drill', events: [] });
    if (!order) return rpcBody(body);
    if (mode === 'hold' && order === 'sku') return hold(refused(16));
    const accept = (order === 'approved' && mode !== 'refuseAll') || (mode === 'flip' && order === 'sku' && skuCalls === 1);
    return accept ? good(invoice) : refused(16);
  }
  return checkPage(browser, url, { width: 320, height: 568 }, async page => {
    await poll(() => page.evaluate(() => !document.getElementById('refreshVault').disabled), 'initial vault read');
    const evidence = JSON.parse(await content(page, '#flagshipEvidence'));
    cases = evidence.comparison.cases;
    signer = StellarSdk.nativeToScVal(Buffer.from(evidence.vault.agentEd25519PubHex, 'hex'), { type: 'bytes' }).toXDR('base64');
    async function run(scenario, ...ids) {
      mode = scenario;
      skuCalls = 0;
      reads = new Set();
      await page.evaluate(ids => ids.forEach(id => document.getElementById(id).click()), ids);
      await poll(() => page.evaluate(ids => ids.every(id => !document.getElementById(id).disabled), ids), scenario);
      if (ids.includes('runContrast') || ids.includes('run')) {
        assert.equal(skuCalls, scenario === 'splitAll' ? 3 : scenario === 'split' ? 2 : 1, scenario + ' Pro simulation count');
      }
    }
    async function startHeld(id) {
      mode = 'hold';
      release = null;
      await page.evaluate(id => { window.pendingCheck = document.getElementById(id).onclick(); }, id);
      await poll(() => release, 'pending ' + id);
    }
    for (const [id, output] of [['runContrast', '#contrastStatus'], ['run', '#summary']]) {
      await run('flip', id);
      assert.match(await content(page, output), /UNEXPECTED.*Pro.*ACCEPT/);
      await run('refuseAll', id);
      assert.match(await content(page, output), /Original order refused \(#16\)/);
      await run('stale', id);
      assert.match(await content(page, output), /INCONCLUSIVE.*5 ledgers behind/);
      await run('expired', id);
      assert.match(await content(page, output), /INCONCLUSIVE.*expired/);
      await run('split', id);
      assert.match(await content(page, output), /^(✓ Live|MATCH)/);
    }
    await run('score', 'run', 'runJudgeSuite');
    assert.match(await content(page, '#judgeScore'), /12 \/ 12 Offline/);
    assert.doesNotMatch(await content(page, '#rpcStatusText'), /5000000000/);
    assert.equal(await page.evaluate(() => [...document.querySelectorAll('.verdict')]
      .every(row => row.textContent === 'INCONCLUSIVE')), true);
    await run('wrongCodes', 'runJudgeSuite');
    assert.match(await content(page, '#capabilityResult'), /× Duplicate refund #23.*× Cancelled spend #26/);
    assert.match(await content(page, '#judgeProgress'), /Lifecycle \(5\)3 \/ 5 verified/);
    for (const scenario of ['invalid', 'missing']) {
      await run(scenario, 'runJudgeSuite');
      assert.match(await content(page, '#judgeScore'), /12 \/ 12 Offline/);
      assert.doesNotMatch(await content(page, '#vaultLedger'), /Live/);
      assert.doesNotMatch(await content(page, '#capabilityResult'), /✓/);
      assert.match(await content(page, '#drillCount'), /^0 \/ 10/);
    }
    await run(null, 'runJudgeSuite');
    assert.match(await content(page, '#serverModeBadge'), /Offline Mode/);
    await run('boundary', 'runContrast');
    assert.doesNotMatch(await content(page, '#serverModeBadge'), /Offline Mode/);
    assert.match(await content(page, '#contrastStatus'), /^✓ Live.*6464508/);
    assert.ok(await page.evaluate(() => {
      const rect = document.getElementById('contrastStatus').getBoundingClientRect();
      return rect.top >= 0 && rect.bottom <= innerHeight;
    }), 'The result must fit in the mobile viewport');
    mode = null;
    await page.evaluate(() => document.getElementById('refreshVault').click());
    await poll(() => page.evaluate(() => !document.getElementById('refreshVault').disabled), 'failed vault read');
    assert.match(await content(page, '#contrastStatus'), /^Last checked/);
    assert.equal(await exists(page, '#contrastStatus.success'), false);
    await run('ok', 'runContrast');
    await run(null, 'runOrderFix');
    assert.match(await content(page, '#rpcStatusText'), /did not answer/);
    await run('ok', 'runContrast');
    await run('splitAll', 'run');
    assert.match(await content(page, '#contrastStatus'), /^Last checked/);
    await startHeld('runContrast');
    await run('flip', 'run');
    release();
    await page.evaluate(() => window.pendingCheck);
    assert.match(await content(page, '#summary'), /UNEXPECTED.*Pro.*ACCEPT/);
    assert.equal(await exists(page, '#contrastStatus.success'), false);
    await startHeld('runContrast');
    mode = 'ok';
    await page.click('#runJudgeSuite');
    await poll(() => exists(page, '#judgeProgress li:last-child[data-state="pass"]'), 'local audit checks');
    release();
    await page.evaluate(() => window.pendingCheck);
    await poll(() => exists(page, '#runJudgeSuite:enabled'), 'audit after Pro');
    assert.match(await content(page, '#summary'), /^MATCH/);
    assert.match(await content(page, '#judgeScore'), /\/ 31 Verified/);
    assert.match(await content(page, '#contrastStatus'), /^✓ Live.*#16/);
    assert.ok(await exists(page, '#tryContrast:not([hidden])'));
    await page.evaluate(async () => {
      const opening = document.getElementById('jumpTamperBtn').onclick();
      document.getElementById('jumpPilotBtn').click();
      await opening;
    });
    assert.equal(await page.evaluate(() => document.activeElement.id), 'pilotTrialTitle');
    await run('ok', 'runContrast');
    await page.click('#tryContrast');
    await poll(() => page.evaluate(() => document.activeElement.id === 'tamperSku' &&
      document.activeElement.value === 'premium-market-signal-pro'), 'Pro order preset');
    assert.match(await content(page, '#layer2Verdict'), /Predicted BLOCKED.*#16/);
    await run('stale', 'simulateCustomOrder');
    assert.match(await content(page, '#customSimResult'), /^INCONCLUSIVE/);
    await page.evaluate(() => {
      const sku = document.getElementById('tamperSku');
      sku.value = sku.value.replace(/-pro$/, '');
      sku.dispatchEvent(new Event('input'));
    });
    await poll(async () => /^Predicted ACCEPT/.test(await content(page, '#layer2Verdict')), 'original SKU accepted locally');
    for (const scenario of ['stale', 'expired', 'invalid']) {
      await run(scenario, 'simulateCustomOrder');
      assert.match(await content(page, '#customSimResult'), /^INCONCLUSIVE/);
    }
    await run('ok', 'runContrast');
    await startHeld('refreshVault');
    await page.setOffline(true);
    await poll(async () => /^Last checked/.test(await content(page, '#contrastStatus')), 'offline status');
    release();
    await page.evaluate(() => window.pendingCheck);
    assert.match(await content(page, '#vaultLedger'), /^Offline/);
    assert.equal(await exists(page, '#contrastStatus.success'), false);
  }, false, reply);
}

async function openTools(page) {
  if (await page.evaluate(() => document.getElementById('devTools').open)) return;
  await page.click('#devTools > summary');
  await poll(() => page.evaluate(() => document.getElementById('devTools').open), 'developer tools');
}

async function checkViewport(browser, url, viewport, features) {
  const layouts = [];
  let signingVerified = false;
  let chaosScenarios = null;
  let presetsVerified = false;
  let tripwireVerified = false;
  const report = await checkPage(browser, url, viewport, async (page) => {
    const layout = (state) => checkLayout(page, layouts, state, viewport);
    await layout('initial');
    const aboveFold = await page.evaluate((maxY) => {
      const btn = document.getElementById('runJudgeSuite');
      const rect = btn?.getBoundingClientRect();
      return {
        cockpitTop: rect ? Math.round(rect.top) : null,
        cockpitBottom: rect ? Math.round(rect.bottom) : null,
        aboveFold: Boolean(rect && rect.top >= 0 && rect.top < maxY),
      };
    }, viewport.height);
    assert.equal(aboveFold.aboveFold, true, `#runJudgeSuite not above the fold at ${viewport.width}x${viewport.height}: top=${aboveFold.cockpitTop}`);
    const missing = await page.evaluate((ids) => ids.filter((id) => !document.getElementById(id)), coreIds);
    assert.deepEqual(missing, [], 'Missing core IDs in rendered page');
    const initialized = await page.evaluate(async () => {
      const comparison = await import('./compare.mjs');
      const sdk = window.StellarSdk;
      return [sdk?.rpc?.Server, sdk?.TransactionBuilder, sdk?.Contract, sdk?.xdr?.SorobanAuthorizationEntry,
        comparison.runComparison, comparison.runSecurityDrills, comparison.verifyFlagshipCapabilities]
        .every((value) => typeof value === 'function');
    });
    assert.ok(initialized, 'Browser SDK or comparison module is incomplete');
    await checkSigningVector(page);
    signingVerified = true;
    if (features.expectsCockpit) {
      await poll(async () => /Local Node Server.*6\.6\.0/.test(await content(page, '#serverModeBadge') ?? ''),
        'local Judge server badge');
    }

    const initial = await theme(page);
    const firstTheme = initial === 'dark' ? 'light' : 'dark';
    const secondTheme = firstTheme === 'dark' ? 'light' : 'dark';
    await page.click('#themeToggle');
    assert.equal(await theme(page), firstTheme, 'Theme switch did not update the document');
    await layout(firstTheme);
    await page.reload();
    assert.equal(await theme(page), firstTheme, 'Selected theme did not survive reload');
    await page.click('#themeToggle');
    assert.equal(await theme(page), secondTheme, 'Theme switch did not update the document');
    await layout(secondTheme);

    await checkOrderFix(page);
    await layout('order fix');
    await openTools(page);
    const linkHeight = await page.evaluate(() => Math.round(document.getElementById('flagshipLink').getBoundingClientRect().height));
    assert.ok(linkHeight >= 44, `Expected #flagshipLink touch target >= 44px, got ${linkHeight}`);
    await layout('developer tools');

    const tabs = await page.evaluate(() => Array.from(document.querySelectorAll('[role="tablist"] [role="tab"]'))
      .map((tab) => tab.getAttribute('aria-controls')));
    assert.deepEqual(tabs, panels);
    for (const panel of panels) {
      const tab = '[role="tab"][aria-controls="' + panel + '"]';
      await page.click(tab);
      assert.ok(await exists(page, tab + '[aria-selected="true"]'), 'Tab selection did not update');
      assert.ok(await page.evaluate((id) => Boolean(document.getElementById(id)?.getClientRects().length), panel),
        'Tab panel did not open: ' + panel);
      await layout(panel);
      if (panel === 'comparison' && (features.expectsCockpit || await exists(page, '#presetBar'))) {
        await checkQuoteStates(page);
        await checkPreset(page);
        presetsVerified = true;
        await layout('tampered order');
      }
      if (panel === 'browserWallet') {
        await checkSandboxReview(page);
        await checkVarialReview(page);
      }
      if (panel === 'safetyDrills' && (features.expectsChaos || await exists(page, '#runChaos'))) {
        await checkChaos(page);
        chaosScenarios = 12;
        tripwireVerified = await checkTripwire(page);
        assert.equal(tripwireVerified, true, 'Expected Chaos tripwire injection and restoration to pass');
        await layout('chaos results');
      }
    }
  });
  return { ...viewport, ...report, layouts, signingVerified, chaosScenarios, presetsVerified, tripwireVerified };
}

async function checkOffline(browser, url, features) {
  let cockpitVerified = false;
  const layouts = [];
  const viewport = viewports[1];
  const report = await checkPage(browser, url, viewport, async (page) => {
    const early = await page.evaluate(async () => {
      const html = await (await fetch(location.href)).text();
      const beforeScripts = new DOMParser().parseFromString(html, 'text/html');
      return ['runContrast', 'runJudgeSuite'].filter(id => !beforeScripts.getElementById(id).disabled);
    });
    assert.deepEqual(early, [], 'Buttons enabled before the SDK and click handlers load');
    const waitForNetwork = (offline) => poll(() => page.evaluate((expected) =>
      navigator.onLine === !expected && document.getElementById('offline')?.hidden === !expected &&
      document.getElementById('runContrast').disabled === expected &&
      !document.getElementById('runJudgeSuite').disabled &&
      document.getElementById('run')?.disabled === expected &&
      document.getElementById('refreshVault')?.disabled === expected, offline), offline ? 'offline UI' : 'reconnected UI');
    await waitForNetwork(false);
    await page.setOffline(true);
    await waitForNetwork(true);
    if (features.expectsCockpit || await exists(page, '#runJudgeSuite')) {
      await checkOfflineCockpit(page);
      cockpitVerified = true;
      await checkLayout(page, layouts, 'offline score', viewport);
    }
    await page.setOffline(false);
    await waitForNetwork(false);
  });
  return { ...report, cockpitVerified, layouts };
}

async function checkStandalone(browser, directory, features) {
  const raw = await checkPage(browser, new URL('../live/index.html', import.meta.url).href, viewports[0], async page => {
    for (const selector of ['#simulateCustomOrder', '[data-preset="over-budget-spike"]', '#runOrderFix']) {
      assert.ok(await exists(page, selector + ':disabled'), selector);
    }
    for (const selector of ['#customSimResult', '#orderFixResult']) {
      assert.match(await content(page, selector), /node scripts\/standalone\.mjs/);
    }
  });
  assert.ok(raw.ok, JSON.stringify(raw));
  const url = pathToFileURL(writeStandalone(join(directory, 'AgentPay-Guard-v6.6.html'))).href;
  const viewport = viewports[0];
  const layouts = [];
  let cockpitVerified = false;
  let chaosScenarios = null;
  const report = await checkPage(browser, url, viewport, async (page) => {
    assert.ok(await page.evaluate(() => location.protocol === 'file:' && !navigator.onLine &&
      Boolean(window.StellarSdk && crypto.subtle)), 'Standalone SDK or offline WebCrypto unavailable');
    await checkLayout(page, layouts, 'standalone offline', viewport);
    if (features.expectsCockpit || await exists(page, '#runJudgeSuite')) {
      await checkOfflineCockpit(page);
      assert.ok(await page.evaluate(() => document.getElementById('judgeScore').getClientRects().length > 0 &&
        !document.getElementById('devTools').open), 'Offline score must show while the developer tools stay closed');
      await openTools(page);
      await checkPreset(page);
      const picked = await page.evaluate(() => {
        const select = document.getElementById('pilotQ_interpretation');
        select.value = 'request_details';
        select.dispatchEvent(new Event('change', { bubbles: true }));
        const note = select.nextElementSibling;
        return note.getClientRects().length > 0 && note.textContent === select.selectedOptions[0].textContent;
      });
      assert.ok(picked, 'A long pilot answer must be readable in full on a narrow screen');
      cockpitVerified = true;
    }
    if (features.expectsChaos) {
      await openTools(page);
      await page.click('[role="tab"][aria-controls="safetyDrills"]');
      assert.equal(await page.evaluate(() => location.hash), '#safetyDrills', 'A local file must remember the open tab');
      await checkChaos(page);
      chaosScenarios = 12;
      await checkLayout(page, layouts, 'standalone Chaos results', viewport);
    }
  }, true);
  return { ...report, cockpitVerified, chaosScenarios, layouts };
}

async function checkPublicServer(browser, directory) {
  const prevDataDir = process.env.APG_DATA_DIR;
  process.env.APG_DATA_DIR = join(directory, 'public-store');
  const ownerKp = StellarSdk.Keypair.random();
  const agentKp = StellarSdk.Keypair.random();
  const merchantKp = StellarSdk.Keypair.random();
  const { server: pubServer } = await createApp({
    wallets: { ownerPublic: ownerKp.publicKey(), agent: agentKp, merchant: merchantKp, port: 0 },
    deployment: null,
  });
  try {
    pubServer.listen(0, '127.0.0.1');
    await once(pubServer, 'listening');
    const pubUrl = 'http://127.0.0.1:' + pubServer.address().port + '/';
    await checkStatic(pubUrl);
    const statusRes = await fetch(new URL('/api/judge/status', pubUrl), { signal: AbortSignal.timeout(5_000) });
    assert.equal(statusRes.status, 200, 'Expected /api/judge/status HTTP 200 on public server');
    const statusJson = await statusRes.json();
    assert.equal(statusJson.ok, true);
    if (!browser?.driver) return { ok: true, mode: 'static' };
    const report = await checkPage(browser, pubUrl, viewports[1], async (page) => {
      assert.ok(await page.evaluate(() => Boolean(window.StellarSdk)), 'Public server failed to load StellarSdk');
      await page.evaluate(() => { location.hash = '#pilotTrialCard'; });
      await page.reload();
      assert.ok(await page.evaluate(() => document.getElementById('pilotTrialCard').getClientRects().length > 0),
        'Developer trial link must open its panel');
      await page.evaluate(() => { location.hash = '#safetyDrills'; });
      await page.reload();
      assert.ok(await page.evaluate(() => document.getElementById('devTools').open &&
        document.getElementById('safetyDrills').getClientRects().length > 0), 'Deep link did not open its panel');
      await page.click('#jumpTamperBtn');
      assert.ok(await exists(page, '#devTools[open]'), 'Order editor button did not open the developer tools');
      await checkPreset(page);
      await page.reload();
      await poll(async () => (await content(page, '#customSimResult'))?.startsWith('Blocked'), 'restore quote draft');
      assert.equal(await page.evaluate(() => document.getElementById('tamperQuery').value), 'tier=pro');
      assert.ok(await exists(page, '#copyCustomXdr:disabled'));
      await page.click('[data-preset="approved-signal"]');
      await poll(async () => (await content(page, '#customSimResult'))?.startsWith('Ready'), 'clear quote draft');
      assert.equal(await page.evaluate(() => sessionStorage.getItem('apg-order-draft-v1')), null);
      const lookup = value => page.evaluate(value => {
        const input = document.getElementById('ledgerLookup');
        input.value = value;
        input.dispatchEvent(new Event('input'));
        return document.getElementById('lookupLink').getAttribute('href');
      }, value);
      assert.equal(await lookup('6499552'), 'https://horizon-testnet.stellar.org/ledgers/6499552');
      assert.equal(await lookup('A'.repeat(64)), 'https://stellar.expert/explorer/testnet/tx/' + 'a'.repeat(64));
      assert.match(await lookup('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'), /testnet\/account\/G/);
      for (const invalid of ['0', '4294967296', 'S'.repeat(56), 'https://example.com']) assert.equal(await lookup(invalid), null);
    });
    return report;
  } finally {
    pubServer.closeAllConnections?.();
    await new Promise((resolve) => pubServer.close(resolve));
    if (prevDataDir === undefined) delete process.env.APG_DATA_DIR;
    else process.env.APG_DATA_DIR = prevDataDir;
  }
}

async function main() {
  const directory = await mkdtemp(join(tmpdir(), 'apg-browser-'));
  const server = serveLive(0);
  let browser;
  try {
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port + '/';
    const { http, html, ...features } = await checkStatic(url);
    browser = await launchBrowser(directory);
    if (!browser.driver) {
      if (process.env.APG_REQUIRE_BROWSER === '1') throw new Error(browser.reason);
      console.error(browser.reason + ' Completed static HTTP and HTML checks only.');
      const missing = coreIds.filter((id) => !new RegExp('\\bid=["\']' + id + '["\']').test(html));
      assert.deepEqual(missing, [], 'Missing core IDs in HTML');
      return { ok: true, mode: 'static', reason: browser.reason, http, coreIds };
    }
    const results = [];
    for (const viewport of viewports) results.push(await checkViewport(browser, url, viewport, features));
    const orders = await checkOrderSimulations(browser, url);
    const offline = await checkOffline(browser, url, features);
    const standalone = await checkStandalone(browser, directory, features);
    const publicServer = await checkPublicServer(browser, directory);
    return {
      ok: [...results, orders, offline, standalone, publicServer].every(({ ok }) => ok), mode: 'headless',
      rpcMode: 'mocked_jsonrpc_fixture',
      driver: browser.driver, engine: browser.engine, browserVersion: browser.version,
      http, coreIds, viewports: results, orders, offline, standalone, publicServer,
    };
  } finally {
    try {
      await browser?.close?.();
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    }
  }
}

try {
  const report = await main();
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: error.message }, null, 2));
  process.exitCode = 1;
}
