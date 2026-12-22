import assert from 'node:assert/strict';
import { computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as sdk from '@stellar/stellar-sdk';
import {
  guardedFetch,
  toProblemDetails,
  createMppStellarChargeChallenge,
  deserializeMppChallenge,
  deserializeMppReceipt,
  serializeMppChallenge,
  serializeMppCredential,
} from '../sdk/guarded-fetch.mjs';
import {
  APPROVED_COMMITMENT_HASH,
  APPROVED_DESCRIPTOR,
  buildBrowserPilotReport,
  createVarialBridge,
  evaluateCandidateOrder,
  formatOrderProblemDetails,
} from '../live/judge-cockpit.mjs';
import { summarizePilotDirectory, validatePilotReport } from '../scripts/verify-pilot-reports.mjs';
import {
  EXPECTED_WASM_SHA256,
  REQUIRED_MAINNET_TX_LABELS,
  validateUtf8MemoText,
} from '../scripts/mainnet-micro-proof.mjs';
import { checkMainnetReadiness, verifyMainnetEvidenceOnChain } from '../scripts/verify-mainnet-readiness.mjs';
import { payMppFromVault, startLocalMppChargeServer } from '../x402/vault-mpp.mjs';
import { createVaultX402Client, startLocalX402Facilitator } from '../x402/vault-x402.mjs';

const mockRes = (status, body, headers = {}) => ({
  status,
  headers: { get: (k) => headers[k.toLowerCase()] ?? null },
  clone() { return this; },
  async json() { if (body == null) throw new Error('no json'); return body; },
});

test('Codex 3 P1-01: verifyFinalQuote normalizes x402 v2 atomic stroop quote object without 10^7 inflation', async () => {
  const x402Header = Buffer.from(JSON.stringify({
    x402Version: 2,
    accepts: [{
      scheme: 'exact',
      network: 'stellar:testnet',
      amount: '15000000', // 1.5 XLM in atomic stroops
      asset: APPROVED_DESCRIPTOR.asset,
      payTo: APPROVED_DESCRIPTOR.merchant,
    }],
  })).toString('base64');

  let calls = 0;
  const result = await guardedFetch('http://127.0.0.1:4020/api/merchant/data', {
    maxAmount: '3',
    purpose: APPROVED_DESCRIPTOR.sku,
    commitment: APPROVED_DESCRIPTOR,
    fetchImpl: async (_url, init) => {
      calls++;
      if (!init?.headers?.['PAYMENT-SIGNATURE']) {
        return mockRes(402, null, { 'payment-required': x402Header });
      }
      return mockRes(200, { ok: true, tier: 'standard' });
    },
    pay: async ({ protocol, quote, verifyFinalQuote }) => {
      assert.equal(protocol, 'x402');
      const verified = verifyFinalQuote(quote);
      assert.equal(verified.amount, 1.5);
      assert.equal(verified.atomic, 15_000_000n);
      return {
        receipt: { invoiceId: 'a'.repeat(64) },
        headers: { 'PAYMENT-SIGNATURE': 'mock-sig' },
      };
    },
  });

  assert.equal(result.decision, 'allow');
  assert.equal(result.amount, 1.5);
  assert.equal(calls, 2);
});

test('Codex 3 P1-03 & Codex 5 P1-02: payment callback timeout preserves paymentUncertain in RFC 9457 Problem Details', async () => {
  const result = await guardedFetch('http://127.0.0.1:4020/api/merchant/data', {
    maxAmount: '3',
    purpose: 'premium-market-signal',
    payTimeoutMs: 30,
    fetchImpl: async () => mockRes(402, { priceXLM: 1.5 }),
    pay: () => new Promise(() => {}),
  });

  assert.equal(result.decision, 'reject');
  assert.equal(result.paymentUncertain, true);

  const problem = toProblemDetails(result);
  assert.equal(problem.code, 'PaymentOutcomeUncertain');
  assert.equal(problem.status, 504);
  assert.equal(problem.paymentUncertain, true);
  assert.equal(problem.enforcementLayer, 'settlement_confirmation');
  assert.equal(problem.signedStroops, 'unknown_reconcile_before_retry');
});

test('Codex 5 P2-04..06: deterministic Problem Details codes, catalog parity, and RFC 9457 boundary types', async () => {
  // 1. Unparseable 402 quote -> InvalidQuoteAmount (400)
  const badQuote = await guardedFetch('http://127.0.0.1:4020/api/merchant/data', {
    maxAmount: '3',
    purpose: 'signal',
    fetchImpl: async () => mockRes(402, { hello: 'world' }),
    pay: async () => ({ receipt: 'x' }),
  });
  const pBadQuote = toProblemDetails(badQuote);
  assert.equal(pBadQuote.code, 'InvalidQuoteAmount');
  assert.equal(pBadQuote.status, 400);

  // 2. Soroban MerchantNotAllowed (#5) inside pay -> MerchantNotAllowed (NOT QuotePayeeMismatch)
  const err5 = await guardedFetch('http://127.0.0.1:4020/api/merchant/data', {
    maxAmount: '3',
    purpose: 'signal',
    fetchImpl: async () => mockRes(402, { priceXLM: 1.5 }),
    pay: async () => { throw new Error('HostError: Error(Contract, #5) MerchantNotAllowed'); },
  });
  const pErr5 = toProblemDetails(err5);
  assert.equal(pErr5.code, 'MerchantNotAllowed');
  assert.equal(pErr5.sorobanErrorCode, 5);
  assert.equal(pErr5.enforcementLayer, 'layer2_soroban_check_auth');

  // 3. Post-payment HTTP 503 -> DeliveryVerificationFailed (NOT QuotePayeeMismatch)
  let paid = false;
  const err503 = await guardedFetch('http://127.0.0.1:4020/api/merchant/data', {
    maxAmount: '3',
    purpose: 'signal',
    fetchImpl: async () => (!paid ? mockRes(402, { priceXLM: 1.5 }) : mockRes(503, { error: 'busy' })),
    pay: async () => { paid = true; return { receipt: 'tx-settled-123' }; },
  });
  const pErr503 = toProblemDetails(err503);
  assert.equal(pErr503.code, 'DeliveryVerificationFailed');
  assert.equal(pErr503.status, 503);
  assert.equal(pErr503.enforcementLayer, 'delivery_verification');
  assert.equal(pErr503.signedStroops, 'settled_see_receipt');

  // 4. Browser & SDK catalog parity + RFC 9457 boundary types
  for (const [codeName, expectedStatus, expectedSoroban] of [
    ['InvoiceAlreadyRefunded', 409, 23],
    ['InvoiceCancelled', 409, 26],
    ['DeliveryVerificationFailed', 502, null],
  ]) {
    const evalFake = {
      hash: APPROVED_COMMITMENT_HASH,
      approvedCommitment: APPROVED_COMMITMENT_HASH,
      diffs: [],
      layer1Sdk: { allowed: true, code: 'PASS', detail: 'ok' },
      layer2Soroban: { expectedAllowed: false, expectedCode: codeName, detail: 123 },
    };
    const sdkDoc = toProblemDetails(evalFake, { instance: '/orders/42' });
    const browserDoc = formatOrderProblemDetails(evalFake, { instance: '/orders/42' });
    assert.equal(sdkDoc.type, browserDoc.type);
    assert.equal(sdkDoc.status, expectedStatus);
    assert.equal(browserDoc.status, expectedStatus);
    assert.equal(sdkDoc.sorobanErrorCode, expectedSoroban);
    assert.equal(browserDoc.sorobanErrorCode, expectedSoroban);
    assert.equal(sdkDoc.detail, '123');
    assert.equal(browserDoc.detail, '123');
    assert.equal(sdkDoc.instance, '/orders/42');
    assert.equal(browserDoc.instance, '/orders/42');
  }

  const outOfRange = toProblemDetails({ decision: 'reject', status: 700, reason: 'custom failure' });
  assert.equal(outOfRange.status, 402);
  assert.throws(() => toProblemDetails({ decision: 'reject', reason: 'x' }, { instance: 'not a uri' }), TypeError);
  const evalOk = await evaluateCandidateOrder({});
  assert.equal(toProblemDetails(evalOk), null);
  assert.equal(formatOrderProblemDetails(evalOk), null);
});

test('Codex 1 P2-01..04 & P1-02: MPP wire strict RFC3339 receipt, multi-challenge selection, fresh 402 challenge, and URL binding', async () => {
  // Missing timestamp or padded base64url rejected
  const noTsB64 = Buffer.from(JSON.stringify({ method: 'stellar', reference: 'abc', status: 'success' })).toString('base64url');
  assert.throws(() => deserializeMppReceipt(noTsB64));
  const padded = Buffer.from(JSON.stringify({
    method: 'stellar',
    reference: 'abc',
    status: 'success',
    timestamp: '2026-12-17T12:00:00Z',
  })).toString('base64');
  if (padded.endsWith('=')) {
    assert.throws(() => deserializeMppReceipt(padded));
  }

  // Multi-Payment challenge prefers method="stellar"
  const stellarChallenge = createMppStellarChargeChallenge({
    realm: '127.0.0.1',
    amountStroops: '15000000',
    currency: APPROVED_DESCRIPTOR.asset,
    recipient: APPROVED_DESCRIPTOR.merchant,
    secretKey: 'test-secret',
  });
  const combinedHeader = `Payment id="other1", realm="127.0.0.1", method="tempo", intent="charge", request="e30", ${serializeMppChallenge(stellarChallenge)}`;
  const picked = deserializeMppChallenge(combinedHeader, { preferredMethod: 'stellar' });
  assert.equal(picked.method, 'stellar');
  assert.equal(picked.id, stellarChallenge.id);

  // Expired challenge returns HTTP 402 WITH a fresh WWW-Authenticate Payment challenge
  const sponsor = sdk.Keypair.random();
  const secretKey = 'wave3-mpp-hmac-secret';
  const server = await startLocalMppChargeServer({
    feePayerSecret: sponsor.secret(),
    recipient: APPROVED_DESCRIPTOR.merchant,
    currency: APPROVED_DESCRIPTOR.asset,
    amountStroops: '15000000',
    secretKey,
  });
  try {
    const expiredChallenge = createMppStellarChargeChallenge({
      realm: new URL(server.url).host,
      amountStroops: '15000000',
      currency: APPROVED_DESCRIPTOR.asset,
      recipient: APPROVED_DESCRIPTOR.merchant,
      expires: new Date(Date.now() - 10_000).toISOString(),
      secretKey,
    });
    const credHeader = serializeMppCredential({
      challenge: expiredChallenge,
      payload: { type: 'transaction', transaction: 'AAAA' },
      source: `did:pkh:stellar:testnet:${APPROVED_DESCRIPTOR.asset}`,
    });
    const res = await fetch(server.url, { headers: { Authorization: credHeader } });
    assert.equal(res.status, 402);
    const freshWww = res.headers.get('www-authenticate');
    assert.ok(freshWww && /^Payment\s+/i.test(freshWww), 'Expected fresh WWW-Authenticate Payment header on expired 402');

    // URL query tamper blocked before RPC/signing even when descriptor hash matches approvedCommitmentHash!
    const parsed = new URL(server.url);
    const approvedDesc = {
      ...APPROVED_DESCRIPTOR,
      origin: parsed.origin,
      path: parsed.pathname,
      query: '',
    };
    await assert.rejects(
      () => payMppFromVault({
        url: `${server.url}?tier=pro`,
        vaultContractId: APPROVED_DESCRIPTOR.asset,
        agentSecret: sponsor.secret(),
        invoiceId: 'b'.repeat(64),
        commitment: approvedDesc,
        approvedCommitmentHash: computePurchaseCommitment(approvedDesc),
      }),
      /MandateMismatch.*request URL/i,
    );
  } finally {
    await server.close();
  }
});

test('Codex 2 P1-02, P2-01 & Codex 4 P3-02: Varial bridge timeouts, empty network rejection, and file:// guard', async () => {
  // 1. file:// short-circuit without calling postMessage
  let postCount = 0;
  const fileWin = {
    location: { protocol: 'file:', origin: 'null' },
    postMessage() { postCount++; },
    addEventListener() {},
    removeEventListener() {},
  };
  const fileBridge = createVarialBridge(fileWin, 20, 40);
  const fileConn = await fileBridge.isConnected();
  assert.equal(fileConn.isConnected, false);
  assert.equal(fileConn.fileProtocol, true);
  assert.equal(postCount, 0);

  // 2. Silent popup on requestAccess & signTransaction times out cleanly (postMessage transport)
  const listeners = new Set();
  const silentWin = {
    freighter: true,
    location: { protocol: 'http:', origin: 'http://127.0.0.1:4021' },
    postMessage() {},
    addEventListener(_t, fn) { listeners.add(fn); },
    removeEventListener(_t, fn) { listeners.delete(fn); },
  };
  const bridge = createVarialBridge(silentWin, 15, 30);
  const accessRes = await bridge.requestAccess();
  assert.equal(accessRes.timedOut, true);
  assert.equal(accessRes.error?.code, 'ETIMEDOUT');
  assert.equal(listeners.size, 0, 'listener cleaned up after timeout');

  const signRes = await bridge.signTransaction('AAAA', { networkPassphrase: sdk.Networks.TESTNET });
  assert.equal(signRes.timedOut, true);
  assert.equal(signRes.error?.code, 'ETIMEDOUT');
  assert.equal(listeners.size, 0);

  const netRes = await bridge.getNetworkDetails();
  assert.ok(netRes.error, 'empty/timed-out network details must carry an error');

  // 3. Hung window.freighterApi global also times out cleanly
  const hungGlobalWin = {
    location: { protocol: 'http:', origin: 'http://127.0.0.1:4021' },
    postMessage() {},
    addEventListener() {},
    removeEventListener() {},
    freighterApi: {
      isConnected: () => Promise.resolve({ isConnected: true }),
      requestAccess: () => new Promise(() => {}),
      getNetworkDetails: () => Promise.resolve(null),
      signTransaction: () => new Promise(() => {}),
    },
  };
  const globalBridge = createVarialBridge(hungGlobalWin, 15, 30);
  const gAccess = await globalBridge.requestAccess();
  assert.equal(gAccess.timedOut, true);
  const gNet = await globalBridge.getNetworkDetails();
  assert.ok(gNet.error);
});

test('Codex 5 P1-01, P2-02, P2-03: Pilot verifier single-ledger invariance, closed nested schemas, and explicit path error', () => {
  const baseResults = [
    { id: 'request_check', elapsedMs: 12, exitCode: 0, commandExitCodes: { approved: 0, changedSku: 1 }, diagnostic: null },
    {
      id: 'comparison',
      elapsedMs: 180,
      exitCode: 0,
      status: 'MATCH',
      diagnostic: null,
      rows: [
        { name: 'approved', verdict: 'ACCEPT', ledger: 6297001, diagnostic: null },
        { name: 'query', verdict: 'MandateMismatch (#16)', ledger: 6297002, diagnostic: null },
        { name: 'sku', verdict: 'MandateMismatch (#16)', ledger: 6297001, diagnostic: null },
      ],
    },
    { id: 'merchant_isolation', elapsedMs: 5, exitCode: 0, diagnostic: null },
  ];
  const splitReport = buildBrowserPilotReport({
    selfTest: false,
    offline: false,
    confirmedExternal: true,
    results: baseResults,
    elapsedMs: 200,
    feedback: {
      interpretation: 'request_details',
      balanceEffect: 'no_change',
      firstBlocker: 'none',
      workflowFit: 'before_request',
    },
  });
  assert.equal(splitReport.technicalChecksPassed, false);
  assert.equal(splitReport.eligibleAsExternalTraction, false);

  // Tampered report claiming MATCH + eligible across different ledgers must fail validatePilotReport
  const tampered = {
    ...splitReport,
    technicalChecksPassed: true,
    eligibleAsExternalTraction: true,
  };
  assert.equal(validatePilotReport(tampered).valid, false);

  // Nested extra key inside step or row must fail closed allowlist
  const cleanResults = structuredClone(baseResults);
  cleanResults[1].rows[1].ledger = 6297001;
  const validReport = buildBrowserPilotReport({
    selfTest: true,
    offline: false,
    results: cleanResults,
    elapsedMs: 200,
  });
  assert.equal(validatePilotReport(validReport).valid, true);

  const extraNested = structuredClone(validReport);
  extraNested.steps[1].rows[0].extraLeak = 'forbidden';
  assert.equal(validatePilotReport(extraNested).valid, false);

  // Explicit missing CLI path returns ok: false
  const missingSummary = summarizePilotDirectory(path.join(os.tmpdir(), 'apg-definitely-missing-' + Date.now()), {
    explicitPath: true,
  });
  assert.equal(missingSummary.ok, false);
});

test('Codex 6 P0-01, P1-01, P2-02, P2-03 & Codex 3 P2-07: Mainnet memo UTF-8 bytes, CWD-independent WASM check, and strict verifier parity', async () => {
  assert.equal(validateUtf8MemoText('1234567890123456789012345678'), '1234567890123456789012345678');
  assert.throws(() => validateUtf8MemoText('12345678901234567890123456789'), /at most 28 bytes/);
  assert.throws(() => validateUtf8MemoText('🚀'.repeat(8)), /32 UTF-8 bytes/); // 16 UTF-16 units, 32 UTF-8 bytes!

  // CWD-independent offline readiness check from os.tmpdir()
  const prevCwd = process.cwd();
  try {
    process.chdir(os.tmpdir());
    const report = await checkMainnetReadiness({ offline: true });
    assert.equal(report.ok, true);
    assert.equal(report.wasm.sha256, EXPECTED_WASM_SHA256);
  } finally {
    process.chdir(prevCwd);
  }

  // Producer -> Verifier contract test (positive & negative WASM/agent/missing-tx checks)
  const owner = sdk.Keypair.random().publicKey();
  const merchant = sdk.Keypair.random().publicKey();
  const agent = sdk.Keypair.random().publicKey();
  const vaultId = sdk.StrKey.encodeContract(Buffer.alloc(32, 7));
  const merchantSigned = new Set(['registerInvoiceA', 'registerInvoiceB', 'merchantRefundInvoice', 'mergeMerchantAccount']);

  const makeInstanceEntry = (wasmHex) => ({
    val: sdk.xdr.LedgerEntryData.contractData(
      new sdk.xdr.ContractDataEntry({
        ext: sdk.xdr.ExtensionPoint.v0(),
        contract: sdk.Address.fromString(vaultId).toScAddress(),
        key: sdk.xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: sdk.xdr.ContractDataDurability.persistent,
        val: sdk.xdr.ScVal.scvContractInstance(
          new sdk.xdr.ScContractInstance({
            executable: sdk.xdr.ContractExecutable.contractExecutableWasm(Buffer.from(wasmHex, 'hex')),
            storage: null,
          }),
        ),
      }),
    ),
  });

  const makeCodeEntry = (wasmHex) => ({
    val: sdk.xdr.LedgerEntryData.contractCode(
      new sdk.xdr.ContractCodeEntry({
        ext: sdk.xdr.ContractCodeEntryExt.v0(),
        hash: Buffer.from(wasmHex, 'hex'),
        code: Buffer.from([0x00, 0x61, 0x73, 0x6d]),
      }),
    ),
  });
  const buildStepTx = (label, idx) => {
    const sourceKey = merchantSigned.has(label) ? merchant : owner;
    const tb = new sdk.TransactionBuilder(new sdk.Account(sourceKey, String(idx + 1)), {
      fee: '1000',
      networkPassphrase: sdk.Networks.PUBLIC,
    });
    const vault = new sdk.Contract(vaultId);
    const sac = new sdk.Contract(sdk.Asset.native().contractId(sdk.Networks.PUBLIC));
    const addr = (s) => sdk.nativeToScVal(s, { type: 'address' });
    const i128 = (n) => sdk.nativeToScVal(n, { type: 'i128' });
    if (label === 'createMerchant') {
      tb.addOperation(sdk.Operation.createAccount({ destination: merchant, startingBalance: '2.5000000' }));
    } else if (label === 'mergeMerchantAccount') {
      tb.addOperation(sdk.Operation.accountMerge({ destination: owner }));
    } else if (label === 'createVault') {
      tb.addOperation(sdk.Operation.createCustomContract({
        address: new sdk.Address(owner),
        wasmHash: Buffer.from(EXPECTED_WASM_SHA256, 'hex'),
        salt: Buffer.alloc(32, 1),
      }));
    } else if (label === 'allowMerchant') {
      tb.addOperation(vault.call('add_merchant_with_cap', addr(merchant), i128(2_000_000n)));
    } else if (label === 'setAgentSigner') {
      tb.addOperation(vault.call('set_agent_signer', sdk.xdr.ScVal.scvBytes(Buffer.alloc(32, 9))));
    } else if (label === 'depositVault') {
      tb.addOperation(vault.call('deposit', addr(owner), i128(5_000_000n)));
    } else if (label === 'registerMandate') {
      tb.addOperation(vault.call('register_mandate', addr(merchant), i128(2_000_000n)));
    } else if (label === 'registerInvoiceA' || label === 'registerInvoiceB') {
      tb.addOperation(vault.call('register_invoice', addr(merchant), i128(1_000_000n)));
    } else if (label === 'x402SmartAccountTransfer') {
      tb.addOperation(sac.call('transfer', addr(vaultId), addr(merchant), i128(1_000_000n)));
    } else if (label === 'ownerCancelInvoice') {
      tb.addOperation(vault.call('cancel_invoice', addr(owner)));
    } else if (label === 'merchantRefundInvoice') {
      tb.addOperation(vault.call('refund_invoice'));
    } else if (label === 'ownerWithdrawCapital') {
      tb.addOperation(vault.call('withdraw', addr(owner), i128(5_000_000n)));
    }
    return new sdk.TransactionBuilder(tb.setTimeout(0).build().toXDR(), sdk.Networks.PUBLIC);
  };
  const stepEnvelopes = Object.fromEntries(
    REQUIRED_MAINNET_TX_LABELS.map((label, idx) => {
      const sourceKey = merchantSigned.has(label) ? merchant : owner;
      const tb = new sdk.TransactionBuilder(new sdk.Account(sourceKey, String(idx + 1)), {
        fee: '1000',
        networkPassphrase: sdk.Networks.PUBLIC,
        timebounds: { minTime: 0, maxTime: 1000 + idx },
      });
      const vault = new sdk.Contract(vaultId);
      const sac = new sdk.Contract(sdk.Asset.native().contractId(sdk.Networks.PUBLIC));
      const addr = (s) => sdk.nativeToScVal(s, { type: 'address' });
      const i128 = (n) => sdk.nativeToScVal(n, { type: 'i128' });
      if (label === 'createMerchant') {
        tb.addOperation(sdk.Operation.createAccount({ destination: merchant, startingBalance: '2.5000000' }));
      } else if (label === 'mergeMerchantAccount') {
        tb.addOperation(sdk.Operation.accountMerge({ destination: owner }));
      } else if (label === 'createVault') {
        tb.addOperation(sdk.Operation.createCustomContract({
          address: new sdk.Address(owner),
          wasmHash: Buffer.from(EXPECTED_WASM_SHA256, 'hex'),
          salt: Buffer.alloc(32, 1),
        }));
      } else if (label === 'allowMerchant') {
        tb.addOperation(vault.call('add_merchant_with_cap', addr(merchant), i128(2_000_000n)));
      } else if (label === 'setAgentSigner') {
        tb.addOperation(vault.call('set_agent_signer', sdk.xdr.ScVal.scvBytes(Buffer.alloc(32, 9))));
      } else if (label === 'depositVault') {
        tb.addOperation(vault.call('deposit', addr(owner), i128(5_000_000n)));
      } else if (label === 'registerMandate') {
        tb.addOperation(vault.call('register_mandate', addr(merchant), i128(2_000_000n)));
      } else if (label === 'registerInvoiceA' || label === 'registerInvoiceB') {
        tb.addOperation(vault.call('register_invoice', addr(merchant), i128(1_000_000n)));
      } else if (label === 'x402SmartAccountTransfer') {
        tb.addOperation(sac.call('transfer', addr(vaultId), addr(merchant), i128(1_000_000n)));
      } else if (label === 'ownerCancelInvoice') {
        tb.addOperation(vault.call('cancel_invoice', addr(owner)));
      } else if (label === 'merchantRefundInvoice') {
        tb.addOperation(vault.call('refund_invoice'));
      } else if (label === 'ownerWithdrawCapital') {
        tb.addOperation(vault.call('withdraw', addr(owner), i128(5_000_000n)));
      }
      const built = tb.build();
      return [label, { hash: Buffer.from(built.hash()).toString('hex'), xdr: built.toXDR() }];
    }),
  );
  void buildStepTx;
  const txs = Object.fromEntries(Object.entries(stepEnvelopes).map(([l, v]) => [l, v.hash]));
  const makeEnvelopeXdr = (label) => stepEnvelopes[label].xdr;

  const origFetch = globalThis.fetch;
  let agentFunded = false;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith(`/accounts/${agent}`)) {
      return agentFunded
        ? { status: 200, ok: true, json: async () => ({ balances: [{ asset_type: 'native', balance: '2.0000000' }] }) }
        : { status: 404, ok: false, json: async () => ({}) };
    }
    if (u.endsWith(`/accounts/${merchant}`)) {
      return { status: 404, ok: false, json: async () => ({}) };
    }
    const txMatch = u.match(/\/transactions\/([0-9a-f]{64})$/);
    if (txMatch) {
      const label = Object.entries(txs).find(([, h]) => h === txMatch[1])?.[0];
      return {
        status: 200,
        ok: true,
        json: async () => ({
          successful: true,
          ledger: 66044000, // raw Horizon JSON uses `ledger`, not `ledger_attr`
          source_account: merchantSigned.has(label) ? merchant : owner,
          envelope_xdr: makeEnvelopeXdr(label),
        }),
      };
    }
    throw new Error(`Unexpected fetch ${u}`);
  };

  try {
    const evidence = {
      schema: 'agentpay-guard/evidence-v66-mainnet@1',
      network: 'stellar:pubnet',
      networkPassphrase: sdk.Networks.PUBLIC,
      wasm: { sha256: EXPECTED_WASM_SHA256, bytes: 28638 },
      vault: { contractId: vaultId, owner, merchant, zeroBalanceAgent: agent },
      txs, // legacy producer field `txs` works seamlessly alongside `transactions`
    };
    const mockRpcGood = {
      getLedgerEntries: async () => ({ entries: [makeInstanceEntry(EXPECTED_WASM_SHA256), makeCodeEntry(EXPECTED_WASM_SHA256)] }),
    };
    const checks = await verifyMainnetEvidenceOnChain(evidence, mockRpcGood);
    assert.equal(checks.length, REQUIRED_MAINNET_TX_LABELS.length + 3);
    assert.equal(checks.find((c) => c.check === 'tx_createVault')?.ledger, 66044000);

    // Negative 1: Wrong on-chain WASM hash rejected
    const mockRpcBadWasm = {
      getLedgerEntries: async () => ({ entries: [makeInstanceEntry('2'.repeat(64)), makeCodeEntry(EXPECTED_WASM_SHA256)] }),
    };
    await assert.rejects(() => verifyMainnetEvidenceOnChain(evidence, mockRpcBadWasm), /executable WASM hash/);

    // Negative 2: Funded agent rejected
    agentFunded = true;
    await assert.rejects(() => verifyMainnetEvidenceOnChain(evidence, mockRpcGood), /Zero-balance agent invariant failed/);
    agentFunded = false;

    // Negative 3: Partial tx map (only createMerchant) rejected
    await assert.rejects(
      () => verifyMainnetEvidenceOnChain({ ...evidence, txs: { createMerchant: txs.createMerchant } }, mockRpcGood),
      /missing required transaction step/,
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Codex 8 P1-02 & Codex 4/9 UI & static RFC 9457 docs verification', async () => {
  const facKp = sdk.Keypair.random();
  const fac = await startLocalX402Facilitator({
    facilitatorSecret: facKp.secret(),
    network: 'stellar:pubnet',
  });
  try {
    assert.equal(fac.network, 'stellar:pubnet');
    const sup = await (await fetch(`${fac.url}/supported`)).json();
    assert.ok(JSON.stringify(sup).includes('stellar:pubnet'));
  } finally {
    await fac.close();
  }

  assert.throws(
    () => createVaultX402Client({
      vaultContractId: sdk.StrKey.encodeContract(Buffer.alloc(32, 3)),
      agentSecret: facKp.secret(),
      invoiceId: 'c'.repeat(64),
      networkPassphrase: sdk.Networks.PUBLIC,
      rpcUrl: 'https://soroban-testnet.stellar.org',
    }),
    /Refusing to pair stellar:pubnet client with Testnet RPC/,
  );

  // Verify live/index.html & public/index.html parity + generated RFC 9457 type pages
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
  const liveHtml = fs.readFileSync(path.join(repoRoot, 'live/index.html'), 'utf8');
  const publicHtml = fs.readFileSync(path.join(repoRoot, 'public/index.html'), 'utf8');
  assert.equal(liveHtml, publicHtml, 'live/index.html and public/index.html must be identical');
  assert.match(liveHtml, /button\.ghost\[data-active\]/);
  assert.match(liveHtml, /function clearPilotExportState/);
  assert.match(liveHtml, /probe\.protocolVersion !== 30/);
  assert.match(liveHtml, /--bad:#ff7a8a/);
  assert.match(liveHtml, /--accent:#7a5500/);
  assert.ok(fs.existsSync(path.join(repoRoot, 'public/problems/mandate-mismatch/index.html')));
  assert.ok(fs.existsSync(path.join(repoRoot, 'public/problems/payment-outcome-uncertain/index.html')));
});
