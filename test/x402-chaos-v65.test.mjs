import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as sdk from '../x402/node_modules/@stellar/stellar-sdk/lib/esm/index.js';
import {
  acquireAuditLock, approvedTodayFromAudit, confirmReservation, parseAudit,
  reconcileReservations, releaseReservation,
} from '../x402/policy-gate.mjs';
import { payHttp402FromVault } from '../x402/vault-x402.mjs';

const requireX402 = createRequire(new URL('../x402/package.json', import.meta.url));
const { encodePaymentRequiredHeader, encodePaymentResponseHeader } = requireX402('@x402/core/http');
const { Keypair } = createRequire(import.meta.url)('@stellar/stellar-sdk');
const evidence = JSON.parse(fs.readFileSync(new URL('../docs/evidence-v64-flagship.json', import.meta.url)));
const vectors = JSON.parse(fs.readFileSync(new URL('../testdata/vectors-v64.json', import.meta.url)));
const proof = evidence.httpX402UsdcVault;
const merchant = evidence.vault.merchant;
const agent = Keypair.random();
const options = {
  url: 'http://merchant.invalid/premium',
  vaultContractId: proof.contractId,
  agentSecret: agent.secret(),
  invoiceId: proof.invoiceId,
  allowUnapprovedOrder: true, // These cases cover quotes and transport, not the buyer's approval.
};
const requirement = {
  scheme: 'exact', network: 'stellar:testnet', amount: '100000', asset: proof.tokenSac,
  payTo: merchant, maxTimeoutSeconds: 60, extra: { areFeesSponsored: true },
};
const settle = {
  success: true, payer: proof.contractId, transaction: proof.settleTxHash, network: requirement.network,
};
const beforeMidnight = new Date('2026-12-16T23:59:58.000Z');
const afterMidnight = new Date('2026-12-17T00:00:03.000Z');

function auditFixture(t, events = []) {
  const directory = fs.mkdtempSync(join(tmpdir(), 'apg-chaos-v65-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  const auditPath = join(directory, 'audit.jsonl');
  fs.writeFileSync(auditPath, events.map((event) => JSON.stringify(event) + '\n').join(''));
  return auditPath;
}

function reserved(overrides = {}) {
  return {
    at: beforeMidnight.toISOString(), decision: 'reserved', reservationId: 'overnight',
    expiresAt: '2026-12-17T00:09:58.000Z', amountStroops: '1', payTo: merchant, ...overrides,
  };
}

test('overnight release preserves current-day spend and never subtracts the old reservation', (t) => {
  const auditPath = auditFixture(t, [
    reserved(),
    { at: '2026-12-17T00:00:00.000Z', decision: 'allowed', amountStroops: '7', payTo: merchant },
  ]);
  t.mock.timers.enable({ apis: ['Date'], now: afterMidnight });
  releaseReservation('overnight', auditPath);
  assert.deepEqual(approvedTodayFromAudit(merchant, afterMidnight, auditPath), { total: 7n, merchant: 7n });
  assert.deepEqual(approvedTodayFromAudit(merchant, beforeMidnight, auditPath), { total: 1n, merchant: 1n });
});

test('overnight confirmation consumes current-day capacity once after a retry', (t) => {
  const auditPath = auditFixture(t, [reserved({ amountStroops: '9007199254740993' })]);
  t.mock.timers.enable({ apis: ['Date'], now: afterMidnight });
  confirmReservation('overnight', auditPath);
  confirmReservation('overnight', auditPath);
  assert.deepEqual(approvedTodayFromAudit(merchant, afterMidnight, auditPath), {
    total: 9007199254740993n, merchant: 9007199254740993n,
  });
  assert.deepEqual(approvedTodayFromAudit('another merchant', afterMidnight, auditPath), {
    total: 9007199254740993n, merchant: 0n,
  });
});

test('active reservation still holds the final stroop across midnight until release', (t) => {
  const auditPath = auditFixture(t, [reserved()]);
  assert.equal(approvedTodayFromAudit(merchant, afterMidnight, auditPath).total, 1n);
  t.mock.timers.enable({ apis: ['Date'], now: afterMidnight });
  releaseReservation('overnight', auditPath);
  assert.equal(approvedTodayFromAudit(merchant, afterMidnight, auditPath).total, 0n);
});

test('an expired overnight hold releases once and a later real confirmation charges the new day', (t) => {
  const auditPath = auditFixture(t, [reserved({ expiresAt: '2026-12-17T00:00:01.000Z' })]);
  assert.deepEqual(reconcileReservations(auditPath, afterMidnight), ['overnight']);
  assert.deepEqual(reconcileReservations(auditPath, afterMidnight), []);
  assert.equal(approvedTodayFromAudit(merchant, afterMidnight, auditPath).total, 0n);
  t.mock.timers.enable({ apis: ['Date'], now: afterMidnight });
  confirmReservation('overnight', auditPath);
  assert.equal(approvedTodayFromAudit(merchant, afterMidnight, auditPath).total, 1n);
});

test('confirmation on the previous day stays there even if repeated after midnight', (t) => {
  const auditPath = auditFixture(t, [reserved()]);
  t.mock.timers.enable({ apis: ['Date'], now: beforeMidnight });
  confirmReservation('overnight', auditPath);
  t.mock.timers.setTime(afterMidnight.getTime());
  confirmReservation('overnight', auditPath);
  assert.equal(approvedTodayFromAudit(merchant, afterMidnight, auditPath).total, 0n);
});

for (const [name, corruptLine] of [
  ['blank line', '\n'],
  ['partially written JSON', '{"decision":"conf'],
  ['unterminated record', JSON.stringify(reserved())],
  ['negative stroops', JSON.stringify(reserved({ amountStroops: '-1' })) + '\n'],
]) {
  test('audit journal fails closed on ' + name, (t) => {
    const auditPath = auditFixture(t, [reserved()]);
    fs.appendFileSync(auditPath, corruptLine);
    const initial = fs.readFileSync(auditPath, 'utf8');
    assert.throws(() => approvedTodayFromAudit(merchant, afterMidnight, auditPath), /line 2.*fail closed/);
    assert.throws(() => reconcileReservations(auditPath, afterMidnight), /line 2.*fail closed/);
    assert.throws(() => confirmReservation('overnight', auditPath), /line 2.*fail closed/);
    assert.equal(fs.readFileSync(auditPath, 'utf8'), initial);
    assert.equal(fs.existsSync(auditPath + '.lock'), false);
  });
}

const gateModule = new URL('../x402/policy-gate.mjs', import.meta.url).href;

function startWorker(t, auditPath, source, workerId = '') {
  const child = spawn(process.execPath, ['--input-type=module', '-e', source, gateModule, auditPath, workerId], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const done = once(child, 'close').then(([code, signal]) => ({ code, signal, stderr }));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await done;
  });
  const ready = Promise.race([
    once(child, 'message').then(([message]) => message),
    done.then(({ code, signal, stderr }) => assert.fail(
      'Worker exited before readiness (' + (code ?? signal) + '): ' + stderr,
    )),
  ]);
  return { child, done, ready };
}

test('twelve processes recover a crashed owner and allocate exactly one remaining stroop', { timeout: 30_000 }, async (t) => {
  const auditPath = auditFixture(t);
  const crashed = startWorker(t, auditPath, `
    const [moduleUrl, auditPath] = process.argv.slice(1);
    const { acquireAuditLock } = await import(moduleUrl);
    await acquireAuditLock(auditPath);
    process.send('locked', () => process.exit(17));
  `);
  assert.equal(await crashed.ready, 'locked');
  assert.deepEqual(await crashed.done, { code: 17, signal: null, stderr: '' });
  assert.equal(fs.existsSync(auditPath + '.lock'), true);

  const source = `
    import { appendFileSync, closeSync, openSync, unlinkSync } from 'node:fs';
    import { once } from 'node:events';
    const [moduleUrl, auditPath, id] = process.argv.slice(1);
    const { acquireAuditLock, approvedTodayFromAudit } = await import(moduleUrl);
    const run = once(process, 'message');
    process.send('ready');
    const [payTo] = await run;
    const release = await acquireAuditLock(auditPath, { timeoutMs: 15_000, pollMs: 5 });
    try {
      const sentinel = auditPath + '.in-critical-section';
      closeSync(openSync(sentinel, 'wx'));
      const { total } = approvedTodayFromAudit(payTo, new Date(), auditPath);
      await new Promise((resolve) => setTimeout(resolve, 15));
      appendFileSync(auditPath, JSON.stringify({
        at: new Date().toISOString(), decision: total === 0n ? 'reserved' : 'blocked',
        reservationId: id, payTo, amountStroops: '1',
      }) + '\\n');
      unlinkSync(sentinel);
    } finally {
      release();
    }
    process.disconnect();
  `;
  const workers = Array.from({ length: 12 }, (_, index) => startWorker(t, auditPath, source, String(index)));
  assert.deepEqual(await Promise.all(workers.map((worker) => worker.ready)), Array(12).fill('ready'));
  for (const { child } of workers) child.send(merchant);
  for (const { done } of workers) assert.deepEqual(await done, { code: 0, signal: null, stderr: '' });
  const events = parseAudit(fs.readFileSync(auditPath, 'utf8'));
  assert.equal(events.length, 12);
  assert.equal(new Set(events.map((event) => event.reservationId)).size, 12);
  assert.equal(events.filter((event) => event.decision === 'reserved').length, 1);
  assert.deepEqual(approvedTodayFromAudit(merchant, new Date(), auditPath), { total: 1n, merchant: 1n });
  assert.deepEqual(fs.readdirSync(join(auditPath, '..')), ['audit.jsonl']);
});

test('a live lock owner retains exclusivity even beyond the legacy stale threshold', { timeout: 15_000 }, async (t) => {
  const auditPath = auditFixture(t);
  const worker = startWorker(t, auditPath, `
    import { once } from 'node:events';
    const [moduleUrl, auditPath] = process.argv.slice(1);
    const { acquireAuditLock } = await import(moduleUrl);
    const release = await acquireAuditLock(auditPath);
    const done = once(process, 'message');
    process.send('locked');
    await done;
    release();
    process.disconnect();
  `);
  assert.equal(await worker.ready, 'locked');
  await assert.rejects(acquireAuditLock(auditPath, { staleMs: 0, timeoutMs: 80, pollMs: 5 }), /fail closed/);
  worker.child.send('release');
  assert.deepEqual(await worker.done, { code: 0, signal: null, stderr: '' });
  const release = await acquireAuditLock(auditPath);
  release();
  release();
  assert.equal(fs.existsSync(auditPath + '.lock'), false);
});

test('an empty lock directory after an interrupted release is recoverable', async (t) => {
  const auditPath = auditFixture(t);
  fs.mkdirSync(auditPath + '.lock');
  const release = await acquireAuditLock(auditPath, { timeoutMs: 1_000, pollMs: 5 });
  release();
  assert.equal(fs.existsSync(auditPath + '.lock'), false);
});

test('lock publication and removal retry EPERM, EACCES and EBUSY', async (t) => {
  const auditPath = auditFixture(t);
  const faultCodes = ['EPERM', 'EACCES', 'EBUSY'];
  const inject = (method) => {
    const original = fs[method];
    const faults = [...faultCodes];
    return t.mock.method(fs, method, (...args) => {
      if (faults.length) throw Object.assign(new Error('Temporary sharing violation'), { code: faults.shift() });
      return original(...args);
    });
  };
  const publish = inject('renameSync');
  const release = await acquireAuditLock(auditPath, { timeoutMs: 1_000, pollMs: 5 });
  const unlink = inject('unlinkSync');
  release();
  assert.equal(publish.mock.callCount(), 4);
  assert.equal(unlink.mock.callCount(), 4);
  assert.deepEqual(fs.readdirSync(join(auditPath, '..')), ['audit.jsonl']);
});

function quote(accepts) {
  const paymentRequired = {
    x402Version: 2, resource: { url: options.url, description: 'Signal', mimeType: 'text/plain' }, accepts,
  };
  return new Response('Payment required', {
    status: 402, headers: { 'PAYMENT-REQUIRED': encodePaymentRequiredHeader(paymentRequired) },
  });
}

for (const [name, accepts, expected, message] of [
  ['substituted payTo', [{ ...requirement, payTo: agent.publicKey() }], { expectedPayTo: merchant }, /Quote payTo/],
  ['different asset', [requirement], { expectedAsset: 'XLM' }, /Quote asset/],
  ['pubnet quote', [{ ...requirement, network: 'stellar:pubnet' }], {}, /Quote network/],
  ['explicit network mismatch', [requirement], { expectedNetwork: 'stellar:pubnet' }, /Quote network/],
]) {
  test(name + ' is rejected before any RPC, signature or second request', async (t) => {
    const latest = t.mock.method(sdk.rpc.Server.prototype, 'getLatestLedger', () => assert.fail('RPC called'));
    const sim = t.mock.method(sdk.rpc.Server.prototype, 'simulateTransaction', () => assert.fail('RPC called'));
    const account = t.mock.method(sdk.rpc.Server.prototype, 'getAccount', () => assert.fail('RPC called'));
    const ledgers = t.mock.method(sdk.Horizon.Server.prototype, 'ledgers', () => assert.fail('Horizon called'));
    const sign = t.mock.method(Keypair.prototype, 'sign', () => assert.fail('Signature generated'));
    const fetchImpl = t.mock.fn(async (_url, init) => {
      assert.equal(init.headers, undefined);
      return quote(accepts);
    });
    await assert.rejects(payHttp402FromVault({ ...options, ...expected, fetchImpl }), message);
    assert.deepEqual([latest, sim, account, ledgers, sign, fetchImpl].map((mock) => mock.mock.callCount()),
      [0, 0, 0, 0, 0, 1]);
  });
}

test('invalid maxBodyBytes is rejected before fetching the quote', async () => {
  for (const maxBodyBytes of [-1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(payHttp402FromVault({
      ...options, maxBodyBytes, fetchImpl: () => assert.fail('Fetch called'),
    }), /maxBodyBytes/);
  }
});

function paidFixture(t, response) {
  const tx = new sdk.FeeBumpTransaction(vectors.x402.envelopeXdr, evidence.network).innerTransaction;
  const entry = sdk.xdr.SorobanAuthorizationEntry.fromXdr(tx.operations[0].auth[0].toXdr());
  const creds = entry.credentials.addressV2;
  creds.signature = sdk.xdr.ScVal.scvVoid();
  const ledger = creds.signatureExpirationLedger - 10;
  t.mock.method(sdk.rpc.Server.prototype, 'getLatestLedger', async () => ({ sequence: ledger }));
  t.mock.method(sdk.Horizon.Server.prototype, 'ledgers', () => ({
    limit() { return this; }, order() { return this; }, async call() { return { records: [] }; },
  }));
  const sim = t.mock.method(sdk.rpc.Server.prototype, 'simulateTransaction', async (paymentTx) => ({
    _parsed: true, latestLedger: ledger, events: [],
    transactionData: new sdk.SorobanDataBuilder(tx.toEnvelope().value.tx.ext.value),
    minResourceFee: '20590',
    result: {
      auth: paymentTx.operations[0].auth.length ? paymentTx.operations[0].auth : [entry],
      retval: sdk.xdr.ScVal.scvVoid(),
    },
  }));
  const originalSign = Keypair.prototype.sign;
  const sign = t.mock.method(Keypair.prototype, 'sign', function (...args) {
    return originalSign.apply(this, args);
  });
  const fetchImpl = t.mock.fn(async (_url, init) => {
    assert.equal(init.redirect, 'error');
    return init.headers?.['PAYMENT-SIGNATURE'] ? response : quote([requirement]);
  });
  t.after(() => {
    assert.deepEqual([fetchImpl, sim, sign].map((mock) => mock.mock.callCount()), [2, 2, 1]);
  });
  return { ...options, expectedPayTo: merchant, expectedAsset: proof.tokenSac, fetchImpl };
}

function paidResponse(body, status = 200) {
  return new Response(body, { status, headers: { 'PAYMENT-RESPONSE': encodePaymentResponseHeader(settle) } });
}

for (const [name, limit, size, status] of [
  ['custom byte ceiling', 4, 4, 503],
  ['default 1 MiB ceiling', undefined, 1_048_576, 200],
]) {
  test('exceeds ' + name + ' by one byte, cancels and retains settlement receipt', async (t) => {
    let bytesSent = 0;
    const cancel = t.mock.fn(() => new Promise(() => {}));
    const body = new ReadableStream({
      pull(controller) {
        const chunk = bytesSent === 0 ? new Uint8Array(size) : new Uint8Array(1);
        bytesSent += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel,
    }, { highWaterMark: 0 });
    const opts = paidFixture(t, paidResponse(body, status));
    await assert.rejects(payHttp402FromVault({ ...opts, maxBodyBytes: limit }), (error) => {
      assert.match(error.message, /stream failed.*maxBodyBytes/);
      assert.deepEqual(error.settle, settle);
      assert.strictEqual(error.receipt, error.settle);
      assert.equal(error.status, status);
      assert.equal(error.payer, proof.contractId);
      return true;
    });
    assert.equal(bytesSent, size + 1);
    assert.equal(cancel.mock.callCount(), 1);
    assert.equal(body.locked, false);
  });
}

test('exact byte ceiling accepts UTF-8 even when a code point spans chunks', async (t) => {
  const bytes = new TextEncoder().encode('é✓');
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.subarray(0, 1));
      controller.enqueue(bytes.subarray(1, 4));
      controller.enqueue(bytes.subarray(4));
      controller.close();
    },
  });
  const opts = paidFixture(t, paidResponse(body));
  const result = await payHttp402FromVault({ ...opts, expectedNetwork: null, maxBodyBytes: bytes.byteLength });
  assert.equal(result.body, 'é✓');
  assert.deepEqual(result.receipt, settle);
});

test('a response without a body is valid at a zero-byte ceiling', async (t) => {
  const opts = paidFixture(t, paidResponse(null, 204));
  const result = await payHttp402FromVault({ ...opts, maxBodyBytes: 0 });
  assert.equal(result.body, '');
  assert.equal(result.status, 204);
  assert.deepEqual(result.receipt, settle);
});
