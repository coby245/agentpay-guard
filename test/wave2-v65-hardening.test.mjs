import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as StellarSdk from '@stellar/stellar-sdk';
import { createCallTool } from '../mcp/server.mjs';
import { computePurchaseCommitment, premiumSignalCommitment } from '../sdk/purchase-commitment.mjs';

test('CRLF .env and .env.owner preserve configured keys and never overwrite an existing owner file', async (t) => {
  const prevCwd = process.cwd();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apg-crlf-env-'));
  t.after(() => {
    process.chdir(prevCwd);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const owner = StellarSdk.Keypair.random();
  const agent = StellarSdk.Keypair.random();
  const merchant = StellarSdk.Keypair.random();

  // 1) Valid CRLF .env + CRLF .env.owner preserves exact owner secret and port
  const envText = [
    `OWNER_PUBLIC=${owner.publicKey()}`,
    `AGENT_SECRET=${agent.secret()}`,
    `MERCHANT_SECRET=${merchant.secret()}`,
    'PORT=4049',
    '',
  ].join('\r\n');
  const ownerText = `OWNER_SECRET=${owner.secret()}\r\n`;
  fs.writeFileSync(path.join(dir, '.env'), envText, 'utf8');
  fs.writeFileSync(path.join(dir, '.env.owner'), ownerText, 'utf8');

  process.chdir(dir);
  const stellarUrl = new URL('../src/stellar.mjs', import.meta.url);
  stellarUrl.searchParams.set('case', 'crlf-1');
  const mod = await import(stellarUrl);
  t.mock.method(mod.horizon, 'loadAccount', async () => ({}));

  const loaded = await mod.loadWallets({ includeOwner: true });
  assert.equal(loaded.port, 4049);
  assert.equal(loaded.ownerPublic, owner.publicKey());
  assert.equal(loaded.owner.publicKey(), owner.publicKey());
  assert.equal(loaded.agent.publicKey(), agent.publicKey());
  assert.equal(loaded.merchant.publicKey(), merchant.publicKey());
  assert.equal(fs.readFileSync(path.join(dir, '.env.owner'), 'utf8'), ownerText);

  // 2) Corrupt non-empty .env.owner fails closed rather than overwriting the file
  const corruptOwner = '# existing file without valid key line\r\nBROKEN_LINE\r\n';
  fs.writeFileSync(path.join(dir, '.env.owner'), corruptOwner, 'utf8');
  await assert.rejects(mod.loadWallets({ includeOwner: true }), /refusing to overwrite existing owner key file/);
  assert.equal(fs.readFileSync(path.join(dir, '.env.owner'), 'utf8'), corruptOwner);

  // 3) Unedited CRLF .env.example template fails before network without modifying .env
  const tpl = fs.readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
  fs.writeFileSync(path.join(dir, '.env'), tpl, 'utf8');
  await assert.rejects(mod.loadWallets(), /invalid template placeholder/i);
  assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8'), tpl);
});

test('UTC midnight rollover never lets a prior-day releaseSpend debit the new UTC day cap', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apg-midnight-store-'));
  const prevData = process.env.AGENTPAY_DATA_DIR;
  process.env.AGENTPAY_DATA_DIR = dir;
  t.after(() => {
    if (prevData === undefined) delete process.env.AGENTPAY_DATA_DIR;
    else process.env.AGENTPAY_DATA_DIR = prevData;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-16T23:59:59.500Z') });
  const storeUrl = new URL('../src/store.mjs', import.meta.url);
  storeUrl.searchParams.set('case', 'midnight-rollover');
  const { store } = await import(storeUrl);

  const day1 = store.reserveSpend('0.0000001', '0.0000001');
  assert.equal(day1.ok, true);
  assert.equal(day1.reservedDate, '2026-12-16');

  // Advance across UTC midnight to Day 2
  t.mock.timers.setTime(Date.parse('2026-12-17T00:00:00.500Z'));
  const day2First = store.reserveSpend('0.0000001', '0.0000001');
  assert.equal(day2First.ok, true);
  assert.equal(store.spentToday(), 0.0000001);

  // Late failure of Day 1's in-flight payment releases its reservation on Day 2
  store.releaseSpend('0.0000001');
  assert.equal(store.spentToday(), 0.0000001);

  // Day 2's 1-stroop cap remains full: a second Day 2 spend is strictly blocked
  const day2Second = store.reserveSpend('0.0000001', '0.0000001');
  assert.equal(day2Second.ok, false);
});

test('MCP guarded_fetch salvages checkout receipt from truncated, oversized-padded, and timed-out 503 streams', async () => {
  const merchant = StellarSdk.StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 7));
  const asset = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 8));
  const contractId = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 9));
  const agent = StellarSdk.StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 10));
  const origin = 'http://127.0.0.1:43210';
  const commitment = premiumSignalCommitment({
    origin, merchant, asset, expiryLedger: 7_000_000, amountBoundStroops: '20000000', query: 'tier=basic',
  });
  const purposeHashHex = computePurchaseCommitment(commitment);
  const evidence = {
    invoiceId: 'order-salvage-503',
    txHash: 'ab'.repeat(32),
    refund: { status: 'refunded', txHash: 'cd'.repeat(32) },
  };
  const fullJson = JSON.stringify({ error: 'Order unavailable after payment', ...evidence });

  for (const mode of ['truncated', 'oversized-padded', 'stalled-timeout']) {
    const callTool = createCallTool({
      localCheckoutUrl: `${origin}/checkout`,
      loadDeploymentImpl: () => ({ contractId, agent }),
      readMandateImpl: async () => ({
        merchant, purposeHashHex, expiryLedger: 7_000_000, latestLedger: 6_999_900,
        revoked: false, maxAmount: 20, spent: 0, remaining: 20,
      }),
      fetchImpl: async (url) => {
        if (String(url).startsWith(`${origin}/api/merchant/data`)) {
          return Response.json({ priceXLM: 1.5 }, { status: 402 });
        }
        if (mode === 'truncated') {
          return new Response(fullJson.slice(0, -1), { status: 503 });
        }
        if (mode === 'oversized-padded') {
          return new Response(fullJson.padEnd(65_537, ' '), { status: 503 });
        }
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(fullJson.slice(0, -1)));
          },
        }), { status: 503 });
      },
    });
    const out = await callTool('guarded_fetch', {
      url: `${origin}/api/merchant/data?tier=basic`,
      maxAmount: 2,
      purpose: 'premium-market-signal',
      mandateId: 'ef'.repeat(32),
      commitment,
      timeoutMs: mode === 'stalled-timeout' ? 250 : 3_000,
    });
    assert.equal(out.decision, 'reject', mode);
    assert.equal(out.paymentUncertain, true, mode);
    assert.deepEqual(out.receipt, evidence, mode);
  }
});
