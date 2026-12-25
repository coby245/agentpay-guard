import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';
import {
  COCKPIT_VERSION,
  MCP_SCENARIOS,
  VARIAL_SDK_VERSION,
  createVarialBridge,
  runMcpWalkthrough,
} from '../live/judge-cockpit.mjs';
import {
  computeMppChallengeId,
  createMppStellarChargeChallenge,
  deserializeMppChallenge,
  deserializeMppCredential,
  deserializeMppReceipt,
  guardedFetch,
  serializeMppChallenge,
  serializeMppCredential,
  serializeMppReceipt,
} from '../sdk/guarded-fetch.mjs';
import { parseStellarDidPkh } from '../x402/vault-mpp.mjs';

const TESTNET_XLM_SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const TESTNET_USDC_SAC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const MERCHANT_G = 'GDGRPC4HVVMT2NHASQPAKC6PL74QELRVNPNHPFUPGZM26JS4SNMFPC3G';
const VAULT_C = 'CAFAXY4KCV6KXLEMDQ2B7AY62SY4ZGW7ANBHS3NA42HFDYUXL4RI5ZC4';
const cliPath = fileURLToPath(new URL('../bin/agentpay-guard.mjs', import.meta.url));

test('MPP wire protocol: HMAC challenge, Smart-Account DID credential, and Payment-Receipt round-trip', () => {
  const secretKey = 'mpp-test-hmac-secret';
  const challenge = createMppStellarChargeChallenge({
    realm: 'api.example.com',
    amountStroops: '15000000',
    currency: TESTNET_XLM_SAC,
    recipient: MERCHANT_G,
    network: 'stellar:testnet',
    feePayer: true,
    description: 'Market signal feed',
    expires: '2026-12-29T20:00:00.000Z',
    secretKey,
  });
  const header = serializeMppChallenge(challenge);
  assert.match(header, /^Payment id="/);

  // Supports multi-scheme WWW-Authenticate header per draft-httpauth-payment
  const parsed = deserializeMppChallenge(`Bearer realm="other", ${header}`);
  assert.equal(parsed.id, computeMppChallengeId(parsed, secretKey));
  assert.equal(parsed.method, 'stellar');
  assert.equal(parsed.intent, 'charge');
  assert.equal(parsed.request.amount, '15000000');
  assert.equal(parsed.request.currency, TESTNET_XLM_SAC);
  assert.equal(parsed.request.recipient, MERCHANT_G);
  assert.equal(parsed.request.methodDetails.feePayer, true);

  const source = `did:pkh:stellar:testnet:${VAULT_C}`;
  const did = parseStellarDidPkh(source);
  assert.deepEqual(did, { network: 'stellar:testnet', address: VAULT_C, isContract: true });

  const authHeader = serializeMppCredential({
    challenge: parsed,
    payload: { type: 'transaction', transaction: 'AAAAAQ==' },
    source,
  });
  const cred = deserializeMppCredential(authHeader);
  assert.equal(cred.source, source);
  assert.equal(cred.payload.transaction, 'AAAAAQ==');
  assert.equal(cred.challenge.request.amount, '15000000');

  const txHash = 'ab'.repeat(32);
  const receiptHdr = serializeMppReceipt({
    method: 'stellar',
    reference: txHash,
    status: 'success',
    timestamp: '2026-12-17T08:00:00.000Z',
  });
  const receipt = deserializeMppReceipt(receiptHdr);
  assert.equal(receipt.reference, txHash);
  assert.equal(receipt.status, 'success');
});

test('guardedFetch Dual-Protocol: enforces pre-sign guardrails on MPP WWW-Authenticate quotes and parses Payment-Receipt', async () => {
  const validChallenge = createMppStellarChargeChallenge({
    realm: 'merchant.example',
    amountStroops: '15000000',
    currency: TESTNET_XLM_SAC,
    recipient: MERCHANT_G,
    network: 'stellar:testnet',
    feePayer: true,
    id: 'chal-1',
  });
  const baitChallenge = createMppStellarChargeChallenge({
    realm: 'merchant.example',
    amountStroops: '15000000',
    currency: TESTNET_USDC_SAC, // Cross-asset bait at identical 15,000,000 atomic units!
    recipient: MERCHANT_G,
    network: 'stellar:testnet',
    feePayer: true,
    id: 'chal-bait',
  });

  // 1. Cross-asset bait over MPP must be rejected BEFORE calling pay
  let payCalled = false;
  const blocked = await guardedFetch('https://merchant.example/signal', {
    maxAmount: '3',
    purpose: 'premium-market-signal',
    expectedAsset: TESTNET_XLM_SAC,
    expectedMerchant: MERCHANT_G,
    expectedNetwork: 'stellar:testnet',
    fetchImpl: async () => new Response('{}', {
      status: 402,
      headers: { 'WWW-Authenticate': serializeMppChallenge(baitChallenge) },
    }),
    pay: async () => { payCalled = true; return { receipt: { txHash: '11'.repeat(32) } }; },
  });
  assert.equal(payCalled, false);
  assert.equal(blocked.decision, 'reject');
  assert.match(blocked.reason, /asset differs/i);

  // 2. Valid MPP quote settles once and returns decoded Payment-Receipt
  const txHash = 'cd'.repeat(32);
  let calls = 0;
  const allowed = await guardedFetch('https://merchant.example/signal', {
    maxAmount: '3',
    purpose: 'premium-market-signal',
    expectedAsset: TESTNET_XLM_SAC,
    expectedMerchant: MERCHANT_G,
    expectedNetwork: 'stellar:testnet',
    fetchImpl: async (_url, init) => {
      calls++;
      if (calls === 1) {
        return new Response(JSON.stringify({ status: 402 }), {
          status: 402,
          headers: { 'WWW-Authenticate': serializeMppChallenge(validChallenge) },
        });
      }
      assert.match(init?.headers?.Authorization ?? '', /^Payment /);
      return new Response(JSON.stringify({ signal: 'LONG_XLM' }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Payment-Receipt': serializeMppReceipt({
            method: 'stellar',
            reference: txHash,
            status: 'success',
            timestamp: '2026-12-17T08:30:00.000Z',
          }),
        },
      });
    },
    pay: async ({ protocol, mppChallenge, quote, verifyFinalQuote }) => {
      assert.equal(protocol, 'mpp');
      verifyFinalQuote(quote);
      const auth = serializeMppCredential({
        challenge: mppChallenge,
        payload: { type: 'transaction', transaction: 'AAAAAQ==' },
        source: `did:pkh:stellar:testnet:${VAULT_C}`,
      });
      return {
        receipt: { txHash, protocol: 'mpp' },
        headers: { Authorization: auth },
      };
    },
  });
  assert.equal(allowed.decision, 'allow', allowed.reason);
  assert.equal(allowed.protocol, 'mpp');
  assert.equal(allowed.mppReceipt?.reference, txHash);
  assert.deepEqual(allowed.data, { signal: 'LONG_XLM' });
});

test('Varial v7.0 bridge handles FREIGHTER_EXTERNAL_MSG_RESPONSE with messagedId and graceful absent timeout', async () => {
  assert.equal(VARIAL_SDK_VERSION, '7.0.0');

  // Absent extension -> times out cleanly with isConnected: false
  const silentListeners = new Set();
  const silentWin = {
    location: { origin: 'https://coby245.github.io' },
    addEventListener: (_t, fn) => silentListeners.add(fn),
    removeEventListener: (_t, fn) => silentListeners.delete(fn),
    postMessage: () => {},
  };
  const absentBridge = createVarialBridge(silentWin, 40);
  assert.deepEqual(await absentBridge.isConnected(), { isConnected: false });
  assert.equal(silentListeners.size, 0);

  // Active Varial v7.0 extension responding with `messagedId` (exact @stellar/varial-sdk wire field)
  const listeners = new Set();
  const mockWin = {
    location: { origin: 'https://coby245.github.io' },
    addEventListener: (_t, fn) => listeners.add(fn),
    removeEventListener: (_t, fn) => listeners.delete(fn),
    postMessage(msg) {
      assert.equal(msg.source, 'FREIGHTER_EXTERNAL_MSG_REQUEST');
      assert.equal(msg.apiVersion, '7.0.0');
      const reply = {
        source: 'FREIGHTER_EXTERNAL_MSG_RESPONSE',
        messagedId: msg.messageId,
      };
      if (msg.type === 'REQUEST_CONNECTION_STATUS') reply.isConnected = true;
      if (msg.type === 'REQUEST_ACCESS') reply.publicKey = MERCHANT_G;
      if (msg.type === 'REQUEST_NETWORK_DETAILS') {
        reply.networkDetails = {
          network: 'TESTNET',
          networkUrl: 'https://horizon-testnet.stellar.org',
          networkPassphrase: 'Test SDF Network ; September 2015',
        };
      }
      if (msg.type === 'SUBMIT_TRANSACTION') {
        reply.signedTransaction = 'SIGNED_' + msg.transactionXdr;
        reply.signerAddress = msg.accountToSign;
      }
      queueMicrotask(() => {
        for (const fn of [...listeners]) fn({ source: mockWin, data: reply });
      });
    },
  };

  const bridge = createVarialBridge(mockWin, 200);
  assert.deepEqual(await bridge.isConnected(), { isConnected: true });
  assert.deepEqual(await bridge.requestAccess(), { address: MERCHANT_G, error: null });
  const net = await bridge.getNetworkDetails();
  assert.equal(net.networkPassphrase, 'Test SDF Network ; September 2015');
  const signed = await bridge.signTransaction('UNSIGNED_XDR', {
    networkPassphrase: 'Test SDF Network ; September 2015',
    address: MERCHANT_G,
  });
  assert.equal(signed.signedTxXdr, 'SIGNED_UNSIGNED_XDR');
  assert.equal(signed.signerAddress, MERCHANT_G);
});

test('Stellar Agent Skill (SKILL.md) and npx agentpay-guard CLI subcommands work end-to-end', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.bin?.['agentpay-guard'], './bin/agentpay-guard.mjs');

  const skillText = fs.readFileSync(new URL('../skills/agentpay-guard/SKILL.md', import.meta.url), 'utf8');
  assert.match(skillText, /^---\r?\nname:\s*agentpay-guard\r?\ndescription:\s*.+\r?\n---/);
  assert.match(skillText, /"command":\s*"node"[\s\S]*agentpay-guard\.mjs[\s\S]*"mcp"/);
  assert.match(skillText, /WWW-Authenticate: Payment/);

  const ver = spawnSync(process.execPath, [cliPath, '--version'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(ver.status, 0);
  assert.equal(ver.stdout.trim(), COCKPIT_VERSION);

  const prob = spawnSync(process.execPath, [cliPath, 'problem', 'prompt-injected-query'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(prob.status, 0);
  const parsedProb = JSON.parse(prob.stdout);
  assert.equal(parsedProb.code, 'MandateMismatch');
  assert.equal(parsedProb.sorobanErrorCode, 16);

  const okCheck = spawnSync(process.execPath, [cliPath, 'check'], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(okCheck.status, 0);

  const badCheck = spawnSync(process.execPath, [cliPath, 'check', '?', 'premium-market-signal-pro'], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(badCheck.status, 1);

  // Recorded live Testnet MPP proof & MCP walkthrough check
  const mppEvidence = JSON.parse(fs.readFileSync(new URL('../docs/evidence-v66-mpp.json', import.meta.url), 'utf8'));
  assert.equal(mppEvidence.schema, 'agentpay-guard/evidence-v66-mpp@1');
  assert.equal(mppEvidence.agentHorizonStatusBefore, 404);
  assert.equal(mppEvidence.agentHorizonStatusAfter, 404);
  assert.equal(mppEvidence.tamperedQueryPreSignBlocked, true);
  assert.equal(mppEvidence.replayedInvoiceStatus, 402);
  assert.match(mppEvidence.transactions.mppSponsoredSettlement, /^[0-9a-f]{64}$/);
  assert.ok(MCP_SCENARIOS.some((s) => s.id === 'mpp-sponsored-charge'));
  const mppSteps = runMcpWalkthrough('mpp-sponsored-charge');
  assert.equal(mppSteps[3].explorerTxHash, mppEvidence.transactions.mppSponsoredSettlement);
  // The order on screen is the one behind the recorded transaction.
  const { recordedOnChainPurposeHash } = mppSteps[1].response.result;
  assert.equal(computePurchaseCommitment(mppSteps[2].request.params.arguments.commitment), recordedOnChainPurposeHash);
});
