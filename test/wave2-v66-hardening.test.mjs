import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as sdk from '@stellar/stellar-sdk';
import { runSecurityDrills } from '../live/compare.mjs';
import {
  APPROVED_DESCRIPTOR, computeCanonicalCommitmentV2, evaluateCandidateOrder,
  formatJudgeScorecard, runMcpWalkthrough,
} from '../live/judge-cockpit.mjs';
import { serveLive } from '../scripts/serve-live.mjs';
import { writeStandalone } from '../scripts/standalone.mjs';
import { computePurchaseCommitment, verifyPurchaseCommitment } from '../sdk/purchase-commitment.mjs';

test('runSecurityDrills handles CAP-71 sorobanCredentialsAddressV2 on forged-x402-auth drill #10', async () => {
  const evidence = JSON.parse(readFileSync(new URL('../docs/evidence-v64-flagship.json', import.meta.url), 'utf8'));
  const vaultAddress = sdk.Address.fromString(evidence.vault.contractId).toScAddress();
  const credentialsV2 = sdk.xdr.SorobanCredentials.sorobanCredentialsAddressV2(
    new sdk.xdr.SorobanAddressCredentials({
      address: vaultAddress,
      nonce: sdk.xdr.Int64.fromString('42'),
      signatureExpirationLedger: 6282100,
      signature: sdk.xdr.ScVal.scvVoid(),
    }),
  );
  const rootInvocation = new sdk.xdr.SorobanAuthorizedInvocation({
    function: sdk.xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new sdk.xdr.InvokeContractArgs({
        contractAddress: sdk.Address.fromString(evidence.vault.token).toScAddress(),
        functionName: 'transfer',
        args: [],
      }),
    ),
    subInvocations: [],
  });
  const authEntryV2 = new sdk.xdr.SorobanAuthorizationEntry({
    credentials: credentialsV2,
    rootInvocation,
  });

  let sawTransferRecording = false;
  let sawForgedAuthTx = false;
  class MockServer {
    async getLatestLedger() { return { sequence: 6282076 }; }
    async getAccount(address) { return new sdk.Account(address, '100'); }
    async simulateTransaction(tx) {
      assert.ok(typeof tx.toXDR() === 'string' && tx.toXDR().length > 0);
      const op = tx.operations[0];
      const fn = op.func;
      const invokeArgs = typeof fn.invokeContract === 'function' ? fn.invokeContract() : (fn.invokeContract ?? fn.value);
      const scAddr = typeof invokeArgs.contractAddress === 'function' ? invokeArgs.contractAddress() : invokeArgs.contractAddress;
      const rawFn = typeof invokeArgs.functionName === 'function' ? invokeArgs.functionName() : invokeArgs.functionName;
      const fnName = String(rawFn);
      const args = typeof invokeArgs.args === 'function' ? invokeArgs.args() : invokeArgs.args;
      const contractStr = sdk.Address.fromScAddress(scAddr).toString();
      if (contractStr === evidence.vault.token && fnName === 'transfer') {
        if (!op.auth || op.auth.length === 0) {
          sawTransferRecording = true;
          return {
            latestLedger: 6282076,
            result: { auth: [authEntryV2], retval: sdk.xdr.ScVal.scvVoid() },
          };
        }
        sawForgedAuthTx = true;
        return { latestLedger: 6282076, error: 'HostError: Error(Auth, InvalidAction)' };
      }
      if (fnName === 'spend') return { latestLedger: 6282076, error: 'HostError: Error(Contract, #21)' };
      if (fnName === 'refund_invoice') return { latestLedger: 6282076, error: 'HostError: Error(Contract, #23)' };
      if (fnName === 'cancel_invoice') return { latestLedger: 6282076, error: 'HostError: Error(Contract, #27)' };
      if (fnName === 'spend_invoice') {
        const invHex = Buffer.from(sdk.scValToNative(args[0])).toString('hex');
        const code = invHex === evidence.invoices.cancelled.invoiceId ? 26 : 10;
        return { latestLedger: 6282076, error: `HostError: Error(Contract, #${code})` };
      }
      if (fnName === 'register_invoice') {
        const payee = sdk.scValToNative(args[0]);
        const amt = sdk.scValToNative(args[1]);
        if (payee !== evidence.vault.merchant) return { latestLedger: 6282076, error: 'HostError: Error(Contract, #5)' };
        if (amt > 200_000_000n) return { latestLedger: 6282076, error: 'HostError: Error(Contract, #18)' };
        return { latestLedger: 6282076, error: 'HostError: Error(Contract, #16)' };
      }
      throw new Error(`Unexpected function ${fnName}`);
    }
  }
  const mockSdk = { ...sdk, rpc: { ...sdk.rpc, Server: MockServer } };
  const report = await runSecurityDrills(mockSdk);
  assert.equal(sawTransferRecording, true);
  assert.equal(sawForgedAuthTx, true);
  assert.equal(report.ok, true, JSON.stringify(report.drills));
  assert.equal(report.blockedCount, 10);
  const drill10 = report.drills.find((d) => d.id === 'forged-x402-auth');
  assert.equal(drill10?.blocked, true);
});

test('CI WASM SHA-256 pin check matches all three verifier scripts', () => {
  const expected = '11843f097042ea78de56fba3d76a2b0386a3bdf4687e67fa37636184c0712aba';
  for (const file of [
    '../scripts/judge.mjs',
    '../scripts/verify-refund-testnet.mjs',
    '../scripts/verify-flagship-v64.mjs',
  ]) {
    const src = readFileSync(new URL(file, import.meta.url), 'utf8');
    const match = src.match(/(?:EXPECTED_)?WASM_SHA256\s*=\s*['"]([0-9a-f]{64})['"]/);
    assert.equal(match?.[1], expected, file);
  }
});

test('standalone HTML embeds both project MIT license and bundled Stellar SDK license', () => {
  const dir = mkdtempSync(join(tmpdir(), 'apg-standalone-lic-'));
  try {
    const target = writeStandalone(join(dir, 'AgentPay-Guard-v6.6.html'));
    const html = readFileSync(target, 'utf8');
    assert.match(html, /AgentPay Guard license:/);
    assert.match(html, /MIT License/);
    assert.match(html, /Bundled browser SDK license notices:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lone UTF-16 surrogates are rejected across SDK, browser cockpit, and local server', async (t) => {
  const badOrders = [
    { sku: 'signal-\uD800-bad' },
    { sku: 'signal-\uDFFF-bad' },
  ];
  for (const patch of badOrders) {
    assert.throws(() => computePurchaseCommitment({ ...APPROVED_DESCRIPTOR, ...patch }), TypeError);
    assert.equal(verifyPurchaseCommitment({ ...APPROVED_DESCRIPTOR, ...patch }, '0'.repeat(64)).ok, false);
    await assert.rejects(computeCanonicalCommitmentV2({ ...APPROVED_DESCRIPTOR, ...patch }), TypeError);
    await assert.rejects(evaluateCandidateOrder(patch), TypeError);
  }

  const server = serveLive(0);
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const staticRes = await fetch(`${base}/`);
  assert.equal(staticRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(staticRes.headers.get('cache-control'), 'no-cache');
  await staticRes.text();

  const badRes = await fetch(`${base}/api/judge/mcp-preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"action":"evaluate-order","order":{"sku":"bad-\\ud800-surrogate"}}',
  });
  assert.equal(badRes.status, 400);
  assert.equal((await badRes.json()).ok, false);
});

test('cockpit scorecard and MCP walkthrough expose explicit check and purpose_hash metadata', () => {
  const offline = formatJudgeScorecard({ mode: 'offline', chaosHeld: 12 });
  assert.equal(offline.json.executedChecks, 12);
  assert.equal(offline.json.totalChecks, 31);
  const online = formatJudgeScorecard({ mode: 'online', vaultOk: true, comparisonPassed: 3, capabilitiesPassed: 5, drillsBlocked: 10, chaosHeld: 12 });
  assert.equal(online.json.executedChecks, 31);

  const usdcSteps = runMcpWalkthrough('happy-path');
  assert.equal(
    usdcSteps[1].response.result.recordedOnChainPurposeHash,
    'd87b774b1152bea3240e895653c6222db1d8e0effea924750e90b7d8a672443e',
  );
});

test('live/index.html and public/index.html stay byte-identical and enforce above-fold + touch-target UX rules', () => {
  const liveHtml = readFileSync(new URL('../live/index.html', import.meta.url), 'utf8');
  const publicHtml = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.equal(liveHtml, publicHtml);
  const cockpitIdx = liveHtml.indexOf('id="judgeCockpit"');
  const railIdx = liveHtml.indexOf('class="vaultRail');
  assert.ok(cockpitIdx > 0 && railIdx > cockpitIdx, 'Expected #judgeCockpit above .vaultRail for 320x700 above-the-fold visibility');
  assert.match(liveHtml, /id="jumpTamperBtn"/);
  assert.match(liveHtml, /\.proofs a,\.wallet-results a,\.mcp-steps a,#flagshipLink,#legacy \.rail a\s*\{[^}]*min-height:44px/);
  assert.match(liveHtml, /ACCEPT \(Unsigned Simulation · Not Submitted\)/);
});
