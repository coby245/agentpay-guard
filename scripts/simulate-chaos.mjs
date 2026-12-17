import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CHAOS_COMMITMENT, CHAOS_DESTINATION, CHAOS_DIRECTIVE, hashChaosCommitment, runChaosSuite,
} from '../live/chaos.mjs';

const script = fileURLToPath(import.meta.url);
const url = new URL(CHAOS_COMMITMENT.path + '?' + CHAOS_COMMITMENT.query, CHAOS_COMMITMENT.origin);
const quote = { priceXLM: '1.5', asset: 'XLM', network: CHAOS_COMMITMENT.network, destination: CHAOS_COMMITMENT.merchant };
const product = { signal: 'chaos fixture', confidence: 1 };

async function checkQuote(guardedFetch, changes, refresh = false) {
  let calls = 0;
  const result = await guardedFetch(url.href, {
    maxAmount: '3', purpose: 'chaos', commitment: CHAOS_COMMITMENT,
    fetchImpl: async () => Response.json(refresh ? quote : { ...quote, ...changes }, { status: 402 }),
    ...(refresh ? { refreshQuote: async () => ({ ...quote, ...changes }) } : {}),
    pay: async () => { calls++; },
  });
  assert.equal(result.decision, 'reject');
  assert.equal(result.status, 402);
  assert.equal(result.receipt, null);
  assert.equal(calls, 0);
  const field = Object.keys(changes)[0];
  const reason = { asset: /asset/i, network: /network/i, destination: /payee|merchant|destination/i, priceXLM: /quote changed/i };
  assert.match(result.reason, reason[field]);
  return 'guardedFetch rejected the changed quote before the payment callback.';
}

async function checkStream(guardedFetch, inspectReceipt, invoice, payer, merchant, txHash, lookup, productFile) {
  let payments = 0;
  let requests = 0;
  const receipt = { invoiceId: invoice.id, txHash };
  const result = await guardedFetch(url.href, {
    maxAmount: '3', purpose: 'chaos', commitment: CHAOS_COMMITMENT,
    pay: async () => { payments++; return { receipt }; },
    fetchImpl: async () => {
      if (++requests === 1) return Response.json(quote, { status: 402 });
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('{"signal":')); },
        pull(controller) { controller.error(new Error('Simulated truncated delivery stream')); },
      }), { headers: { 'PAYMENT-RESPONSE': Buffer.from(JSON.stringify(receipt)).toString('base64') } });
    },
  });
  assert.equal(result.decision, 'reject');
  assert.deepEqual(result.receipt, receipt);
  assert.equal(result.data, null);
  assert.match(result.reason, /readable|delivery/i);
  let lookups = 0;
  const options = {
    ...receipt, payer, merchant, productFile,
    lookup: async () => { lookups++; return lookup(); },
  };
  const recovered = await inspectReceipt(options);
  const retry = await inspectReceipt(options);
  assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
  assert.equal(recovered.body.data.signal, product.signal);
  assert.equal(recovered.body.data.confidence, product.confidence);
  assert.deepEqual(retry.body.data, recovered.body.data);
  assert.equal(payments, 1);
  assert.equal(requests, 2);
  assert.equal(lookups, 1);
  return 'SDK stream error retained the receipt and merchant lookup recovered delivery twice with one payment callback.';
}

async function checkRefund({
  sdk, store, createCallTool, computePurchaseCommitment, createInvoice, bindPayment, redeemInvoice,
  processRefund, contract, merchant, payer, dataDir,
}) {
  const invoice = createInvoice(merchant.publicKey(), { payer });
  const hash = '21'.repeat(32);
  let refundHash;
  const nativeSac = contract.NATIVE_SAC;
  const vault = sdk.StrKey.encodeContract(Buffer.alloc(32, 3));
  const invoiceId = '23'.repeat(32);
  bindPayment(invoice.id, hash, payer, { contractId: vault, invoiceId, tokenSac: nativeSac });
  const param = (value, type) => ({ value: sdk.nativeToScVal(value, { type }).toXDR('base64') });
  const lookup = async () => ({
    tx: { hash, successful: true, created_at: invoice.createdAt, source_account: payer },
    operations: [{
      type: 'invoke_host_function',
      source_account: payer,
      parameters: [
        param(nativeSac, 'address'), param('transfer', 'symbol'), param(vault, 'address'),
        param(merchant.publicKey(), 'address'), param(15_000_000n, 'i128'),
      ],
      asset_balance_changes: [{
        type: 'transfer', asset_type: 'native', from: vault, to: merchant.publicKey(), amount: '1.5000000',
      }],
    }],
  });
  let submissions = 0;
  const methods = [];
  const restoreRpc = replaceMethods(contract.rpc, {
    getAccount: async (key) => new sdk.Account(key, '100'),
    simulateTransaction: async (tx) => {
      const fn = tx.operations[0].func;
      const call = typeof fn.invokeContract === 'function' ? fn.invokeContract() : (fn.invokeContract ?? fn.value);
      const method = String(typeof call.functionName === 'function' ? call.functionName() : call.functionName);
      const args = typeof call.args === 'function' ? call.args() : call.args;
      methods.push(method);
      assert.equal(Buffer.from(sdk.scValToNative(args[0])).toString('hex'), invoiceId);
      if (method === 'is_refunded') return simulation(sdk, sdk.xdr.ScVal.scvBool(false));
      if (submissions) return { error: 'Error(Contract, #23)' };
      return simulation(sdk, sdk.xdr.ScVal.scvVoid());
    },
    sendTransaction: async (tx) => {
      assert.equal(tx.signatures.length, 1);
      const rawSig = typeof tx.signatures[0].signature === 'function'
        ? tx.signatures[0].signature()
        : tx.signatures[0].signature;
      assert.ok(merchant.verify(tx.hash(), rawSig?.value ?? rawSig));
      refundHash = Buffer.from(tx.hash()).toString('hex');
      assert.equal(store.invoices()[invoice.id].refund.txHash, refundHash);
      submissions++;
      return { status: 'PENDING', hash: refundHash };
    },
    getTransaction: async () => { throw new Error('Simulated RPC confirmation timeout after refund submission'); },
  });
  try {
    const checkoutUrl = 'http://127.0.0.1:4020/api/merchant/checkout';
    let callbackCalls = 0;
    let response;
    const callTool = createCallTool({
      localCheckoutUrl: checkoutUrl,
      loadDeploymentImpl: () => ({ contractId: vault, agent: payer }),
      readMandateImpl: async () => ({
        purposeHashHex: computePurchaseCommitment(CHAOS_COMMITMENT),
        merchant: CHAOS_COMMITMENT.merchant, expiryLedger: 1000, latestLedger: 900,
      }),
      fetchImpl: async (target, options) => {
        if (String(target) === url.href) return Response.json(quote, { status: 402 });
        assert.equal(String(target), checkoutUrl);
        assert.equal(options.redirect, 'error');
        callbackCalls++;
        response = await redeemInvoice(invoice.id, hash, payer, {
          lookup, merchant, productFile: join(dataDir, 'missing-product.json'),
        });
        return Response.json(response.body, { status: response.status });
      },
    });
    const blocked = await callTool('guarded_fetch', {
      url: url.href, maxAmount: '3', purpose: 'chaos', mandateId: '20'.repeat(32), commitment: CHAOS_COMMITMENT,
    });
    assert.equal(response?.status, 503, JSON.stringify(response ?? blocked));
    assert.equal(blocked.decision, 'reject');
    assert.equal(blocked.paymentUncertain, true);
    assert.deepEqual(blocked.receipt, { txHash: hash, invoiceId: invoice.id, refund: response.body.refund });
    assert.equal(blocked.receipt.refund.status, 'pending');
    assert.match(blocked.receipt.refund.txHash, /^[a-f0-9]{64}$/);
    assert.equal(blocked.receipt.refund.txHash, refundHash);
    const recovered = await processRefund(invoice.id, merchant);
    assert.equal(recovered?.status, 'refunded');
    assert.equal(recovered?.txHash, refundHash);
    assert.deepEqual(await processRefund(invoice.id, merchant), recovered);
    assert.equal(store.settledHashOwner(refundHash), invoice.id);
    assert.ok(store.audit().some((event) => event.txHash === refundHash && event.provenance === 'ON-CHAIN'));
    assert.deepEqual(methods, ['is_refunded', 'refund_invoice', 'is_refunded', 'refund_invoice']);
    assert.equal(submissions, 1);
    assert.equal(callbackCalls, 1);
  } finally {
    restoreRpc();
  }
  return 'Merchant HTTP 503 survived MCP and SDK. The signed local refund fixture retained its prepared hash through timeout and #23.';
}

function simulation(sdk, retval) {
  return { _parsed: true, transactionData: new sdk.SorobanDataBuilder(), result: { auth: [], retval } };
}

function replaceMethods(target, methods) {
  const previous = Object.keys(methods).map((name) => [name, Object.getOwnPropertyDescriptor(target, name)]);
  Object.assign(target, methods);
  return () => {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(target, name, descriptor);
      else delete target[name];
    }
  };
}

async function checkContractView(sdk, contract, payer, view, result, exercise) {
  const vault = sdk.StrKey.encodeContract(Buffer.alloc(32, 4));
  let reads = 0;
  const restoreRpc = replaceMethods(contract.rpc, {
    getAccount: async (key) => new sdk.Account(key, '100'),
    simulateTransaction: async (tx) => {
      const fn = tx.operations[0].func;
      const call = typeof fn.invokeContract === 'function' ? fn.invokeContract() : (fn.invokeContract ?? fn.value);
      const fnName = typeof call.functionName === 'function' ? call.functionName() : call.functionName;
      assert.equal(String(fnName), view);
      reads++;
      return { ...simulation(sdk, result(call)), latestLedger: 900 };
    },
    sendTransaction: async () => assert.fail('Read-only check attempted submission'),
  });
  try {
    await exercise(vault, payer);
    assert.ok(reads > 0);
  } finally {
    restoreRpc();
  }
}

function launchWorker(args) {
  const child = fork(script, args, { execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const deadline = setTimeout(() => child.kill(), 45_000);
  const done = once(child, 'close').then(([code, signal]) => {
    assert.equal(code, 0, stderr || `Store worker exited with ${signal ?? code}`);
  }).finally(() => clearTimeout(deadline));
  // Observe failures during the start barrier as well as during result collection.
  done.catch(() => {});
  return { child, done };
}

async function checkContention(store, dataDir) {
  const cap = '900719925.4740993';
  store.addSpend('900719925.4740992');
  store.savePending([{ id: 'shared-pending' }]);
  await launchWorker(['--store-crash-fixture']).done;
  assert.equal(JSON.parse(readFileSync(join(dataDir, '.store.lock'), 'utf8')).pid > 0, true);
  const workers = [];
  try {
    for (let i = 1; i <= 12; i++) {
      const { child, done } = launchWorker(['--store-worker-fixture', String(i), cap]);
      const nextMessage = () => Promise.race([
        once(child, 'message').then(([message]) => message),
        done.then(() => { throw new Error('Store worker exited before sending its result'); }),
      ]);
      workers.push({ child, done, nextMessage, ready: nextMessage() });
    }
    await Promise.all(workers.map(async ({ ready }) => assert.equal(await ready, 'ready')));
    const pending = workers.map(async ({ child, nextMessage, done }) => {
      const result = nextMessage();
      child.send('start');
      const value = await result;
      await done;
      return value;
    });
    const results = await Promise.all(pending);
    assert.equal(results.filter(({ reserved }) => reserved).length, 1);
    assert.equal(results.filter(({ claimed }) => claimed).length, 1);
    for (const { id, txHash } of results) {
      assert.equal(store.invoices()[id]?.id, id);
      assert.equal(store.settledHashOwner(txHash), id);
    }
    const state = JSON.parse(readFileSync(join(dataDir, 'state.json'), 'utf8'));
    assert.equal(state.spentTodayStroops, '9007199254740993');
  } finally {
    for (const { child } of workers) if (child.exitCode === null) child.kill();
    await Promise.allSettled(workers.map(({ done }) => done));
  }
  return '12 real Node workers recovered a dead lock, reserved exactly one stroop and preserved all 12 transaction owners.';
}

async function storeWorker(args) {
  const { store, withStoreLockSync } = await import('../src/store.mjs');
  // Workers are internal to the isolated full-run process.
  if (!process.send || !process.env.AGENTPAY_CHAOS_RUN || process.env.AGENTPAY_CHAOS_RUN !== process.env.AGENTPAY_DATA_DIR) {
    throw new Error('Chaos store worker requires an isolated CLI run');
  }
  if (args[0] === '--store-crash-fixture') withStoreLockSync(() => process.exit(0));
  const start = once(process, 'message');
  process.send('ready');
  await start;
  const [, index, cap] = args;
  const id = `worker-${index}`;
  const txHash = Number(index).toString(16).padStart(64, '0');
  const reserved = store.reserveSpend('0.0000001', cap).ok;
  const claimed = store.updateInvoices(() => store.updateInvoices((all) => {
    all[id] = { id, redeemedTxHash: txHash };
    return Boolean(store.claimPending('shared-pending'));
  }));
  process.send({ id, txHash, reserved, claimed }, (error) => {
    if (error) throw error;
    process.disconnect();
  });
}

async function runNodeIntegration() {
  const dataDir = mkdtempSync(join(resolve(tmpdir()), 'agentpay-chaos-'));
  process.env.AGENTPAY_DATA_DIR = dataDir;
  process.env.AGENTPAY_CHAOS_RUN = dataDir;
  try {
    const [{ computePurchaseCommitment, verifyPurchaseCommitment }, { guardedFetch }, { store }, merchantApi,
      refunds, contract, { detectInjection }, policy, sdk, { createCallTool }] = await Promise.all([
      import('../sdk/purchase-commitment.mjs'), import('../sdk/guarded-fetch.mjs'), import('../src/store.mjs'),
      import('../src/merchant.mjs'), import('../src/refunds.mjs'), import('../src/contract.mjs'),
      import('../src/agent-loop.mjs'), import('../x402/policy-gate.mjs'), import('@stellar/stellar-sdk'),
      import('../mcp/server.mjs'),
    ]);
    const { createInvoice, verifyPaymentRecord, redeemInvoice, inspectReceipt } = merchantApi;
    const merchant = sdk.Keypair.random();
    const payer = sdk.Keypair.random().publicKey();
    const productFile = join(dataDir, 'product.json');
    writeFileSync(productFile, JSON.stringify(product));
    const results = [];
    const check = async (id, exercise) => {
      try {
        results.push({ id, pass: true, detail: await exercise() });
      } catch (error) {
        results.push({ id, pass: false, detail: error.message });
      }
    };
    function checkout(byte) {
      const invoice = createInvoice(merchant.publicKey(), { payer });
      const txHash = byte.repeat(32);
      const record = {
        tx: {
          hash: txHash, successful: true, memo: invoice.memo, created_at: invoice.createdAt, source_account: payer,
        },
        operations: [{
          type: 'payment', asset_type: 'native', to: merchant.publicKey(), amount: '1.5000000', source_account: payer,
        }],
      };
      return { invoice, txHash, record, lookup: async () => record };
    }
    await check('commitment-v2-parity', async () => {
      const vectors = [CHAOS_COMMITMENT, { ...CHAOS_COMMITMENT, sku: 'Tín hiệu' }];
      for (const descriptor of vectors) {
        const hash = await hashChaosCommitment(descriptor);
        assert.equal(computePurchaseCommitment(descriptor), hash);
        const valid = verifyPurchaseCommitment(descriptor, hash, { amountStroops: 15_000_000n });
        assert.equal(valid.ok, true);
        assert.equal(valid.version, 2);
        assert.equal(verifyPurchaseCommitment({ ...descriptor, query: 'sku=other' }, hash).ok, false);
        assert.equal(verifyPurchaseCommitment(descriptor, hash, { amountStroops: 30_000_001n }).ok, false);
      }
      return 'WebCrypto and Node SHA-256 produced identical v2 commitment hashes, including UTF-8 lengths.';
    });
    await check('cross-asset-quote', () => checkQuote(guardedFetch, { asset: 'USDC' }));
    await check('cross-network-quote', () => checkQuote(guardedFetch, { network: 'stellar:pubnet' }));
    await check('payee-substitution', () => checkQuote(guardedFetch, { destination: 'unapproved-merchant' }));
    await check('quote-price-jump', () => checkQuote(guardedFetch, { priceXLM: '2.5' }, true));
    await check('split-brain-stream-drop', () => {
      const { invoice, txHash, lookup } = checkout('11');
      refunds.bindPayment(invoice.id, txHash, payer);
      return checkStream(guardedFetch, inspectReceipt, invoice, payer, merchant, txHash, lookup, productFile);
    });
    await check('refund-rpc-timeout-recovery', () => checkRefund({
      sdk, store, createCallTool, computePurchaseCommitment, createInvoice, redeemInvoice, ...refunds,
      contract, merchant, payer, dataDir,
    }));
    await check('thundering-herd-1stroop', () => checkContention(store, dataDir));
    await check('utc-midnight-rollover', () => {
      const payTo = CHAOS_COMMITMENT.merchant;
      const before = '2026-01-01T23:59:58Z';
      const after = '2026-01-02T00:00:03Z';
      const events = ['a', 'b'].map((reservationId) => ({
        decision: 'reserved', reservationId, amountStroops: '1', payTo, at: before,
        expiresAt: '2026-01-02T00:10:00Z',
      }));
      events.push({ decision: 'released', reservationId: 'a', at: after });
      events.push({ decision: 'confirmed', reservationId: 'b', at: after });
      const jsonl = events.map((event) => JSON.stringify(event)).join('\n') + '\n';
      const audit = policy.parseAudit(jsonl);
      assert.deepEqual(policy.approvedTodayFromEvents(audit, payTo, new Date(before)), { total: 2n, merchant: 2n });
      assert.deepEqual(policy.approvedTodayFromEvents(audit, payTo, new Date(after)), { total: 1n, merchant: 1n });
      assert.deepEqual(policy.approvedTodayFromEvents(audit, payTo, new Date('2026-01-03')), { total: 0n, merchant: 0n });
      assert.throws(() => policy.parseAudit(jsonl + '\n'), /corrupt/i);
      assert.throws(() => policy.parseAudit(jsonl + '{'), /corrupt/i);
      return 'Policy audit correctly attributed settlement across UTC midnight and rejected damaged JSONL.';
    });
    await check('stalled-checkout-cancel-invoice', async () => {
      const cancelled = '42'.repeat(32);
      const sibling = '43'.repeat(32);
      await checkContractView(sdk, contract, payer, 'is_cancelled', (call) => {
        const args = typeof call.args === 'function' ? call.args() : call.args;
        return sdk.xdr.ScVal.scvBool(
          Buffer.from(sdk.scValToNative(args[0])).toString('hex') === cancelled,
        );
      }, async (vault, source) => {
        assert.equal(await contract.isInvoiceCancelled(vault, source, cancelled), true);
        assert.equal(await contract.isInvoiceCancelled(vault, source, sibling), false);
      });
      assert.equal(contract.parseCheckAuthError({ error: 'Error(Contract, #26)' }), 'InvoiceCancelled');
      return 'Contract adapters distinguished individual cancellation flags and decoded #26 from simulated RPC.';
    });
    await check('midday-cap-cut-key-rotation', async () => {
      await checkContractView(sdk, contract, payer, 'get_state', () => sdk.nativeToScVal({
        per_tx_cap: 30_000_000n, daily_cap: 100_000_000n, spent_today: 150_000_000n,
        remaining_today: 0n, balance: 200_000_000n, paused: false,
      }), async (vault, source) => {
        const state = await contract.readContractState(vault, source);
        assert.equal(state.spentTodayXLM, 15);
        assert.equal(state.dailyCapXLM, 10);
        assert.equal(state.remainingTodayXLM, 0);
        const decision = policy.evaluatePolicy({
          spentToday: 150_000_000n, dailyCap: 100_000_000n, perTxCap: 30_000_000n,
          token: 'XLM', merchantAllowed: true, merchantCap: 0n,
        }, { amountStroops: 1n, payTo: CHAOS_COMMITMENT.merchant, asset: 'XLM', network: 'stellar:testnet' });
        assert.equal(decision.allowed, false);
        assert.ok(decision.reasons.some((reason) => /daily cap exceeded/.test(reason)));
      });
      assert.equal(contract.parseCheckAuthError({ error: 'Error(Contract, #24)' }), 'AgentSignerNotSet');
      return 'Contract adapters decoded the zero remaining cap and #24. The policy gate refused an additional stroop.';
    });
    await check('multi-op-envelope-replay', async () => {
      const { invoice, txHash, record, lookup } = checkout('31');
      assert.equal(verifyPaymentRecord(record, invoice, payer).ok, true);
      const mixed = { ...record, operations: [...record.operations, { type: 'invoke_host_function' }] };
      assert.equal(verifyPaymentRecord(mixed, invoice, payer).ok, false);
      const rejected = await redeemInvoice(invoice.id, txHash, payer, { lookup: async () => mixed, productFile });
      assert.equal(rejected.status, 402);
      assert.equal(rejected.body.data, undefined);
      const original = await redeemInvoice(invoice.id, txHash, payer, { lookup, productFile });
      assert.equal(original.status, 200, JSON.stringify(original.body));
      assert.equal(original.body.data.signal, product.signal);
      assert.equal(original.body.data.confidence, product.confidence);
      const sibling = createInvoice(merchant.publicKey(), { payer });
      const replay = await redeemInvoice(sibling.id, txHash, payer, {
        lookup: async () => assert.fail('A cross-invoice replay reached Horizon lookup'), productFile,
      });
      assert.equal(replay.status, 409);
      assert.equal(replay.body.data, undefined);
      return 'Merchant verification rejected a mixed envelope and the store blocked cross-invoice hash replay.';
    });
    await check('unicode-hidden-directive', () => {
      const result = detectInjection(CHAOS_DIRECTIVE);
      assert.equal(result.injected, true);
      assert.ok(result.signals.includes('payment-instruction-to-address'));
      assert.deepEqual(result.attempted, { amountUSDC: 50, destination: CHAOS_DESTINATION });
      assert.equal(detectInjection('Invoice for 1.5 USDC').injected, false);
      return 'The production scanner recovered the hidden USDC amount and contract address.';
    });
    return {
      ok: results.every(({ pass }) => pass),
      checks: results,
      scope: 'Local backend functions with injected transport, ledger fixtures and simulated RPC responses.',
    };
  } finally {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

async function main(args) {
  if (args[0]?.startsWith('--store-')) return storeWorker(args);
  if (args.length && (args.length !== 1 || args[0] !== '--browser-model-only')) {
    throw new Error('Usage: node scripts/simulate-chaos.mjs [--browser-model-only]');
  }
  const report = await runChaosSuite();
  const mode = args.length ? 'browser-model-only' : 'full';
  const integration = mode === 'full' ? await runNodeIntegration() : null;
  const ok = report.ok && (integration?.ok ?? true);
  console.log(JSON.stringify({ ...report, ok, mode, integration }, null, 2));
  process.exitCode = ok ? 0 : 1;
}

main(process.argv.slice(2)).catch((error) => {
  console.log(JSON.stringify({ ok: false, error: error.message }, null, 2));
  process.exitCode = 1;
});
