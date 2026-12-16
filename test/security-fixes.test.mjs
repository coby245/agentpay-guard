// Regression tests for the 2026-12-16 security audit fixes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as StellarSdk from '@stellar/stellar-sdk';
import { isLocalRequest, readBody, invoiceRateLimited, MAX_BODY_BYTES } from '../src/server.mjs';
import { verifyPaymentRecord } from '../src/merchant.mjs';
import { planTask, parseTask } from '../src/agent-loop.mjs';
import { writeEnvKeys } from '../src/stellar.mjs';

const kp = (n) => StellarSdk.Keypair.fromRawEd25519Seed(Buffer.alloc(32, n)).publicKey();
const MERCHANT = kp(3);
const STRANGER = kp(4);
const AGENT = kp(5);
const CONTRACT = StellarSdk.Address.contract(Buffer.alloc(32, 1)).toString();
const OTHER_CONTRACT = StellarSdk.Address.contract(Buffer.alloc(32, 2)).toString();

// --- 1. Dashboard token only for truly-local requests ---------------------
const fakeReq = (remoteAddress, headers = {}) => ({
  socket: { remoteAddress },
  headers: { host: '127.0.0.1:4020', ...headers },
});

test('isLocalRequest: loopback socket + localhost host is local', () => {
  assert.equal(isLocalRequest(fakeReq('127.0.0.1')), true);
  assert.equal(isLocalRequest(fakeReq('::1', { host: 'localhost:4020' })), true);
  assert.equal(isLocalRequest(fakeReq('::ffff:127.0.0.1')), true);
});

test('isLocalRequest: LAN client with forged Host/Origin is NOT local (no token leak)', () => {
  assert.equal(isLocalRequest(fakeReq('192.168.1.50')), false);
  assert.equal(
    isLocalRequest(fakeReq('192.168.1.50', { origin: 'http://127.0.0.1:4020' })),
    false,
  );
  assert.equal(isLocalRequest(fakeReq('10.0.0.7', { host: 'localhost' })), false);
});

test('isLocalRequest: loopback with foreign Origin/Host is rejected (CSRF)', () => {
  assert.equal(isLocalRequest(fakeReq('127.0.0.1', { origin: 'http://evil.example' })), false);
  assert.equal(isLocalRequest(fakeReq('127.0.0.1', { host: 'evil.example' })), false);
});

// --- 8. Body size cap ------------------------------------------------------
test('readBody rejects bodies over the cap and invalid JSON', async () => {
  const big = (async function* () { yield Buffer.alloc(MAX_BODY_BYTES + 1); })();
  await assert.rejects(readBody(big), (e) => e.statusCode === 413);
  const bad = (async function* () { yield Buffer.from('{nope'); })();
  await assert.rejects(readBody(bad), (e) => e.statusCode === 400);
  const good = (async function* () { yield Buffer.from('{"a":1}'); })();
  assert.deepEqual(await readBody(good), { a: 1 });
});

test('invoice creation rate limit kicks in per IP', () => {
  const ip = '203.0.113.9';
  let limited = false;
  for (let i = 0; i < 31; i++) limited = invoiceRateLimited(ip);
  assert.equal(limited, true);
  assert.equal(invoiceRateLimited('203.0.113.10'), false);
});

// --- 2. Merchant redeem binding -------------------------------------------
const scvParam = (v) => ({ type: 'x', value: v.toXDR('base64') });
const addrParam = (a) => scvParam(StellarSdk.nativeToScVal(a, { type: 'address' }));
const symParam = (s) => scvParam(StellarSdk.nativeToScVal(s, { type: 'symbol' }));
const i128Param = (stroops) => scvParam(StellarSdk.nativeToScVal(stroops, { type: 'i128' }));
const bytesParam = () => scvParam(StellarSdk.nativeToScVal(Buffer.alloc(32, 7), { type: 'bytes' }));

const nowIso = new Date().toISOString();
const invoice = {
  memo: 'apg:abc123', destination: MERCHANT, priceXLM: 1.5, createdAt: nowIso,
};
const spendInvoiceOp = (over = {}) => ({
  type: 'invoke_host_function',
  source_account: AGENT,
  parameters: [
    addrParam(over.contractId || CONTRACT),
    symParam(over.method || 'spend_invoice'),
    bytesParam(),
    addrParam(over.merchant || MERCHANT),
    i128Param(over.stroops ?? 15_000_000n),
  ],
  asset_balance_changes: over.balanceChanges ?? [{
    type: 'transfer', asset_type: 'native',
    from: over.contractId || CONTRACT, to: MERCHANT, amount: '1.5000000',
  }],
});
const goodTx = { successful: true, source_account: AGENT, created_at: nowIso, memo: null };

test('redeem accepts a correctly bound spend_invoice payment', () => {
  const v = verifyPaymentRecord(
    { tx: goodTx, operations: [spendInvoiceOp()] }, invoice, AGENT, { contractId: CONTRACT });
  assert.equal(v.ok, true, v.errors.join('; '));
});

test('redeem rejects invocation of a different contract', () => {
  const v = verifyPaymentRecord(
    { tx: goodTx, operations: [spendInvoiceOp({ contractId: OTHER_CONTRACT })] },
    invoice, AGENT, { contractId: CONTRACT });
  assert.equal(v.ok, false);
  assert.match(v.errors.join(' '), /different contract/);
});

test('redeem rejects non-spend contract methods (dust invocation)', () => {
  const v = verifyPaymentRecord(
    { tx: goodTx, operations: [spendInvoiceOp({ method: 'register_invoice' })] },
    invoice, AGENT, { contractId: CONTRACT });
  assert.equal(v.ok, false);
});

test('redeem rejects underpayment, wrong merchant and missing balance movement', () => {
  const under = verifyPaymentRecord(
    { tx: goodTx, operations: [spendInvoiceOp({ stroops: 1n })] },
    invoice, AGENT, { contractId: CONTRACT });
  assert.equal(under.ok, false);
  const wrongMerchant = verifyPaymentRecord(
    { tx: goodTx, operations: [spendInvoiceOp({ merchant: STRANGER })] },
    invoice, AGENT, { contractId: CONTRACT });
  assert.equal(wrongMerchant.ok, false);
  const noMove = verifyPaymentRecord(
    { tx: goodTx, operations: [spendInvoiceOp({ balanceChanges: [] })] },
    invoice, AGENT, { contractId: CONTRACT });
  assert.equal(noMove.ok, false);
});

test('redeem rejects a transaction that predates the invoice', () => {
  const old = { ...goodTx, created_at: new Date(Date.now() - 86_400_000).toISOString() };
  const v = verifyPaymentRecord(
    { tx: old, operations: [spendInvoiceOp()] }, invoice, AGENT, { contractId: CONTRACT });
  assert.equal(v.ok, false);
  assert.match(v.errors.join(' '), /predates/);
});

test('redeem rejects contract payments when no contract is configured (fail closed)', () => {
  const v = verifyPaymentRecord({ tx: goodTx, operations: [spendInvoiceOp()] }, invoice, AGENT);
  assert.equal(v.ok, false);
});

// --- 6. Agent loop: no budget -> approval threshold applies ----------------
test('planTask: no budget + price above approval threshold -> needs-approval', () => {
  const plan = planTask(parseTask('Buy the signal'), { priceXLM: 8, destination: MERCHANT });
  assert.equal(plan.decision, 'needs-approval');
});

test('planTask: no budget + small price still pays; stated budget authorizes', () => {
  assert.equal(
    planTask(parseTask('Buy the signal'), { priceXLM: 1.5, destination: MERCHANT }).decision,
    'pay');
  assert.equal(
    planTask(parseTask('Buy the signal, budget max 10 XLM'), { priceXLM: 8, destination: MERCHANT }).decision,
    'pay');
});

// --- 3. .env writing preserves unknown keys and forces mode 0600 ----------
test('writeEnvKeys preserves ISSUER_SECRET', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apg-env-'));
  const envPath = path.join(dir, '.env');
  fs.writeFileSync(envPath, '# comment\nISSUER_SECRET=keepme\nAGENT_SECRET=old\n', { mode: 0o644 });
  writeEnvKeys(envPath, { AGENT_SECRET: 'new', OWNER_PUBLIC: 'GABC' });
  const text = fs.readFileSync(envPath, 'utf8');
  assert.match(text, /ISSUER_SECRET=keepme/);
  assert.match(text, /AGENT_SECRET=new/);
  assert.match(text, /OWNER_PUBLIC=GABC/);
  assert.match(text, /# comment/);
  await t.test('sets POSIX mode 0600', {
    skip: process.platform === 'win32' && 'Windows ACLs do not expose POSIX owner/group permissions',
  }, () => {
    assert.equal(fs.statSync(envPath).mode & 0o777, 0o600);
  });
});

// --- 4+5. Store: fail closed, atomic reserve, single claim -----------------
test('store fails closed on corrupt state and reserves atomically', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apg-store-'));
  process.env.AGENTPAY_DATA_DIR = dir;
  const { store } = await import(`../src/store.mjs?case=${Date.now()}`);

  // Reserve: two 20 XLM reservations against a 25 cap — only the first wins.
  assert.equal(store.reserveSpend(20, 25).ok, true);
  assert.equal(store.reserveSpend(20, 25).ok, false);
  assert.equal(store.spentToday(), 20);
  store.releaseSpend(20);
  assert.equal(store.spentToday(), 0);

  // Pending claim: exactly one winner.
  store.savePending([{ id: 'p1', amountXLM: 8 }]);
  assert.equal(store.claimPending('p1')?.id, 'p1');
  assert.equal(store.claimPending('p1'), null);

  // Corrupt state file: refuse (throw) instead of resetting the cap.
  fs.writeFileSync(path.join(dir, 'state.json'), '{corrupt');
  assert.throws(() => store.spentToday(), /fail closed/);
  assert.throws(() => store.reserveSpend(1, 25), /fail closed/);
  fs.writeFileSync(path.join(dir, 'invoices.json'), '[]');
  assert.throws(() => store.invoices(), /fail closed/);
});
