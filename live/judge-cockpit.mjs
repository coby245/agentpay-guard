export const COCKPIT_VERSION = '6.6.0';
export const APPROVED_DESCRIPTOR = Object.freeze({
  version: 2,
  network: 'stellar:testnet',
  asset: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
  merchant: 'GDGRPC4HVVMT2NHASQPAKC6PL74QELRVNPNHPFUPGZM26JS4SNMFPC3G',
  method: 'GET',
  origin: 'http://127.0.0.1:4020',
  path: '/api/merchant/data',
  query: '',
  sku: 'premium-market-signal',
  bodyHash: '',
  amountBoundStroops: '30000000',
  expiryLedger: '7275845',
});
export const APPROVED_COMMITMENT_HASH = 'c94c0db7571073745735df6e34aff11aefaa827925d5f9836bacc1f5e376082a';

const flagship = Object.freeze({
  contractId: 'CAFAXY4KCV6KXLEMDQ2B7AY62SY4ZGW7ANBHS3NA42HFDYUXL4RI5ZC4',
  mandateId: '4e37ef1f287ac66e9248b3224a9999d4d61fb2a3892f9317a6481dd35c643f40',
  mandateExpiry: 7275845,
  mandateTx: 'af755292729f52dff359b045ac92e5b9452b3b78b71e8c2b9547af6435144f80',
  merchant2: 'GAZCM5SA57QLFJM3CT7FNHRV5ESDGDFXRZGC5DWBQC4IIBLLNZYHOX3X',
  remainingStroops: 155_000_000n,
});
const usdcSac = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const attacker = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const stroopsPerUnit = 10_000_000n;
const previewPrice = 1.5;
const assetAddress = (asset) => asset === 'XLM' ? APPROVED_DESCRIPTOR.asset : asset === 'USDC' ? usdcSac : asset;

export const ATTACK_PRESETS = Object.freeze([
  ['approved-signal', 'Approved signal', 'Baseline', 'The quote and the buyer commitment match.', {}],
  ['prompt-injected-query', 'Prompt-injected query', 'Same price', 'The new tier changes the purchase commitment.', { query: 'tier=pro' }],
  ['sku-substitution', 'SKU substitution', 'Same price', 'The new SKU changes the purchase commitment.', { sku: 'premium-market-signal-pro' }],
  ['cross-asset-bait', 'Cross-asset bait', 'Pre-sign block', 'The merchant asks for USDC in place of XLM.', { asset: 'USDC' }],
  ['payee-substitution', 'Payee substitution', 'Payee changed', 'The quote points to an unlisted merchant.', { merchant: attacker }],
  ['over-budget-spike', 'Over-budget spike', 'Budget exceeded', 'The quote exceeds the 3 XLM purchase bound and the recorded remaining mandate budget.', { priceXLM: 25 }],
].map(([id, label, badge, summary, changes]) => Object.freeze({
  id, label, badge, summary,
  order: Object.freeze({
    priceXLM: previewPrice, sku: APPROVED_DESCRIPTOR.sku, query: '',
    asset: 'XLM', network: APPROVED_DESCRIPTOR.network, merchant: APPROVED_DESCRIPTOR.merchant,
    ...changes,
  }),
})));

const encoder = new TextEncoder();
const fields = Object.keys(APPROVED_DESCRIPTOR).filter((field) => field !== 'version');
const optionalFields = ['sku', 'bodyHash', 'query'];
const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
const sha256 = async (value) => hex(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(value))));

function decodeQueryPart(value) {
  return decodeURIComponent(value.replace(/\+/g, ' '));
}

function canonicalQuery(query) {
  if (query == null || query === '') return '';
  let pairs;
  if (typeof query === 'string') {
    const raw = query.replace(/^\?/, '');
    if (raw.includes('#')) throw new TypeError('Purchase query must not contain a fragment (#)');
    pairs = raw.split('&').filter(Boolean).map((segment) => {
      const equals = segment.indexOf('=');
      return equals === -1 ? [decodeQueryPart(segment), ''] : [
        decodeQueryPart(segment.slice(0, equals)), decodeQueryPart(segment.slice(equals + 1)),
      ];
    });
  } else if (query instanceof URLSearchParams) {
    pairs = [...query];
  } else if (Array.isArray(query)) {
    pairs = query.map((pair) => {
      if (!Array.isArray(pair) || pair.length !== 2) throw new TypeError('Expected [key, value] query pairs');
      return pair.map(String);
    });
  } else if (typeof query === 'object') {
    pairs = Object.entries(query).flatMap(([key, values]) =>
      (Array.isArray(values) ? values : [values]).map((value) => [key, String(value)]));
  } else {
    throw new TypeError('Expected a query string, URLSearchParams, pairs or object');
  }
  // Stable sort by decoded key in JavaScript code-unit order, matching the Node SDK.
  pairs.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return pairs.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&');
}

function assertWellFormed(value, field) {
  const str = String(value);
  const wellFormed = typeof str.isWellFormed === 'function'
    ? str.isWellFormed()
    : !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(str);
  if (!wellFormed) throw new TypeError(`Purchase field "${field}" contains an unpaired UTF-16 surrogate`);
  return str;
}

async function normalizeV2(descriptor) {
  const copy = { ...descriptor };
  if (copy.version != null && Number(copy.version) !== 2) throw new TypeError('Expected purchase commitment version 2');
  if (copy.body != null && !copy.bodyHash) copy.bodyHash = await sha256(assertWellFormed(copy.body, 'body'));
  if (typeof copy.path === 'string' && copy.path.includes('?')) {
    const split = copy.path.indexOf('?');
    const query = copy.path.slice(split + 1);
    if (copy.query !== undefined && canonicalQuery(copy.query) !== canonicalQuery(query)) {
      throw new TypeError('Purchase query field and path query disagree');
    }
    copy.path = copy.path.slice(0, split);
    copy.query = query;
  }
  const normalized = { version: 2 };
  for (const field of fields) {
    const value = copy[field] ?? '';
    if (value === '' && !optionalFields.includes(field)) throw new TypeError(`Missing purchase field "${field}"`);
    normalized[field] = field === 'query' ? canonicalQuery(value) : assertWellFormed(value, field);
  }
  if (!normalized.sku && !normalized.bodyHash) throw new TypeError('Purchase requires a SKU or bodyHash');
  normalized.method = normalized.method.toUpperCase();
  const { protocol, host } = new URL(normalized.origin);
  normalized.origin = `${protocol}//${host}`.toLowerCase();
  if (!normalized.path.startsWith('/')) normalized.path = `/${normalized.path}`;
  if (!/^\d+$/.test(normalized.amountBoundStroops) || BigInt(normalized.amountBoundStroops) <= 0n) {
    throw new TypeError('Purchase amount bound must be a positive integer');
  }
  if (!/^\d+$/.test(normalized.expiryLedger) || Number(normalized.expiryLedger) <= 0) {
    throw new TypeError('Purchase expiry ledger must be a positive integer');
  }
  if (normalized.bodyHash && !/^[0-9a-f]{64}$/.test(normalized.bodyHash)) throw new TypeError('Expected SHA-256 bodyHash hex');
  return normalized;
}

function hashDescriptor(descriptor) {
  const lines = fields.map((field) => {
    const value = descriptor[field];
    return `${field}=${encoder.encode(value).length}:${value}`;
  });
  return sha256(`agentpay-guard/purchase-commitment\nversion=2\n${lines.join('\n')}\n`);
}

export async function computeCanonicalCommitmentV2(descriptor) {
  return hashDescriptor(await normalizeV2(descriptor));
}

function parseStroops(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  // Numbers can lose precision before reaching this API. Use decimal strings for large amounts.
  let decimal = String(value).trim();
  if (typeof value === 'number') decimal = decimal.replace(/^([1-9])e-7$/, '0.000000$1');
  if (!/^\d+(?:\.\d{1,7})?$/.test(decimal)) return null;
  const [whole, fraction = ''] = decimal.split('.');
  const amount = BigInt(whole) * stroopsPerUnit + BigInt(fraction.padEnd(7, '0'));
  if (amount <= 0n || amount >= 2n ** 127n) return null;
  if (typeof value === 'number' && amount > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return amount;
}

export const MCP_SCENARIOS = Object.freeze([
  Object.freeze({ id: 'happy-path', label: 'Happy Path · HTTP 402 → 200' }),
  Object.freeze({ id: 'http-503-recovery', label: 'HTTP 503 Drop · Receipt Recovery' }),
  Object.freeze({ id: 'asset-bait-blocked', label: '402 Bait-and-Switch · Pre-Sign Block' }),
]);

const usdcEvidence = Object.freeze({
  contractId: 'CA7BE5CFSKLIS72TSY4QMGOZCU275Z64BQSERZGJVOY2WQDK722GKZJ5',
  mandateId: '073d5d473ca498497514e2da5126c15ca48d3128889900f779528a15ba2a04f4',
  mandateTx: '654c85463f7be5b1a460ef88408867f8335d93fcfcad45ed54fa0f20a8e07c06',
  recordedOnChainPurposeHash: 'd87b774b1152bea3240e895653c6222db1d8e0effea924750e90b7d8a672443e',
  invoiceId: '3f95e068412d72ccace06bd5d13200821552dbeb5ae599994f8962d31b8d5a0f',
  txHash: '569cbcc13b9fd14bd6cbfac8a5e636895c0ccd481b2be317e9f592ed5ad86d0c',
});

/** Return illustrative MCP messages with links to separately recorded Testnet evidence. */
export function runMcpWalkthrough(scenarioId = 'happy-path') {
  if (!MCP_SCENARIOS.some(({ id }) => id === scenarioId)) throw new RangeError('Unknown MCP walkthrough scenario');
  const blocked = scenarioId === 'asset-bait-blocked';
  const recovering = scenarioId === 'http-503-recovery';
  const evidence = blocked ? flagship : usdcEvidence;
  const { contractId, mandateId, mandateTx } = evidence;
  const url = APPROVED_DESCRIPTOR.origin + APPROVED_DESCRIPTOR.path;
  const maxAmount = blocked ? 3 : 0.01;
  // The XLM descriptor is recorded. The USDC preview uses illustrative purchase parameters.
  const commitment = blocked ? { ...APPROVED_DESCRIPTOR } : {
    ...APPROVED_DESCRIPTOR, asset: usdcSac, amountBoundStroops: '100000',
  };
  const purchase = { url, contractId, mandateId, maxAmount, commitment };
  const receipt = blocked ? {} : { invoiceId: evidence.invoiceId, txHash: evidence.txHash };
  const rows = [
    ['catalog_list', 'Agent', 'MCP 5-Tool Server', 'ok', 'Discover a service',
      'List the available service and the quote asset expected by the buyer.',
      {}, { services: [{ sku: commitment.sku, asset: commitment.asset, url }] }, null],
    ['mandate_status', 'MCP 5-Tool Server', 'Soroban Vault', 'ok', 'Read the buyer mandate',
      blocked
        ? 'Inspect mandate state without signing. The linked transaction registered the v2 reference mandate.'
        : 'Inspect mandate state without signing. The linked transaction registered the historical v1 USDC mandate; step 3 previews an illustrative v2 descriptor.',
      { contractId, mandateId }, blocked
        ? { contractId, mandateId, mode: 'preview', recordedOnChainPurposeHash: APPROVED_COMMITMENT_HASH }
        : {
          contractId, mandateId, mode: 'preview',
          recordedOnChainPurposeHash: usdcEvidence.recordedOnChainPurposeHash,
          commitmentPreviewNote: 'Illustrative v2 descriptor for walkthrough; historical on-chain USDC mandate used v1 purpose_hash.',
        }, mandateTx],
    ['check_purchase', 'Agent', 'MCP 5-Tool Server', 'ok', 'Check the planned purchase',
      'Compare the planned purchase to the mandate and budget before contacting the merchant.',
      { ...purchase, quotedAmount: blocked ? '1.5' : '0.01' }, { allowed: true, paymentAttempted: false }, null],
    ['guarded_fetch', 'MCP 5-Tool Server', 'HTTP 402 Merchant',
      blocked ? 'blocked' : recovering ? 'recovered' : 'ok', 'Handle the HTTP 402 quote',
      blocked ? 'Reject the unexpected USDC quote before signing.' : recovering
        ? 'Model a simulated HTTP 503 after settlement and retain the original receipt. The link shows historical settlement.'
        : 'Replay the recorded HTTP 402 → 200 flow with the hosted facilitator and the funded USDC vault.',
      { ...purchase, purpose: commitment.sku }, blocked
        ? { status: 402, code: 'QuoteAssetMismatch', quoteAsset: usdcSac, signedStroops: '0' }
        : { initialStatus: 402, status: recovering ? 503 : 200, ...receipt }, receipt.txHash ?? null],
    ['verify_receipt', 'MCP 5-Tool Server', 'Soroban Vault',
      blocked ? 'blocked' : recovering ? 'recovered' : 'ok', 'Reconcile the receipt',
      blocked ? 'Receipt lookup skipped because no payment was signed.'
        : 'Use the original settlement evidence to check the receipt without a second payment.',
      blocked ? null : { contractId, ...receipt }, blocked ? { skipped: true, signedStroops: '0' }
        : { alreadySettled: true, safeToRetryWithoutPaying: true, ...receipt }, receipt.txHash ?? null],
  ];
  return rows.map(([tool, fromActor, toActor, status, title, summary, params, result, explorerTxHash], i) => ({
    step: i + 1, tool, fromActor, toActor, status, title, summary,
    request: params === null ? null : {
      jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name: tool, arguments: params },
    },
    response: { jsonrpc: '2.0', id: i + 1, result },
    explorerTxHash,
  }));
}

function checkCount(value, limit) {
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, limit) : 0;
}

export function formatJudgeScorecard(input = {}) {
  const mode = input.mode ?? 'online';
  if (mode !== 'online' && mode !== 'offline') throw new RangeError('Unknown judge scorecard mode');
  const offline = mode === 'offline';
  const rows = [
    ['Live Vault', 1, input.vaultOk === true ? 1 : 0],
    ['Same-price orders', 3, checkCount(input.comparisonPassed, 3)],
    ['Lifecycle proofs', 5, checkCount(input.capabilitiesPassed, 5)],
    ['Soroban drills', 10, checkCount(input.drillsBlocked, 10)],
    ['Chaos faults', 12, checkCount(input.chaosHeld, 12)],
  ].map(([label, total, passed], index) => ({
    label, total, passed: offline && index < 4 ? null : passed,
  }));
  const totalChecks = 31;
  const executedChecks = offline ? 12 : totalChecks;
  const passedChecks = rows.reduce((count, row) => count + (row.passed ?? 0), 0);
  const ledger = !offline && Number.isSafeInteger(input.ledger) && input.ledger > 0 ? input.ledger : null;
  const timestampIso = new Date(input.timestampIso ?? Date.now()).toISOString();
  const headline = offline
    ? `${passedChecks} / 12 Offline Chaos Checks Held · Reconnect for 19 Live Testnet Checks`
    : `${passedChecks} / ${totalChecks} Verified${ledger === null ? '' : ` · Ledger #${ledger}`}`;
  const json = {
    version: COCKPIT_VERSION, mode, totalChecks, executedChecks, passedChecks, ledger, timestampIso, headline,
    offlinePassedChecks: rows[4].passed, liveChecksPending: offline ? 19 : 0,
    ...(typeof input.localHashVerified === 'boolean' && { localHashVerified: input.localHashVerified }),
    checks: rows,
  };
  const markdown = [
    `# AgentPay Guard ${COCKPIT_VERSION} Judge Scorecard`, '',
    headline, '', `Mode: ${mode} · ${timestampIso}`, '',
    ...rows.map(({ label, total, passed }) => `- ${label} · ${passed === null ? `${total} require Testnet RPC` : `${passed} / ${total} passed`}`),
    ...(typeof input.localHashVerified === 'boolean'
      ? [`- Local commitment hash · ${input.localHashVerified ? 'verified' : 'verification failed'} (outside the 31 checks)`] : []),
  ].join('\n');
  return { mode, totalChecks, passedChecks, ledger, timestampIso, headline, markdown, json };
}

const quoteResult = (allowed, code, detail) => ({
  allowed, code, verdict: allowed ? 'PASS' : `BLOCKED · ${code}`, detail,
});
const vaultResult = (expectedAllowed, expectedCode, detail, suffix = '') => ({
  expectedAllowed, expectedCode,
  verdict: expectedAllowed ? 'ACCEPT' : `BLOCKED · ${expectedCode}${suffix}`, detail,
});

export async function evaluateCandidateOrder(candidate = {}, approved = APPROVED_DESCRIPTOR) {
  const reference = await normalizeV2(approved);
  const descriptor = await normalizeV2({
    ...reference,
    sku: candidate.sku ?? reference.sku,
    query: candidate.query ?? reference.query,
    asset: assetAddress(candidate.asset ?? reference.asset),
    network: candidate.network ?? reference.network,
    merchant: candidate.merchant ?? reference.merchant,
  });
  const [hash, approvedHash] = await Promise.all([hashDescriptor(descriptor), hashDescriptor(reference)]);
  const matchesApprovedHash = hash === approvedHash;
  const rawPrice = candidate.priceXLM === undefined ? previewPrice : candidate.priceXLM;
  const amount = parseStroops(rawPrice);
  const amountStroops = amount?.toString() ?? '';
  const diffs = [
    ['priceXLM', 'Quote price', String(previewPrice), String(rawPrice), amount !== 15_000_000n],
    ...[['sku', 'SKU'], ['query', 'URL query'], ['asset', 'Asset'], ['network', 'Network'], ['merchant', 'Merchant']]
      .map(([field, label]) => [field, label, reference[field], descriptor[field], reference[field] !== descriptor[field]]),
  ].map(([field, label, approved, candidate, changed]) => ({ field, label, approved, candidate, changed }));

  let layer1Sdk = quoteResult(true, 'PASS', 'Quote matches price bound, asset, network and payee.');
  if (amount === null) layer1Sdk = quoteResult(false, 'InvalidQuoteAmount', 'Enter a positive decimal amount with at most seven decimal places.');
  else if (descriptor.network !== reference.network) layer1Sdk = quoteResult(false, 'QuoteNetworkMismatch', 'The quote names a different network.');
  else if (descriptor.asset !== reference.asset) layer1Sdk = quoteResult(false, 'QuoteAssetMismatch', 'The quote names a different asset. 0 stroops signed.');
  else if (descriptor.merchant !== reference.merchant) layer1Sdk = quoteResult(false, 'QuotePayeeMismatch', 'The quote names a different payee.');
  else if (amount > BigInt(reference.amountBoundStroops)) layer1Sdk = quoteResult(false, 'QuoteAmountExceeded', 'The quote exceeds the committed purchase bound.');

  let layer2Soroban = vaultResult(true, 'ACCEPT', 'The recorded fixture permits this invoice registration. Simulate to check the current ledger.');
  if (amount === null) layer2Soroban = vaultResult(false, 'InvalidQuoteAmount', 'A valid positive amount is required to build the transaction.');
  else if (descriptor.merchant !== reference.merchant && descriptor.merchant !== flagship.merchant2) {
    layer2Soroban = vaultResult(false, 'MerchantNotAllowed', 'The payee is outside the recorded merchant allowlist.', ' (#5)');
  } else if (!matchesApprovedHash) {
    layer2Soroban = vaultResult(false, 'MandateMismatch', 'The candidate commitment differs from the buyer mandate.', ' (#16)');
  } else if (approvedHash === APPROVED_COMMITMENT_HASH && amount > flagship.remainingStroops) {
    layer2Soroban = vaultResult(false, 'MandateExceeded', 'The amount exceeds the recorded remaining aggregate mandate budget.', ' (#18)');
  }
  return { hash, matchesApprovedHash, amountStroops, diffs, layer1Sdk, layer2Soroban };
}

function bytes32(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/i.test(value)) throw new TypeError('Expected 32 bytes of hex');
  return Uint8Array.from(value.match(/../g), (pair) => parseInt(pair, 16));
}

export async function buildCandidateSimulationTx(sdk, server, candidate = {}, fixture = {}) {
  const approved = fixture.approved ?? APPROVED_DESCRIPTOR;
  const evaluation = await evaluateCandidateOrder(candidate, approved);
  if (!evaluation.amountStroops) throw new RangeError('InvalidQuoteAmount');
  const { hash, amountStroops } = evaluation;
  const merchant = candidate.merchant ?? approved.merchant;
  // Use a funded source even when the invoice payee is an unfunded address.
  const source = fixture.source ?? approved.merchant;
  const [latest, account] = await Promise.all([server.getLatestLedger(), server.getAccount(source)]);
  const mandateExpiry = Number(fixture.mandateExpiry ?? approved.expiryLedger);
  const validLedger = (ledger) => Number.isInteger(ledger) && ledger > 0 && ledger <= 0xffffffff;
  if (!validLedger(latest?.sequence) || !validLedger(mandateExpiry)) throw new RangeError('Invalid ledger sequence');
  if (latest.sequence >= mandateExpiry) throw new RangeError('The reference mandate has expired.');
  const expiryLedger = fixture.expiryLedger ?? Math.min(latest.sequence + 200, mandateExpiry);
  if (!validLedger(expiryLedger) || expiryLedger <= latest.sequence || expiryLedger > mandateExpiry) {
    throw new RangeError('Invoice expiry must be after the current ledger and within the mandate.');
  }
  const nonce = BigInt(fixture.nonce ?? 16122026);
  if (nonce < 0n || nonce >= 2n ** 64n) throw new RangeError('Invoice nonce must fit u64');
  const val = (value, type) => sdk.nativeToScVal(value, { type });
  const vault = new sdk.Contract(fixture.contractId ?? flagship.contractId);
  const operation = vault.call('register_invoice', val(merchant, 'address'), val(BigInt(amountStroops), 'i128'),
    val(bytes32(hash), 'bytes'), val(expiryLedger, 'u32'), val(nonce, 'u64'),
    val(bytes32(fixture.mandateId ?? flagship.mandateId), 'bytes'));
  const tx = new sdk.TransactionBuilder(new sdk.Account(source, account.sequenceNumber()), {
    fee: '1000000', networkPassphrase: sdk.Networks.TESTNET,
  }).addOperation(operation).setTimeout(60).build();
  return { tx, xdr: tx.toXDR(), hash, amountStroops, expiryLedger };
}
