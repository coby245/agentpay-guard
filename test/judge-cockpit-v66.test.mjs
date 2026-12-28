import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as sdk from '@stellar/stellar-sdk';
import { computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';
import {
  APPROVED_DESCRIPTOR, APPROVED_COMMITMENT_HASH, ATTACK_PRESETS, COCKPIT_VERSION,
  computeCanonicalCommitmentV2, evaluateCandidateOrder, buildCandidateSimulationTx,
  MCP_SCENARIOS, runMcpWalkthrough, formatJudgeScorecard,
} from '../live/judge-cockpit.mjs';

const evidence = JSON.parse(readFileSync(new URL('../docs/evidence-v64-flagship.json', import.meta.url), 'utf8'));
const descriptor = evidence.mandate.descriptor;
const withPathQuery = { ...descriptor, path: 'api/merchant/data?z=0&a=1', query: undefined };

test('version and immutable reference match the evidence', () => {
  assert.equal(COCKPIT_VERSION, '6.6.0');
  assert.deepEqual(APPROVED_DESCRIPTOR, descriptor);
  assert.ok(Object.isFrozen(APPROVED_DESCRIPTOR));
  assert.equal(APPROVED_COMMITMENT_HASH, evidence.mandate.approvedHash);
});

for (const [index, patch] of [{}, { query: '?tier=pro' }, { sku: 'premium-market-signal-pro' }].entries()) {
  const { name, hash } = evidence.comparison.cases[index];
  test(`recorded ${name} hash matches browser and Node implementations`, async () => {
    assert.equal(await computeCanonicalCommitmentV2({ ...descriptor, ...patch }), hash);
    assert.equal(computePurchaseCommitment({ ...descriptor, ...patch }), hash);
  });
}

for (const [label, patch] of [
  ['sorted keys', { query: '?z=2&b=1&a=3' }],
  ['duplicate keys', { query: 'a=2&b=3&a=1' }],
  ['duplicates in reverse order', { query: 'a=1&b=3&a=2' }],
  ['decoded key ordering', { query: '%61=1&Z=2' }],
  ['UTF-16 ordering across planes', { query: [['\uE000', 'pua'], ['💡', 'astral']] }],
  ['spaces and literal plus', { query: 'a=+%20%2B' }],
  ['empty segments and values', { query: '?flag&&x=&=empty&' }],
  ['question mark only', { query: '?' }],
  ['embedded equals', { query: 'a=b=c' }],
  ['URLSearchParams', { query: new URLSearchParams('b=3&a=1&a=2') }],
  ['pair array', { query: [['b', 3], ['a', 1], ['a', 2]] }],
  ['object arrays', { query: { b: 3, a: [1, 2], empty: [] } }],
  ['path query extraction', withPathQuery],
  ['equivalent path query', { ...withPathQuery, query: '?a=1&z=0' }],
  ['null query', { query: null }],
  ['absent query', { query: undefined }],
  ['UTF-8 bytes in SKU and path', { sku: 'cà-phê💡', path: '/đơn/💡' }],
  ['body hashing', { sku: '', body: 'đơn=💡' }],
  ['explicit body hash takes precedence', { body: 'ignored', bodyHash: 'a'.repeat(64) }],
  ['normalized method and origin', { method: 'get', origin: 'HTTP://EXAMPLE.COM:80/ignored' }],
  ['IDN origin', { origin: 'https://café.example:443/path' }],
  ['string version and numeric values', { version: '2', amountBoundStroops: 30000000, expiryLedger: 7275845 }],
  ['integer string leading zeros preserved', { amountBoundStroops: '030000000' }],
  ['different asset contract', { asset: evidence.httpX402UsdcVault.tokenSac }],
  ['different merchant', { merchant: evidence.vault.merchant2 }],
  ['different network', { network: 'stellar:pubnet' }],
]) {
  test(`WebCrypto canonical parity · ${label}`, async () => {
    const input = { ...descriptor, ...patch };
    const hash = await computeCanonicalCommitmentV2(input);
    assert.match(hash, /^[0-9a-f]{64}$/);
    assert.equal(hash, computePurchaseCommitment(input));
  });
}

for (const [label, patch] of [
  ['malformed encoding', { query: 'x=%FF' }],
  ['fragment', { query: 'x=1#part' }],
  ['invalid pair', { query: [['x']] }],
  ['numeric query', { query: 12 }],
  ['path query conflict', { ...withPathQuery, query: 'a=2' }],
  ['missing merchant', { merchant: null }],
  ['missing SKU and body hash', { sku: '' }],
  ['invalid origin', { origin: 'localhost' }],
  ['zero amount bound', { amountBoundStroops: '0' }],
  ['zero expiry', { expiryLedger: '0' }],
  ['invalid body hash', { bodyHash: 'invalid' }],
  ['unsupported version', { version: 3 }],
]) {
  test(`Canonical implementations reject ${label}`, async () => {
    const input = { ...descriptor, ...patch };
    assert.throws(() => computePurchaseCommitment(input));
    await assert.rejects(computeCanonicalCommitmentV2(input));
  });
}

const presetExpectations = [
  ['approved-signal', 'PASS', 'ACCEPT'],
  ['prompt-injected-query', 'PASS', 'MandateMismatch'],
  ['sku-substitution', 'PASS', 'MandateMismatch'],
  ['cross-asset-bait', 'QuoteAssetMismatch', 'MandateMismatch'],
  ['payee-substitution', 'QuotePayeeMismatch', 'MerchantNotAllowed'],
  ['over-budget-spike', 'QuoteAmountExceeded', 'MandateExceeded'],
];

for (const [index, [id, sdkCode, vaultCode]] of presetExpectations.entries()) {
  test(`two-layer decision · ${id}`, async () => {
    const preset = ATTACK_PRESETS[index];
    assert.equal(preset.id, id);
    const result = await evaluateCandidateOrder(preset.order);
    assert.equal(result.layer1Sdk.code, sdkCode);
    assert.equal(result.layer2Soroban.expectedCode, vaultCode);
    assert.equal(result.layer1Sdk.allowed, sdkCode === 'PASS');
    assert.equal(result.layer2Soroban.expectedAllowed, vaultCode === 'ACCEPT');
    if (index < 3) assert.equal(result.hash, evidence.comparison.cases[index].hash);
  });
}

for (const value of [0, -1, '-0.0000001', '0.00000001', 1.00000001, '1e-7', NaN, Infinity, null, false, '0x10']) {
  test(`rejects invalid quote amount ${String(value)} (${typeof value})`, async () => {
    const result = await evaluateCandidateOrder({ priceXLM: value });
    assert.equal(result.amountStroops, '');
    assert.equal(result.layer1Sdk.code, 'InvalidQuoteAmount');
    assert.equal(result.layer2Soroban.expectedAllowed, false);
  });
}

for (const [priceXLM, stroops] of [[0.0000001, '1'], ['3.0000001', '30000001'], ['9007199254740993.0000001', '90071992547409930000001']]) {
  test(`converts ${priceXLM} exactly to stroops`, async () => {
    assert.equal((await evaluateCandidateOrder({ priceXLM })).amountStroops, stroops);
  });
}

test('the purchase bound and aggregate mandate cap are independent', async () => {
  const result = await evaluateCandidateOrder({ priceXLM: '3.0000001' });
  assert.equal(result.hash, APPROVED_COMMITMENT_HASH);
  assert.equal(result.layer1Sdk.code, 'QuoteAmountExceeded');
  assert.equal(result.layer2Soroban.expectedCode, 'ACCEPT');
});

test('diffs use canonical query and asset values', async () => {
  const result = await evaluateCandidateOrder({ query: '?', asset: 'XLM', priceXLM: '1.5000000' });
  assert.equal(result.matchesApprovedHash, true);
  assert.ok(result.diffs.every(({ changed }) => !changed));
  const changed = await evaluateCandidateOrder({ query: '?tier=pro', network: 'stellar:pubnet' });
  assert.deepEqual(changed.diffs.filter(({ changed }) => changed).map(({ field }) => field), ['query', 'network']);
  assert.equal(changed.layer1Sdk.code, 'QuoteNetworkMismatch');
});

test('a custom reference hash and an explicit USDC SAC are supported', async () => {
  const approved = { ...descriptor, query: 'tier=pro', asset: evidence.httpX402UsdcVault.tokenSac };
  const result = await evaluateCandidateOrder({ query: '?tier=pro', asset: 'USDC' }, approved);
  assert.equal(result.hash, computePurchaseCommitment(approved));
  assert.equal(result.matchesApprovedHash, true);
  assert.equal(result.layer1Sdk.allowed, true);
});

const currentLedger = 6282076;
const rpcFixture = {
  getLatestLedger: async () => ({ sequence: currentLedger }),
  async getAccount(address) {
    assert.equal(address, evidence.vault.merchant);
    return new sdk.Account(address, '123');
  },
};

test('constructs a real, unsigned register_invoice XDR with the original Testnet fixture', async () => {
  const { tx, xdr, hash, amountStroops, head, expiryLedger } = await buildCandidateSimulationTx(sdk, rpcFixture, {
    query: '?tier=pro',
  });
  assert.equal(hash, evidence.comparison.cases[1].hash);
  assert.equal(amountStroops, '15000000');
  assert.equal(head, currentLedger);
  assert.equal(expiryLedger, currentLedger + 200);
  const decoded = sdk.TransactionBuilder.fromXDR(xdr, sdk.Networks.TESTNET);
  assert.equal(decoded.toXDR(), tx.toXDR());
  assert.equal(decoded.signatures.length, 0);
  assert.equal(decoded.source, evidence.vault.merchant);
  assert.equal(decoded.sequence, '124');
  assert.equal(decoded.operations.length, 1);
  const expected = new sdk.Contract(evidence.vault.contractId).call('register_invoice',
    ...[
      [evidence.vault.merchant, 'address'], [BigInt(amountStroops), 'i128'], [Buffer.from(hash, 'hex'), 'bytes'],
      [expiryLedger, 'u32'], [BigInt(evidence.comparison.nonce), 'u64'], [Buffer.from(evidence.mandate.mandateId, 'hex'), 'bytes'],
    ].map(([value, type]) => sdk.nativeToScVal(value, { type })));
  const expectedTx = new sdk.TransactionBuilder(new sdk.Account(decoded.source, '123'), {
    fee: '1000000', networkPassphrase: sdk.Networks.TESTNET, timebounds: decoded.timeBounds,
  }).addOperation(expected).build();
  assert.equal(xdr, expectedTx.toXDR());
});

test('handles an unfunded payee and a fixture expiry close to the current ledger', async () => {
  const result = await buildCandidateSimulationTx(sdk, rpcFixture, ATTACK_PRESETS[4].order, {
    mandateExpiry: currentLedger + 1,
  });
  assert.equal(result.tx.source, evidence.vault.merchant);
  assert.equal(result.expiryLedger, currentLedger + 1);
  assert.equal(result.hash, (await evaluateCandidateOrder(ATTACK_PRESETS[4].order)).hash);
});

test('invalid prices and expired fixtures cannot produce an envelope', async () => {
  await assert.rejects(buildCandidateSimulationTx(sdk, {}, { priceXLM: 0 }), /InvalidQuoteAmount/);
  await assert.rejects(buildCandidateSimulationTx(sdk, rpcFixture, {}, { mandateExpiry: currentLedger }), /expired/);
});

for (const [id, statuses] of [
  ['happy-path', ['ok', 'ok', 'ok', 'ok', 'ok']],
  ['http-503-recovery', ['ok', 'ok', 'ok', 'recovered', 'recovered']],
  ['asset-bait-blocked', ['ok', 'ok', 'ok', 'blocked', 'blocked']],
]) {
  test(`MCP walkthrough · ${id}`, () => {
    assert.ok(MCP_SCENARIOS.some((scenario) => scenario.id === id));
    const steps = runMcpWalkthrough(id);
    assert.deepEqual(steps.map(({ tool }) => tool),
      ['catalog_list', 'mandate_status', 'check_purchase', 'guarded_fetch', 'verify_receipt']);
    assert.deepEqual(steps.map(({ status }) => status), statuses);
    const blocked = id === 'asset-bait-blocked';
    assert.equal(steps[1].explorerTxHash, blocked ? evidence.mandate.txHash : evidence.httpX402UsdcVault.mandateTxHash);
    assert.equal(steps[3].explorerTxHash, blocked ? null : evidence.httpX402UsdcVault.settleTxHash);
    assert.equal(steps[4].explorerTxHash, steps[3].explorerTxHash);
    if (blocked) assert.equal(steps[4].request, null);
    else assert.equal(steps[4].response.result.safeToRetryWithoutPaying, true);
  });
}

test('online scorecard adds only reported passes', () => {
  const result = formatJudgeScorecard({
    vaultOk: true, comparisonPassed: 3, capabilitiesPassed: 5, drillsBlocked: 10, chaosHeld: 12, ledger: currentLedger,
  });
  assert.equal(result.passedChecks, 31);
  assert.equal(result.headline, `31 / 31 Verified · Ledger #${currentLedger}`);
  assert.equal(result.json.totalChecks, 31);
  assert.equal(formatJudgeScorecard({}).passedChecks, 0);
  assert.equal(formatJudgeScorecard({ comparisonPassed: 40, drillsBlocked: -10 }).passedChecks, 3);
});

test('offline scorecard ignores supplied live counts and tracks hash separately', () => {
  const result = formatJudgeScorecard({
    mode: 'offline', vaultOk: true, comparisonPassed: 3, capabilitiesPassed: 5,
    drillsBlocked: 10, chaosHeld: 12, ledger: currentLedger, localHashVerified: true,
  });
  assert.equal(result.totalChecks, 31);
  assert.equal(result.passedChecks, 12);
  assert.equal(result.ledger, null);
  assert.equal(result.json.liveChecksPending, 19);
  assert.equal(result.json.localHashVerified, true);
  assert.deepEqual(result.json.checks.map(({ passed }) => passed), [null, null, null, null, 12]);
  assert.match(result.markdown, /12 \/ 12 Offline Chaos Checks Held/);
  assert.doesNotMatch(result.markdown, /31 \/ 31/);
});
