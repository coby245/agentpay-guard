import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import * as sdk from '@stellar/stellar-sdk';

const dir = mkdtempSync(join(tmpdir(), 'agentpay-refund-'));
process.env.AGENTPAY_DATA_DIR = dir;
after(() => rmSync(dir, { recursive: true, force: true }));
const {
  createInvoice,
  redeemInvoice,
  getInvoice,
  reconcileExpiredOrders,
  inspectReceipt,
  markDeliveryTransmitted,
} = await import('../src/merchant.mjs');
const { store } = await import('../src/store.mjs');
const { processRefund, bindPayment, resolveRefundWithEvidence, reconcileRefunds } = await import('../src/refunds.mjs');
const { buyData } = await import('../src/agent.mjs');
const { runAgentTask } = await import('../src/agent-loop.mjs');
const merchant = sdk.Keypair.random();
const payer = sdk.Keypair.random().publicKey();
const contractId = sdk.Asset.native().contractId(sdk.Networks.TESTNET);
const refundHash = 'a'.repeat(64);

function checkout(vault = null) {
  const invoice = createInvoice(merchant.publicKey());
  const hash = randomBytes(32).toString('hex');
  bindPayment(invoice.id, hash, payer, vault);
  const tx = { successful: true, source_account: payer, created_at: invoice.createdAt, memo: invoice.memo, hash };
  const op = { type: 'payment', asset_type: 'native', amount: '1.5000000', to: invoice.destination, source_account: payer };
  const lookup = async () => ({ tx, operations: [op] });
  const redeem = options => redeemInvoice(invoice.id, hash, payer, { merchant, lookup, ...options });
  return { invoice, hash, tx, op, redeem, lookup };
}

test('late verification after expiry triggers one automatic refund without releasing data', async () => {
  const { invoice, redeem, lookup } = checkout();
  await redeem({ lookup: async () => { throw new Error('network timeout'); } });
  const all = store.invoices();
  all[invoice.id].expiresAt = new Date(0).toISOString();
  store.saveInvoices(all);
  let calls = 0;
  const nativeRefund = async ({ beforeSubmit }) => {
    calls++;
    beforeSubmit(refundHash);
    return { successful: true, hash: refundHash };
  };
  const options = { lookup, refundDeps: { nativeRefund } };
  await reconcileExpiredOrders(merchant, options);
  await reconcileExpiredOrders(merchant, options);
  assert.equal(calls, 1);
  assert.equal(getInvoice(invoice.id).refund.status, 'refunded');
  assert.equal(getInvoice(invoice.id).delivery, 'unavailable');
});

test('unverified payments and successful deliveries never refund', async () => {
  const { invoice, redeem, tx } = checkout();
  assert.equal((await redeem({ lookup: async () => { throw new Error('offline'); } })).status, 404);
  tx.successful = false;
  assert.equal((await redeem()).status, 402);
  tx.successful = true;
  assert.equal((await redeem()).status, 200);
  assert.equal((await redeem()).status, 409);
  assert.equal(getInvoice(invoice.id).refund, undefined);
});

test('native refund goes to the payer once, even with a concurrent retry and a lost response', async () => {
  const { invoice, redeem } = checkout();
  let calls = 0;
  const nativeRefund = async ({ beforeSubmit, destination, amountXLM }) => {
    calls++;
    assert.equal(destination, payer);
    assert.equal(amountXLM, 1.5);
    beforeSubmit(refundHash);
    throw new Error('lost submission response');
  };
  const options = { productFile: join(dir, 'missing.json'), refundDeps: { nativeRefund } };
  const [first, second] = await Promise.all([redeem(options), redeem(options)]);
  assert.equal(first.body.refund.status, 'pending');
  assert.equal(second.status, 409);
  const restarted = await import('../src/refunds.mjs?restart');
  const result = await restarted.processRefund(invoice.id, merchant, {
    nativeRefund, lookup: async () => ({ tx: { hash: refundHash, successful: true } }),
  });
  assert.equal(result.status, 'refunded');
  assert.equal((await redeem(options)).body.refund.status, 'refunded');
  assert.equal(calls, 1);
});

test('a vault refund requires the paid invoice ID and preserves the original receipt', async () => {
  const invoiceId = '07'.repeat(32);
  const { invoice, op, redeem, hash } = checkout({ contractId, invoiceId });
  const param = (value, type) => ({ value: sdk.nativeToScVal(value, { type }).toXDR('base64') });
  op.type = 'invoke_host_function';
  op.parameters = [param(contractId, 'address'), param('spend_invoice', 'symbol'),
    param(Buffer.alloc(32), 'bytes'), param(merchant.publicKey(), 'address'), param(15000000n, 'i128')];
  op.asset_balance_changes = [{ type: 'transfer', asset_type: 'native', amount: '1.5000000',
    from: contractId, to: merchant.publicKey() }];
  let calls = 0;
  const vaultRefund = async (vault, signer, id) => {
    calls++;
    assert.deepEqual([vault, signer, id], [contractId, merchant, invoiceId]);
    return { confirmed: true, txHash: refundHash };
  };
  const options = { contractId, productFile: join(dir, 'missing.json'), refundDeps: { vaultRefund } };
  assert.equal((await redeem(options)).status, 402);
  assert.equal(calls, 0);
  op.parameters[2] = param(Buffer.alloc(32, 7), 'bytes');
  const response = await redeem(options);
  assert.equal(response.body.refund.status, 'refunded');
  assert.equal(response.body.txHash, hash);
  await processRefund(invoice.id, merchant, { vaultRefund });
  assert.equal(calls, 1);
});

test('agent keeps payment evidence and distinguishes refund, verification failure and uncertain submission', async () => {
  for (const receipt of [{ status: 404, error: 'unverified' }, { error: 'missing' },
    { status: 503, refund: { status: 'refunded' } }, null]) {
    const result = await runAgentTask({
      taskText: 'Buy XLM market signal, budget max 3 XLM',
      fetchQuote: async () => ({ status: 402, invoice: { priceXLM: 1.5, destination: merchant.publicKey() } }),
      contractSpend: async () => ({ ok: !!receipt, txHash: refundHash, error: 'NOT_FOUND' }),
      redeem: async () => receipt,
    });
    assert.equal(result.ok, false);
    assert.equal(result.txHash, refundHash);
    assert.deepEqual(result.refund, receipt?.refund);
  }
});

test('pre-submit bindPayment window and receipt recovery prevent lost orders and double payment on retry', async () => {
  const localAgent = sdk.Keypair.random();
  const localMerchant = sdk.Keypair.random();
  const submittedHash = randomBytes(32).toString('hex');
  let payAttempts = 0;

  // 1) Broadcast timeout after beforeSubmit: payment stays bound on disk as uncertain (202)
  const firstRun = await buyData({
    agent: localAgent,
    merchant: localMerchant,
    payImpl: async ({ beforeSubmit }) => {
      payAttempts++;
      beforeSubmit(submittedHash, { maxTime: Math.ceil(Date.now() / 1000) + 60 });
      throw new Error('socket hang up after broadcast');
    },
  });
  assert.equal(firstRun.status, 202);
  assert.equal(payAttempts, 1);
  assert.equal(firstRun.body.invoice.payment.txHash, submittedHash);
  assert.equal(firstRun.body.invoice.payment.state, 'submitted');

  // 2) Re-running buyData reuses the existing receipt, verifies on Horizon, and delivers without paying twice!
  const lookup = async (h) => {
    assert.equal(h, submittedHash);
    return {
      tx: {
        hash: submittedHash,
        successful: true,
        source_account: localAgent.publicKey(),
        created_at: firstRun.body.invoice.createdAt,
        memo: firstRun.body.invoice.memo,
      },
      operations: [{
        type: 'payment',
        asset_type: 'native',
        amount: '1.5000000',
        to: localMerchant.publicKey(),
        source_account: localAgent.publicKey(),
      }],
    };
  };
  const secondRun = await buyData({
    agent: localAgent,
    merchant: localMerchant,
    lookup,
    payImpl: async () => {
      payAttempts++;
      throw new Error('must not sign a second payment');
    },
  });
  assert.equal(secondRun.status, 200);
  assert.equal(secondRun.body.reusedReceipt, true);
  assert.equal(payAttempts, 1);
  assert.equal(secondRun.body.merchant.deliveryStage, 'recovered_via_receipt');
  assert.ok(secondRun.body.merchant.data?.signal);
});

test('response_prepared vs transmitted: dropped connection after server release recovers payload via receipt', async () => {
  const { invoice, redeem, hash } = checkout();
  const r1 = await redeem();
  assert.equal(r1.status, 200);
  assert.equal(getInvoice(invoice.id).delivery, 'released');
  assert.equal(getInvoice(invoice.id).deliveryStage, 'response_prepared');

  // Client dropped before stream ended -> inspectReceipt recovers the exact released payload without prematurely burning response_prepared
  const recovered = await inspectReceipt({ txHash: hash, payer, merchant });
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.recovered, true);
  assert.equal(recovered.body.deliveryStage, 'response_prepared');
  assert.deepEqual(recovered.body.data, r1.body.data);

  // Different payer is refused
  const stranger = sdk.Keypair.random().publicKey();
  const denied = await inspectReceipt({ txHash: hash, payer: stranger, merchant });
  assert.equal(denied.status, 403);

  // Normal HTTP stream finish marks transmitted
  markDeliveryTransmitted(invoice.id, 'transmitted');
  assert.equal(getInvoice(invoice.id).deliveryStage, 'transmitted');
});

test('runAgentTask with existingReceipt or missing txHash never double-charges', async () => {
  let quoteCalls = 0;
  let spendCalls = 0;
  const recovered = await runAgentTask({
    taskText: 'Buy XLM market signal, budget max 3 XLM',
    existingReceipt: { invoiceId: 'inv-prev', txHash: 'b'.repeat(64) },
    checkReceipt: async () => ({ status: 200, txHash: 'b'.repeat(64), invoiceId: 'inv-prev', data: { signal: 'BULLISH', confidence: 0.8 } }),
    fetchQuote: async () => { quoteCalls++; return { status: 402 }; },
    contractSpend: async () => { spendCalls++; return { ok: true, txHash: 'c'.repeat(64) }; },
  });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.reusedReceipt, true);
  assert.equal(quoteCalls, 0);
  assert.equal(spendCalls, 0);

  // Missing txHash when redeem is required stops immediately
  let redeemCalls = 0;
  const missing = await runAgentTask({
    taskText: 'Buy XLM market signal, budget max 3 XLM',
    fetchQuote: async () => ({ status: 402, invoice: { id: 'inv-2', priceXLM: 1.5, destination: merchant.publicKey() } }),
    contractSpend: async () => ({ ok: true, txHash: '' }),
    redeem: async () => { redeemCalls++; return { data: {} }; },
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.missingReceipt, true);
  assert.equal(redeemCalls, 0);
});

test('native refund with failed or expired-unsubmitted hash escalates to manual_review and resolves only with Horizon evidence', async () => {
  // Case A: prepared native refund hash expired unsubmitted (404 past maxTime)
  const { invoice, redeem, hash: originalPayHash } = checkout();
  const deadRefundHash = randomBytes(32).toString('hex');
  const pastMaxTime = Math.floor(Date.now() / 1000) - 600;
  await redeem({
    productFile: join(dir, 'missing.json'),
    refundDeps: {
      nativeRefund: async ({ beforeSubmit }) => {
        beforeSubmit(deadRefundHash, { maxTime: pastMaxTime });
        throw new Error('process crashed before packet left NIC');
      },
    },
  });
  assert.equal(getInvoice(invoice.id).refund.status, 'pending');

  const notFound404 = Object.assign(new Error('Not Found'), { response: { status: 404 } });
  const escalated = await processRefund(invoice.id, merchant, {
    lookup: async () => { throw notFound404; },
  });
  assert.equal(escalated.status, 'manual_review');
  assert.equal(escalated.attemptedTxHash, deadRefundHash);
  assert.equal(escalated.errorCode, 'TX_EXPIRED_UNSUBMITTED');

  // Cannot resolve using the original payment hash or an underpaid/wrong-sender tx
  await assert.rejects(
    resolveRefundWithEvidence(invoice.id, originalPayHash, merchant.publicKey()),
    /cannot be the original payment/,
  );
  const manualHash = randomBytes(32).toString('hex');
  await assert.rejects(
    resolveRefundWithEvidence(invoice.id, manualHash, merchant.publicKey(), {
      lookup: async () => ({
        tx: { hash: manualHash, successful: true, source_account: payer, created_at: new Date().toISOString() },
        operations: [{ type: 'payment', asset_type: 'native', from: payer, to: payer, amount: '1.5000000' }],
      }),
    }),
    /does not transfer at least the invoice amount(?: net)? from merchant/,
  );

  // Valid manual refund verified on Horizon closes the manual_review order
  const resolved = await resolveRefundWithEvidence(invoice.id, manualHash, merchant.publicKey(), {
    note: 'Out-of-band refund after sequence expiry',
    lookup: async () => ({
      tx: { hash: manualHash, successful: true, source_account: merchant.publicKey(), created_at: new Date().toISOString() },
      operations: [{
        type: 'payment',
        asset_type: 'native',
        from: merchant.publicKey(),
        to: payer,
        amount: '1.5000000',
      }],
    }),
  });
  assert.equal(resolved.status, 'refunded');
  assert.equal(resolved.resolution, 'manual');
  assert.equal(resolved.txHash, manualHash);
});

test('vault refund classifies legacy unsupported contract vs low seller balance', async () => {
  const invoiceId = '09'.repeat(32);
  const { invoice, op, redeem } = checkout({ contractId, invoiceId });
  const param = (value, type) => ({ value: sdk.nativeToScVal(value, { type }).toXDR('base64') });
  op.type = 'invoke_host_function';
  op.parameters = [
    param(contractId, 'address'),
    param('spend_invoice', 'symbol'),
    param(Buffer.alloc(32, 9), 'bytes'),
    param(merchant.publicKey(), 'address'),
    param(15000000n, 'i128'),
  ];
  op.asset_balance_changes = [{
    type: 'transfer',
    asset_type: 'native',
    amount: '1.5000000',
    from: contractId,
    to: merchant.publicKey(),
  }];

  // 1) Low merchant balance stays pending with explicit reason so topping up auto-heals
  const lowFundsErr = Object.assign(new Error('Merchant account lacks sufficient balance'), {
    code: 'MERCHANT_INSUFFICIENT_FUNDS',
  });
  const r1 = await redeem({
    contractId,
    productFile: join(dir, 'missing.json'),
    refundDeps: { vaultRefund: async () => { throw lowFundsErr; } },
  });
  assert.equal(r1.body.refund.status, 'pending');
  assert.equal(r1.body.refund.errorCode, 'MERCHANT_INSUFFICIENT_FUNDS');
  assert.match(r1.body.refund.reason, /lacks sufficient balance/i);

  // 2) Legacy v4 contract without refund_invoice escalates immediately to manual_review
  const legacyErr = Object.assign(new Error('Vault contract predates refund_invoice support'), {
    code: 'UNSUPPORTED_VAULT_VERSION',
  });
  const r2 = await processRefund(invoice.id, merchant, {
    vaultRefund: async () => { throw legacyErr; },
  });
  assert.equal(r2.status, 'manual_review');
  assert.equal(r2.errorCode, 'UNSUPPORTED_VAULT_VERSION');
});

test('real child-process restart reconciles parallel multi-order states without loss or duplicate refunds', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  const childDir = mkdtempSync(join(tmpdir(), 'agentpay-multiprocess-'));
  const repoRoot = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

  try {
    // Process 1: create 6 orders in parallel across mixed states and exit abruptly
    const phase1Script = `
      import * as sdk from '@stellar/stellar-sdk';
      import { randomBytes } from 'node:crypto';
      import { createInvoice, redeemInvoice } from './src/merchant.mjs';
      import { bindPayment } from './src/refunds.mjs';
      import { store } from './src/store.mjs';

      const merchant = sdk.Keypair.fromRawEd25519Seed(Buffer.alloc(32, 11));
      const payer = sdk.Keypair.fromRawEd25519Seed(Buffer.alloc(32, 12)).publicKey();
      const orders = Array.from({ length: 6 }, () => {
        const inv = createInvoice(merchant.publicKey());
        const hash = randomBytes(32).toString('hex');
        bindPayment(inv.id, hash, payer, null, {
          state: 'submitted',
          maxTime: Math.floor(Date.now() / 1000) - 300,
        });
        return { inv, hash };
      });

      const okLookup = ({ inv, hash }) => async () => ({
        tx: { hash, successful: true, source_account: payer, created_at: inv.createdAt, memo: inv.memo },
        operations: [{ type: 'payment', asset_type: 'native', amount: '1.5000000', to: inv.destination, source_account: payer }],
      });

      // Run 4 concurrent redemptions (2 delivered, 2 unavailable whose refund response gets lost mid-flight)
      const lostRefundHashes = [randomBytes(32).toString('hex'), randomBytes(32).toString('hex')];
      await Promise.all([
        redeemInvoice(orders[0].inv.id, orders[0].hash, payer, { merchant, lookup: okLookup(orders[0]) }),
        redeemInvoice(orders[1].inv.id, orders[1].hash, payer, { merchant, lookup: okLookup(orders[1]) }),
        redeemInvoice(orders[2].inv.id, orders[2].hash, payer, {
          merchant,
          lookup: okLookup(orders[2]),
          productFile: './nonexistent-signal.json',
          refundDeps: { nativeRefund: async ({ beforeSubmit }) => { beforeSubmit(lostRefundHashes[0]); throw new Error('crash mid-refund'); } },
        }),
        redeemInvoice(orders[3].inv.id, orders[3].hash, payer, {
          merchant,
          lookup: okLookup(orders[3]),
          productFile: './nonexistent-signal.json',
          refundDeps: { nativeRefund: async ({ beforeSubmit }) => { beforeSubmit(lostRefundHashes[1]); throw new Error('crash mid-refund'); } },
        }),
      ]);

      // Orders 4 and 5 simulate crash right after pre-submit bindPayment, now expired:
      // Order 4 settled on-chain late; Order 5 never reached Horizon (404 past maxTime).
      const all = store.invoices();
      all[orders[4].inv.id].expiresAt = new Date(0).toISOString();
      all[orders[5].inv.id].expiresAt = new Date(0).toISOString();
      store.saveInvoices(all);

      console.log(JSON.stringify({ ids: orders.map(o => o.inv.id), hashes: orders.map(o => o.hash), lostRefundHashes }));
    `;

    const p1 = await execFileAsync(process.execPath, ['--input-type=module', '-e', phase1Script], {
      cwd: repoRoot,
      env: { ...process.env, AGENTPAY_DATA_DIR: childDir },
    });
    const meta = JSON.parse(p1.stdout.trim());

    // Process 2 (fresh OS process restart!): run startup reconciliation across all 6 orders
    const phase2Script = `
      import * as sdk from '@stellar/stellar-sdk';
      import { randomBytes } from 'node:crypto';
      import { reconcileExpiredOrders, getInvoice } from './src/merchant.mjs';
      import { reconcileRefunds } from './src/refunds.mjs';

      const meta = ${JSON.stringify(meta)};
      const merchant = sdk.Keypair.fromRawEd25519Seed(Buffer.alloc(32, 11));
      const payer = sdk.Keypair.fromRawEd25519Seed(Buffer.alloc(32, 12)).publicKey();
      let newRefundSigns = 0;
      const lateRefundHash = randomBytes(32).toString('hex');

      const lookup = async (h) => {
        if (meta.lostRefundHashes.includes(h)) {
          return { tx: { hash: h, successful: true } };
        }
        if (h === meta.hashes[4]) {
          const inv = getInvoice(meta.ids[4]);
          return {
            tx: { hash: h, successful: true, source_account: payer, created_at: inv.createdAt, memo: inv.memo },
            operations: [{ type: 'payment', asset_type: 'native', amount: '1.5000000', to: inv.destination, source_account: payer }],
          };
        }
        const err = new Error('Not Found');
        err.response = { status: 404 };
        throw err;
      };
      const nativeRefund = async ({ beforeSubmit }) => {
        newRefundSigns++;
        beforeSubmit(lateRefundHash);
        return { successful: true, hash: lateRefundHash };
      };

      await reconcileRefunds(merchant, { lookup, nativeRefund });
      await reconcileExpiredOrders(merchant, { lookup, refundDeps: { lookup, nativeRefund } });
      // Second reconciliation tick must be completely idempotent (0 extra signatures)
      await reconcileRefunds(merchant, { lookup, nativeRefund });
      await reconcileExpiredOrders(merchant, { lookup, refundDeps: { lookup, nativeRefund } });

      const states = meta.ids.map((id) => {
        const inv = getInvoice(id);
        return { delivery: inv.delivery, refund: inv.refund?.status || null, terminal: inv.payment?.terminalFailure || null };
      });
      console.log(JSON.stringify({ newRefundSigns, states }));
    `;

    const p2 = await execFileAsync(process.execPath, ['--input-type=module', '-e', phase2Script], {
      cwd: repoRoot,
      env: { ...process.env, AGENTPAY_DATA_DIR: childDir },
    });
    const out = JSON.parse(p2.stdout.trim());
    assert.equal(out.newRefundSigns, 1); // Only order 4 needed a fresh refund signature; orders 2 & 3 recovered via lookup!
    assert.deepEqual(out.states, [
      { delivery: 'released', refund: null, terminal: null },
      { delivery: 'released', refund: null, terminal: null },
      { delivery: 'unavailable', refund: 'refunded', terminal: null },
      { delivery: 'unavailable', refund: 'refunded', terminal: null },
      { delivery: 'unavailable', refund: 'refunded', terminal: null },
      { delivery: 'unpaid_expired', refund: null, terminal: 'expired_unsubmitted' },
    ]);
  } finally {
    rmSync(childDir, { recursive: true, force: true });
  }
});

test('round-2 adversarial regressions: wash refund net-0, hash retention past 24h, confirmed 404 resilience, and SAC #10 classification', async () => {
  const { classifyVaultRefundError, toStroops } = await import('../src/contract.mjs');

  // 1) SAC #10 BalanceError vs legacy missing function
  assert.equal(classifyVaultRefundError('HostError: Error(Contract, #10)', 'refund_invoice').code, 'MERCHANT_INSUFFICIENT_FUNDS');
  assert.equal(classifyVaultRefundError('HostError: Error(Context, InvalidAction)', 'refund_invoice').code, 'CONTRACT_REJECTED');
  assert.equal(classifyVaultRefundError('HostError: Error(WasmVm, MissingValue)', 'is_refunded').code, 'UNSUPPORTED_VAULT_VERSION');
  assert.equal(toStroops('900719925.4740993'), 9007199254740993n);

  // 2) Zero-net wash transaction (merchant->payer 1.5 XLM + payer->merchant 1.5 XLM) is rejected by manual resolution
  const { invoice, redeem } = checkout();
  await redeem({
    productFile: join(dir, 'missing.json'),
    refundDeps: { nativeRefund: async () => { throw new Error('offline'); } },
  });
  const washHash = randomBytes(32).toString('hex');
  await assert.rejects(
    resolveRefundWithEvidence(invoice.id, washHash, merchant.publicKey(), {
      lookup: async () => ({
        tx: { hash: washHash, successful: true, source_account: merchant.publicKey(), created_at: new Date().toISOString() },
        operations: [
          { type: 'payment', asset_type: 'native', from: merchant.publicKey(), to: payer, amount: '1.5000000' },
          { type: 'payment', asset_type: 'native', from: payer, to: merchant.publicKey(), amount: '1.5000000' },
        ],
      }),
    }),
    (err) => err.statusCode === 402,
  );

  // 3) Transient Horizon lookup error returns 503 (distinguished from 404 Not Found)
  await assert.rejects(
    resolveRefundWithEvidence(invoice.id, washHash, merchant.publicKey(), {
      lookup: async () => { throw new Error('Horizon gateway timeout'); },
    }),
    (err) => err.statusCode === 503,
  );

  // 4) Confirmed payment experiencing prolonged Horizon 404 past expiry is NOT closed as expired_unsubmitted
  const cOrder = createInvoice(merchant.publicKey());
  const cHash = randomBytes(32).toString('hex');
  bindPayment(cOrder.id, cHash, payer, null, { state: 'confirmed', maxTime: Math.floor(Date.now() / 1000) - 600 });
  const map = store.invoices();
  map[cOrder.id].expiresAt = new Date(0).toISOString();
  store.saveInvoices(map);
  const err404 = Object.assign(new Error('Not Found'), { response: { status: 404 } });
  await reconcileExpiredOrders(merchant, { lookup: async () => { throw err404; } });
  assert.equal(getInvoice(cOrder.id).payment.terminalFailure, undefined);

  // When Horizon later indexes the confirmed payment, reconciliation refunds it automatically!
  const cRefundHash = randomBytes(32).toString('hex');
  await reconcileExpiredOrders(merchant, {
    lookup: async () => ({
      tx: { hash: cHash, successful: true, source_account: payer, created_at: cOrder.createdAt, memo: cOrder.memo },
      operations: [{ type: 'payment', asset_type: 'native', amount: '1.5000000', to: merchant.publicKey(), source_account: payer }],
    }),
    refundDeps: {
      nativeRefund: async ({ beforeSubmit }) => {
        beforeSubmit(cRefundHash);
        return { successful: true, hash: cRefundHash };
      },
    },
  });
  assert.equal(getInvoice(cOrder.id).refund.status, 'refunded');

  // 5) Even after cOrder ages past 24h and is pruned, cRefundHash cannot be reused on another order
  const map2 = store.invoices();
  map2[cOrder.id].redeemedAt = new Date(Date.now() - 26 * 3600_000).toISOString();
  store.saveInvoices(map2);
  createInvoice(merchant.publicKey()); // triggers pruneInvoices -> deletes cOrder
  assert.equal(getInvoice(cOrder.id), null);
  await assert.rejects(
    resolveRefundWithEvidence(invoice.id, cRefundHash, merchant.publicKey(), {
      lookup: async () => ({
        tx: { hash: cRefundHash, successful: true, source_account: merchant.publicKey(), created_at: new Date().toISOString() },
        operations: [{ type: 'payment', asset_type: 'native', from: merchant.publicKey(), to: payer, amount: '1.5000000' }],
      }),
    }),
    (err) => err.statusCode === 409,
  );
});

test('HTTP checkout resilience: repeated socket drops, concurrent requests before beforeSubmit, and mid-flight retry converge to 1 payment', async () => {
  const localAgent = sdk.Keypair.random();
  const localMerchant = sdk.Keypair.random();
  let payCalls = 0;
  const settled = new Map();

  // 1) Simulate deferred HTTP transmission (deferTransmitMark: true) where BOTH initial AND first recovery socket drop before res.finish!
  const firstHash = randomBytes(32).toString('hex');
  const payImpl = async ({ beforeSubmit }) => {
    payCalls++;
    beforeSubmit(firstHash, { maxTime: Math.ceil(Date.now() / 1000) + 60 });
    const inv = Object.values(store.invoices()).find((o) => o.payment?.txHash === firstHash);
    settled.set(firstHash, {
      tx: { hash: firstHash, successful: true, source_account: localAgent.publicKey(), created_at: inv.createdAt, memo: inv.memo },
      operations: [{ type: 'payment', asset_type: 'native', amount: '1.5000000', to: localMerchant.publicKey(), source_account: localAgent.publicKey() }],
    });
    return { hash: firstHash };
  };
  const lookup = async (h) => {
    if (!settled.has(h)) throw Object.assign(new Error('Not Found'), { response: { status: 404 } });
    return settled.get(h);
  };

  // Attempt 1: server prepares response, socket drops before res.finish (deferTransmitMark: true)
  const a1 = await buyData({ agent: localAgent, merchant: localMerchant, deferTransmitMark: true, payImpl, lookup });
  assert.equal(a1.status, 200);
  assert.equal(getInvoice(a1.body.invoice.id).deliveryStage, 'response_prepared');

  // Attempt 2: recovery response prepared, socket drops AGAIN before res.finish!
  const a2 = await buyData({ agent: localAgent, merchant: localMerchant, deferTransmitMark: true, payImpl, lookup });
  assert.equal(a2.status, 200);
  assert.equal(a2.body.reusedReceipt, true);
  assert.equal(getInvoice(a1.body.invoice.id).deliveryStage, 'response_prepared');

  // Attempt 3: still reuses the SAME receipt (payCalls === 1!), then HTTP stream finishes cleanly
  const a3 = await buyData({ agent: localAgent, merchant: localMerchant, deferTransmitMark: true, payImpl, lookup });
  assert.equal(a3.status, 200);
  assert.equal(a3.body.reusedReceipt, true);
  assert.equal(payCalls, 1);
  markDeliveryTransmitted(a1.body.invoice.id, 'recovered_via_receipt');

  // 2) Concurrent buyData requests arriving before beforeSubmit: second returns 202 checkout_in_progress, never pays twice!
  let holdResolve;
  let reachedHold;
  const entered = new Promise((r) => { reachedHold = r; });
  const gate = new Promise((r) => { holdResolve = r; });
  let concurrentPays = 0;
  const secondHash = randomBytes(32).toString('hex');
  const slowPay = async ({ beforeSubmit }) => {
    concurrentPays++;
    reachedHold();
    await gate;
    beforeSubmit(secondHash, { maxTime: Math.ceil(Date.now() / 1000) + 60 });
    const inv = Object.values(store.invoices()).find((o) => o.payment?.txHash === secondHash);
    settled.set(secondHash, {
      tx: { hash: secondHash, successful: true, source_account: localAgent.publicKey(), created_at: inv.createdAt, memo: inv.memo },
      operations: [{ type: 'payment', asset_type: 'native', amount: '1.5000000', to: localMerchant.publicKey(), source_account: localAgent.publicKey() }],
    });
    return { hash: secondHash };
  };

  const pFirst = buyData({ agent: localAgent, merchant: localMerchant, payImpl: slowPay, lookup });
  await entered;
  const pDuplicate = await buyData({ agent: localAgent, merchant: localMerchant, payImpl: slowPay, lookup });
  assert.equal(pDuplicate.status, 202);
  assert.equal(pDuplicate.body.reusedReceipt, true);
  assert.equal(pDuplicate.body.merchant.delivery, 'checkout_in_progress');
  holdResolve();
  const doneFirst = await pFirst;
  assert.equal(doneFirst.status, 200);
  assert.equal(concurrentPays, 1);
});
