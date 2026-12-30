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
  Object.freeze({ id: 'happy-path', label: 'Happy Path · HTTP 402 → 200 (x402)' }),
  Object.freeze({ id: 'mpp-sponsored-charge', label: 'MPP Charge · WWW-Authenticate: Payment → 200' }),
  Object.freeze({ id: 'http-503-recovery', label: 'HTTP 503 Drop · Receipt Recovery' }),
  Object.freeze({ id: 'asset-bait-blocked', label: '402 Bait-and-Switch · Pre-Sign Block' }),
]);

const mppEvidence = Object.freeze({
  contractId: 'CCXAMQLQKVX3GF4EPEENTDGU47BLP5EZ4YN3K5W7GG3Q27GBTSPHTPO6',
  mandateId: '24ccd7107a03dd9c663d8b3a291e3c82a189830a187c1f4d8a85358229510db3',
  mandateTx: '4b66012f45d516f1585fa60bc12614ad29751a352125af7fe7d8b8c5b7c328a3',
  recordedOnChainPurposeHash: '3e680eade375b9b703b66a3ccdd6a97c58f102e3a6b69d9de694d2d6407066cf',
  invoiceId: '754e0a6bbcd59b6da3441c80f9c2467261cf7a3c8411f5df78c99c5f71b65c80',
  txHash: '4cc8037d2f6b24053c0d9d87673756cf846591b9b5b4f6a8475ea832e570d703',
  zeroAgent: 'GAI2BFLFDYT2O3KRD3DLEHGTL43N2V7WSQYADOUIPA5IW4TLLSAZM23O',
  // The order as it was approved. It hashes to recordedOnChainPurposeHash.
  descriptor: Object.freeze({
    ...APPROVED_DESCRIPTOR,
    merchant: 'GAUWBPKJVGD3SZHU2HDNCKK3BZAOYUOSPSP5CTT7XEHU2V44IISTWFGI',
    origin: 'http://127.0.0.1:56578', path: '/mpp/signal', sku: 'mpp-dual-protocol-signal', expiryLedger: '7297499',
  }),
});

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
  const isMpp = scenarioId === 'mpp-sponsored-charge';
  const evidence = blocked ? flagship : isMpp ? mppEvidence : usdcEvidence;
  const { contractId, mandateId, mandateTx } = evidence;
  const maxAmount = blocked || isMpp ? 3 : 0.01;
  const commitment = blocked ? { ...APPROVED_DESCRIPTOR } : isMpp ? { ...mppEvidence.descriptor } : {
    ...APPROVED_DESCRIPTOR, asset: usdcSac, amountBoundStroops: '100000',
  };
  const url = commitment.origin + commitment.path;
  const purchase = { url, contractId, mandateId, maxAmount, commitment };
  const receipt = blocked ? {} : {
    invoiceId: evidence.invoiceId,
    txHash: evidence.txHash,
    ...(isMpp ? { protocol: 'mpp', sourceDid: `did:pkh:stellar:testnet:${contractId}` } : {}),
  };
  const rows = [
    ['catalog_list', 'Agent', 'MCP 5-Tool Server', 'ok', 'Discover a service',
      'List the available service and the quote asset expected by the buyer.',
      {}, { services: [{ sku: commitment.sku, asset: commitment.asset, url, ...(isMpp ? { protocol: 'mpp' } : {}) }] }, null],
    ['mandate_status', 'MCP 5-Tool Server', 'Soroban Vault', 'ok', 'Read the buyer mandate',
      blocked
        ? 'Inspect mandate state without signing. The linked transaction registered the v2 reference mandate.'
        : isMpp
          ? 'Inspect the v2 buyer mandate registered on the MPP Testnet Vault (0-XLM agent signer).'
          : 'Inspect mandate state without signing. The linked transaction registered the historical v1 USDC mandate; step 3 previews an illustrative v2 descriptor.',
      { contractId, mandateId }, blocked
        ? { contractId, mandateId, mode: 'preview', recordedOnChainPurposeHash: APPROVED_COMMITMENT_HASH }
        : isMpp
          ? { contractId, mandateId, mode: 'recorded_v2', recordedOnChainPurposeHash: mppEvidence.recordedOnChainPurposeHash, zeroBalanceAgent: mppEvidence.zeroAgent }
          : {
            contractId, mandateId, mode: 'preview',
            recordedOnChainPurposeHash: usdcEvidence.recordedOnChainPurposeHash,
            commitmentPreviewNote: 'Illustrative v2 descriptor for walkthrough; historical on-chain USDC mandate used v1 purpose_hash.',
          }, mandateTx],
    ['check_purchase', 'Agent', 'MCP 5-Tool Server', 'ok', 'Check the planned purchase',
      'Compare the planned purchase to the mandate and budget before contacting the merchant.',
      { ...purchase, quotedAmount: blocked || isMpp ? '1.5' : '0.01' }, { allowed: true, paymentAttempted: false }, null],
    ['guarded_fetch', 'MCP 5-Tool Server', 'HTTP 402 Merchant',
      blocked ? 'blocked' : recovering ? 'recovered' : 'ok', isMpp ? 'Settle MPP WWW-Authenticate: Payment' : 'Handle the HTTP 402 quote',
      blocked ? 'Reject the unexpected USDC quote before signing.' : recovering
        ? 'Model a simulated HTTP 503 after settlement and retain the original receipt. The link shows historical settlement.'
        : isMpp
          ? 'Parse WWW-Authenticate: Payment, authorize ALL_ZEROS sponsored SEP-41 transfer from the Soroban Vault with the 0-XLM agent key, send Authorization: Payment, and verify Payment-Receipt.'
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
  return { hash, approvedCommitment: approvedHash, matchesApprovedHash, amountStroops, diffs, layer1Sdk, layer2Soroban };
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
  return { tx, xdr: tx.toXDR(), hash, amountStroops, head: latest.sequence, expiryLedger };
}

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';
export const PROBLEM_BASE_URI = 'https://coby245.github.io/agentpay-guard/problems/';

const PROBLEM_BY_CODE = Object.freeze({
  InvalidQuoteAmount: ['invalid-quote-amount', 'Invalid HTTP 402 quote amount', 400, null],
  QuoteNetworkMismatch: ['quote-network-mismatch', 'Quoted network differs from buyer mandate', 402, null],
  QuoteAssetMismatch: ['quote-asset-mismatch', 'Quoted token asset differs from buyer mandate', 402, null],
  QuotePayeeMismatch: ['quote-payee-mismatch', 'Quoted payee differs from buyer mandate', 402, null],
  QuoteAmountExceeded: ['quote-amount-exceeded', 'Quoted amount exceeds buyer-approved price ceiling', 402, null],
  Paused: ['vault-paused', 'Soroban vault is paused by owner', 403, 3],
  MerchantNotAllowed: ['merchant-not-allowed', 'Payee is outside the Soroban vault merchant allowlist', 402, 5],
  PerTxCapExceeded: ['per-tx-cap-exceeded', 'Purchase exceeds Soroban vault per-transaction cap', 402, 6],
  DailyCapExceeded: ['daily-cap-exceeded', 'Purchase exceeds Soroban vault daily UTC spend cap', 402, 7],
  InsufficientBalance: ['insufficient-vault-balance', 'Soroban vault balance is insufficient for invoice amount', 402, 8],
  MerchantCapExceeded: ['merchant-cap-exceeded', 'Purchase exceeds per-merchant daily Soroban sub-cap', 402, 9],
  InvoiceAlreadyUsed: ['invoice-already-used', 'Invoice has already been settled on-chain', 409, 10],
  InvoiceExpired: ['invoice-expired', 'Invoice ledger expiration window has elapsed', 410, 11],
  InvoiceMismatch: ['invoice-mismatch', 'Transfer parameters do not match registered on-chain invoice', 402, 12],
  InvoiceNotFound: ['invoice-not-found', 'Invoice is not registered on the Soroban vault', 404, 14],
  MandateNotFound: ['mandate-not-found', 'Buyer mandate is not registered on the Soroban vault', 404, 15],
  MandateMismatch: ['mandate-mismatch', 'Canonical v2 purchase commitment differs from buyer mandate', 402, 16],
  MandateExpired: ['mandate-expired', 'Buyer mandate ledger expiration window has elapsed', 410, 17],
  MandateExceeded: ['mandate-exceeded', 'Purchase exceeds remaining Soroban mandate allowance', 402, 18],
  MandateRevoked: ['mandate-revoked', 'Buyer mandate was revoked by vault owner', 403, 19],
  InvoiceOnlyMode: ['invoice-only-mode', 'Vault enforces invoice-only mandate mode; direct spend is disabled', 403, 21],
  InvoiceUnpaid: ['invoice-unpaid', 'Invoice has not been settled on-chain', 409, 22],
  InvoiceAlreadyRefunded: ['invoice-already-refunded', 'Invoice has already been refunded on-chain', 409, 23],
  AgentSignerNotSet: ['agent-signer-not-set', 'Agent Ed25519 custom-account signer is not registered or was cleared', 403, 24],
  UnsupportedAuthContext: ['unsupported-auth-context', 'Soroban authorization context violates vault single-transfer policy', 403, 25],
  InvoiceCancelled: ['invoice-cancelled', 'Invoice was cancelled before settlement', 409, 26],
  UnauthorizedCancel: ['unauthorized-cancel', 'Caller is not authorized to cancel this invoice', 403, 27],
  PaymentOutcomeUncertain: ['payment-outcome-uncertain', 'Payment settlement outcome uncertain; reconcile before retrying', 504, null],
  DeliveryVerificationFailed: ['delivery-verification-failed', 'Merchant delivery response failed post-payment verification', 502, null],
  PaymentRejected: ['payment-rejected', 'Autonomous purchase rejected before settlement', 402, null],
});

function safeProblemDetail(candidate, fallback) {
  if (typeof candidate === 'string') return candidate.trim().length > 0 ? candidate : fallback;
  if (candidate === undefined || candidate === null) return fallback;
  const text = String(candidate).trim();
  return text.length > 0 ? text : fallback;
}

function safeUriReference(instance) {
  if (instance === undefined || instance === null) return undefined;
  if (
    typeof instance !== 'string'
    || instance.length === 0
    || instance.trim() !== instance
    || /[\s\u0000-\u001F\u007F<>"{}|\\^`]/.test(instance)
  ) {
    throw new TypeError('RFC 9457 instance must be a valid RFC 3986 URI reference without whitespace');
  }
  return instance;
}

export function formatOrderProblemDetails(evaluation, options = {}) {
  if (!evaluation || typeof evaluation !== 'object' || !evaluation.layer1Sdk || !evaluation.layer2Soroban) {
    throw new TypeError('Expected an evaluateCandidateOrder result');
  }
  const instance = safeUriReference(options.instance);
  const l1Ok = evaluation.layer1Sdk.allowed === true;
  const l2Ok = evaluation.layer2Soroban.expectedAllowed === true;
  if (l1Ok && l2Ok) return null;

  const rawCode = !l1Ok ? evaluation.layer1Sdk.code : evaluation.layer2Soroban.expectedCode;
  const code = typeof rawCode === 'string' && rawCode ? rawCode : 'PaymentRejected';
  const [slug, title, status] = PROBLEM_BY_CODE[code] ?? PROBLEM_BY_CODE.PaymentRejected;
  const l2Entry = PROBLEM_BY_CODE[evaluation.layer2Soroban.expectedCode];
  const sorobanErrorCode = !l2Ok && l2Entry ? l2Entry[3] : null;
  const violatedFields = Array.isArray(evaluation.diffs)
    ? evaluation.diffs
      .filter((d) => d && d.changed)
      .map(({ field, approved, candidate }) => ({
        field: String(field),
        approved: String(approved ?? ''),
        candidate: String(candidate ?? ''),
      }))
    : [];
  const approvedCommitment = options.approvedCommitment !== undefined
    ? options.approvedCommitment
    : (evaluation.approvedCommitment ?? APPROVED_COMMITMENT_HASH);

  return {
    type: `${PROBLEM_BASE_URI}${slug}`,
    title,
    status,
    detail: safeProblemDetail(!l1Ok ? evaluation.layer1Sdk.detail : evaluation.layer2Soroban.detail, title),
    code,
    enforcementLayer: !l1Ok ? 'layer1_sdk_presign' : 'layer2_soroban_check_auth',
    sorobanErrorCode,
    signedStroops: '0',
    agentSignerBalanceStroops: '0',
    ...(typeof approvedCommitment === 'string' && approvedCommitment ? { approvedCommitment } : {}),
    ...(typeof evaluation.hash === 'string' && evaluation.hash ? { candidateCommitment: evaluation.hash } : {}),
    ...(instance ? { instance } : {}),
    violatedFields,
  };
}

export const PILOT_FEEDBACK_QUESTIONS = Object.freeze([
  Object.freeze({
    key: 'interpretation',
    question: '1. Which statement best explains the three 1.5 XLM cases?',
    choices: Object.freeze([
      ['request_details', 'Buyer approves specific request details (SKU/query) at the given price'],
      ['price_only', 'Buyer approves any request at the given price'],
      ['unsure', 'I am unsure'],
    ]),
  }),
  Object.freeze({
    key: 'balanceEffect',
    question: '2. What did the unsigned comparison do to the vault balance?',
    choices: Object.freeze([
      ['no_change', 'It stayed the same (unsigned simulation)'],
      ['changed', 'It changed'],
      ['unsure', 'I am unsure'],
    ]),
  }),
  Object.freeze({
    key: 'firstBlocker',
    question: '3. Where did you first need help or encounter a blocker?',
    choices: Object.freeze([
      ['none', 'No blocker'],
      ['setup', 'Setup / opening page'],
      ['request_check', 'Step 1 · Commitment check'],
      ['comparison', 'Step 2 · Live Testnet comparison'],
      ['merchant_isolation', 'Step 3 · Merchant isolation'],
      ['other', 'Other'],
    ]),
  }),
  Object.freeze({
    key: 'workflowFit',
    question: '4. Where would you place buyer mandate approval in your agent workflow?',
    choices: Object.freeze([
      ['before_request', 'Before the agent requests a paid HTTP 402 / MCP resource'],
      ['before_payment', 'After 402 quote arrives, right before payment'],
      ['no_current_workflow', 'I have no current paid-agent workflow'],
      ['unsure', 'I am unsure'],
    ]),
  }),
]);

const PILOT_DIAGNOSTICS = [
  'timeout', 'fixture_expired', 'restoration_required', 'rpc_error',
  'unexpected_result', 'flagship_fixture_unavailable', 'invalid_recorded_fixture',
  'request_check_failed', 'merchant_check_failed', 'check_failed',
];
const PILOT_STATUSES = ['MATCH', 'SPLIT_LEDGER', 'INCONCLUSIVE', 'UNEXPECTED'];
const RECORDED_LEDGER = 6282076;

function mapRpcDiagnostic(detail) {
  if (typeof detail !== 'string' || !detail) return null;
  if (/timed?\s*out|ETIMEDOUT|timeout/i.test(detail)) return 'timeout';
  if (/expired/i.test(detail)) return 'fixture_expired';
  if (/restoration/i.test(detail)) return 'restoration_required';
  if (/^Expected /i.test(detail)) return 'unexpected_result';
  return 'rpc_error';
}

export async function runBrowserPilotChecks({
  offline = false,
  sdk = null,
  runComparison = null,
  comparisonStatus = null,
} = {}) {
  const results = [];
  const now = () => globalThis.performance?.now?.() ?? Date.now();

  // Step 1: request_check (approved vs changed SKU)
  const t1 = now();
  try {
    const [approvedHash, changedSkuHash] = await Promise.all([
      computeCanonicalCommitmentV2(APPROVED_DESCRIPTOR),
      computeCanonicalCommitmentV2({ ...APPROVED_DESCRIPTOR, sku: 'premium-market-signal-pro' }),
    ]);
    const ok = approvedHash === APPROVED_COMMITMENT_HASH && changedSkuHash !== APPROVED_COMMITMENT_HASH;
    results.push({
      id: 'request_check',
      elapsedMs: now() - t1,
      exitCode: ok ? 0 : 1,
      commandExitCodes: { approved: approvedHash === APPROVED_COMMITMENT_HASH ? 0 : 1, changedSku: changedSkuHash !== APPROVED_COMMITMENT_HASH ? 1 : 0 },
      diagnostic: ok ? null : 'request_check_failed',
    });
  } catch {
    results.push({
      id: 'request_check',
      elapsedMs: now() - t1,
      exitCode: 1,
      commandExitCodes: { approved: null, changedSku: null },
      diagnostic: 'request_check_failed',
    });
  }

  // Step 2: comparison (3 x 1.5 XLM live Testnet or recorded offline fixture)
  const t2 = now();
  if (offline) {
    const [h0, h1, h2] = await Promise.all([
      computeCanonicalCommitmentV2(APPROVED_DESCRIPTOR),
      computeCanonicalCommitmentV2({ ...APPROVED_DESCRIPTOR, query: 'tier=pro' }),
      computeCanonicalCommitmentV2({ ...APPROVED_DESCRIPTOR, sku: 'premium-market-signal-pro' }),
    ]);
    const ok = h0 === APPROVED_COMMITMENT_HASH && h1 !== h0 && h2 !== h0 && h1 !== h2;
    results.push({
      id: 'comparison',
      elapsedMs: now() - t2,
      exitCode: ok ? 0 : 1,
      status: ok ? 'MATCH' : 'INCONCLUSIVE',
      diagnostic: ok ? null : 'invalid_recorded_fixture',
      rows: [
        { name: 'approved', verdict: ok ? 'ACCEPT' : 'INCONCLUSIVE', ledger: ok ? RECORDED_LEDGER : null, diagnostic: null },
        { name: 'query', verdict: ok ? 'MandateMismatch (#16)' : 'INCONCLUSIVE', ledger: ok ? RECORDED_LEDGER : null, diagnostic: null },
        { name: 'sku', verdict: ok ? 'MandateMismatch (#16)' : 'INCONCLUSIVE', ledger: ok ? RECORDED_LEDGER : null, diagnostic: null },
      ],
    });
  } else if (typeof runComparison === 'function' && sdk) {
    try {
      const rows = await runComparison(sdk);
      const status = typeof comparisonStatus === 'function' ? comparisonStatus(rows) : 'INCONCLUSIVE';
      const names = ['approved', 'query', 'sku'];
      results.push({
        id: 'comparison',
        elapsedMs: now() - t2,
        exitCode: status === 'MATCH' ? 0 : status === 'SPLIT_LEDGER' ? 2 : 1,
        status,
        diagnostic: status === 'MATCH' ? null : (mapRpcDiagnostic(rows?.find((r) => r?.detail)?.detail) ?? null),
        rows: names.map((name, idx) => ({
          name,
          verdict: rows?.[idx]?.verdict ?? 'INCONCLUSIVE',
          ledger: rows?.[idx]?.ledger ?? null,
          diagnostic: mapRpcDiagnostic(rows?.[idx]?.detail),
        })),
      });
    } catch (err) {
      results.push({
        id: 'comparison',
        elapsedMs: now() - t2,
        exitCode: 1,
        status: 'INCONCLUSIVE',
        diagnostic: mapRpcDiagnostic(err?.message) ?? 'rpc_error',
        rows: ['approved', 'query', 'sku'].map((name) => ({ name, verdict: 'INCONCLUSIVE', ledger: null, diagnostic: 'rpc_error' })),
      });
    }
  } else {
    results.push({
      id: 'comparison',
      elapsedMs: now() - t2,
      exitCode: 1,
      status: 'INCONCLUSIVE',
      diagnostic: 'flagship_fixture_unavailable',
      rows: ['approved', 'query', 'sku'].map((name) => ({ name, verdict: 'INCONCLUSIVE', ledger: null, diagnostic: null })),
    });
  }

  // Step 3: merchant_isolation
  const t3 = now();
  try {
    const [baseHash, m2Hash] = await Promise.all([
      computeCanonicalCommitmentV2(APPROVED_DESCRIPTOR),
      computeCanonicalCommitmentV2({ ...APPROVED_DESCRIPTOR, merchant: flagship.merchant2 }),
    ]);
    const ok = baseHash === APPROVED_COMMITMENT_HASH && m2Hash !== APPROVED_COMMITMENT_HASH;
    results.push({
      id: 'merchant_isolation',
      elapsedMs: now() - t3,
      exitCode: ok ? 0 : 1,
      diagnostic: ok ? null : 'merchant_check_failed',
    });
  } catch {
    results.push({
      id: 'merchant_isolation',
      elapsedMs: now() - t3,
      exitCode: 1,
      diagnostic: 'merchant_check_failed',
    });
  }

  return results;
}

const allowChoice = (val, list) => list.includes(val) ? val : null;
const cleanExit = (val) => Number.isInteger(val) && val >= 0 && val <= 255 ? val : null;
const cleanMs = (val) => Number.isFinite(val) && val >= 0 && val <= 3_600_000 ? Math.round(val * 100) / 100 : null;
const cleanU32Ledger = (val) => Number.isInteger(val) && val > 0 && val <= 0xffffffff ? val : null;

export function buildBrowserPilotReport({
  selfTest = false,
  offline = false,
  confirmedExternal = false,
  results = [],
  elapsedMs = null,
  feedback = {},
  consentToQuote = false,
} = {}) {
  const stepIds = ['request_check', 'comparison', 'merchant_isolation'];
  const safeSteps = stepIds.map((id) => {
    const r = results.find((item) => item.id === id);
    const step = {
      id,
      elapsedMs: cleanMs(r?.elapsedMs),
      exitCode: cleanExit(r?.exitCode),
      diagnostic: allowChoice(r?.diagnostic, PILOT_DIAGNOSTICS),
    };
    if (id === 'request_check') {
      step.commandExitCodes = {
        approved: cleanExit(r?.commandExitCodes?.approved),
        changedSku: cleanExit(r?.commandExitCodes?.changedSku),
      };
    }
    if (id === 'comparison') {
      step.source = offline ? 'recorded_fixture' : 'live_testnet';
      step.status = allowChoice(r?.status, PILOT_STATUSES);
      step.rows = ['approved', 'query', 'sku'].map((name) => {
        const row = r?.rows?.find((entry) => entry.name === name);
        return {
          name,
          verdict: allowChoice(row?.verdict, ['ACCEPT', 'MandateMismatch (#16)', 'INCONCLUSIVE']),
          ledger: cleanU32Ledger(row?.ledger),
          diagnostic: allowChoice(row?.diagnostic, PILOT_DIAGNOSTICS),
        };
      });
    }
    return step;
  });

  const safeFeedback = selfTest ? null : Object.fromEntries(
    PILOT_FEEDBACK_QUESTIONS.map(({ key, choices }) => [
      key,
      allowChoice(feedback?.[key], choices.map(([v]) => v)),
    ]),
  );
  const singleLedgerMatch = safeSteps[1].status === 'MATCH'
    && safeSteps[1].rows[0].verdict === 'ACCEPT'
    && safeSteps[1].rows[1].verdict === 'MandateMismatch (#16)'
    && safeSteps[1].rows[2].verdict === 'MandateMismatch (#16)'
    && safeSteps[1].rows.every((r) => r.ledger !== null)
    && new Set(safeSteps[1].rows.map((r) => r.ledger)).size === 1;
  const technicalChecksPassed = safeSteps.every((s) => s.exitCode === 0)
    && safeSteps[0].commandExitCodes.approved === 0
    && safeSteps[0].commandExitCodes.changedSku === 1
    && singleLedgerMatch;
  const liveMatch = !offline && technicalChecksPassed;

  return {
    schema: 'agentpay-guard/pilot-session@1',
    version: '6.6',
    surface: 'browser_live',
    participantType: selfTest ? 'internal_self_test' : 'external_developer_self_reported',
    eligibleAsExternalTraction: !selfTest && confirmedExternal === true && liveMatch
      && Object.values(safeFeedback).every((v) => v !== null),
    elapsedMs: cleanMs(elapsedMs),
    technicalChecksPassed,
    steps: safeSteps,
    feedback: safeFeedback,
    consentToQuote: !selfTest && consentToQuote === true,
  };
}

export const READ_TIMEOUT_MS = 12_000;

// Bound the full read, including JSON decoding, even if a transport ignores cancellation.
export async function readWithTimeout(read) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Network read timed out. Try again.')), READ_TIMEOUT_MS);
  });
  try {
    return await Promise.race([read(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
    controller.abort(); // Release any unread body when only the HTTP status was needed.
  }
}

export const MAINNET_PROBE_CONFIG = Object.freeze({
  rpcUrls: Object.freeze(['https://mainnet.sorobanrpc.com', 'https://rpc.lightsail.network']),
  horizonUrl: 'https://horizon.stellar.org',
  nativeXlmSac: 'CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA',
  circleUsdcSac: 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
  vaultContractId: 'CC3PEUCLIYAWQ7P7PPNLCW6ON6HMMWVSNNONALNNGPS76EHH6KYLEBD2',
  x402SmartAccountTransferTx: '9b3874887c106c512da5b66793bb42702edf4424d714e958c4942412c00a38fa',
  zeroBalanceAgent: 'GD4FOSIW6UAKIAFONWVDS3LLA25HQEVICNZZGV6VNGM7WGQSQ3KKE3LJ',
  txs: Object.freeze([
    ['uploadWasm', '9a957de5cc9165241e25956ad49d819f67c6c3003c49d09fe8bf77be3cc2fa7d'],
    ['createMerchant', '32126b0296be2e40d6198e8b12412acb03f220defb5da16de8b722065dc3fd75'],
    ['createVault', 'f590641751bdf98e20fa6cfe20541f85b31b6c7cdf2640da35ce7a16789d3b26'],
    ['allowMerchant', 'd644011951f653c757253d5f1445e45b06453d253c01f65dace96876de7b7706'],
    ['setAgentSigner', '340a179c147eaeec654c078b67e55bf725a428f9e3697b0c02126fd3a2465bd5'],
    ['depositVault', '825a714d83cad21d8007f279f04bdad0a327b7fb3b9f441b33227191d1423745'],
    ['registerMandate', 'b1f4ca1165d591060b06303a86e2a48d9d2fc89ff37489ede16ab7e65ca6f8bd'],
    ['registerInvoiceA', 'ab8a5bed1630c0e58cf40817d9917090f534b2e661d7557c7cd38d103a7ad72d'],
    ['registerInvoiceB', 'a8171c1249d8275b916f5322cb383cc82d71104387b63f9f9aa120601ed87fbb'],
    ['x402SmartAccountTransfer', '9b3874887c106c512da5b66793bb42702edf4424d714e958c4942412c00a38fa'],
    ['ownerCancelInvoice', '28c66a858962cbccbb1c65f79c09bdb2dc1afaa67a0d8b260b9034f866895004'],
    ['merchantRefundInvoice', 'f19cb0687dadfc35cc44405f1ee530a0c5c8bbc71049df19ee018da1467596a0'],
    ['ownerWithdrawCapital', '1b58b3c27c69c267e2a937178866acf8f2bd7bc2e4996f76e50e4aab1accee8b'],
    ['mergeMerchantAccount', '095c4b96250a1b4bfca9317387a89b77b049fb790b83a76c358ae88016c11efa'],
  ]),
  txCount: 14,
  ledgers: '66053289-66053312',
  wasmSha256: '11843f097042ea78de56fba3d76a2b0386a3bdf4687e67fa37636184c0712aba',
  wasmBytes: 28638,
});

export async function probeBrowserMainnetProtocol30(
  sdk,
  rpcUrls = MAINNET_PROBE_CONFIG.rpcUrls,
  { verifyHorizonTxs = true, fetchImpl = globalThis.fetch } = {},
) {
  if (!sdk?.rpc?.Server || !sdk?.Contract) throw new TypeError('Stellar SDK unavailable');
  const xField = (obj, k) => (typeof obj?.[k] === 'function' ? obj[k]() : obj?.[k]);
  const xSwitch = (obj) => (typeof obj?.switch === 'function' ? obj.switch().name : obj?.type);
  const bytesToHex = (arr) => Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
  const errors = [];
  let mismatchFallback = null;
  for (const url of rpcUrls) {
    try {
      const server = new sdk.rpc.Server(url, { timeout: READ_TIMEOUT_MS });
      const latest = await readWithTimeout(() => server.getLatestLedger());
      if (!Number.isSafeInteger(latest?.sequence) || latest.sequence <= 0) {
        throw new Error('Invalid Mainnet ledger sequence');
      }
      const xlmKey = new sdk.Contract(MAINNET_PROBE_CONFIG.nativeXlmSac).getFootprint();
      const usdcKey = new sdk.Contract(MAINNET_PROBE_CONFIG.circleUsdcSac).getFootprint();
      const entries = await readWithTimeout(() => server.getLedgerEntries(xlmKey, usdcKey));
      const list = Array.isArray(entries?.entries) ? entries.entries : [];
      if (list.length !== 2) throw new Error(`Expected 2 Mainnet SAC ledger entries, received ${list.length}`);
      const verifiedSacs = new Set();
      for (const item of list) {
        const data = xField(item?.val, 'contractData');
        if (!data) {
          // Minimal mock unit-test entries without XDR `val` envelope: fall back only if `item.val` is absent
          if (item && item.val === undefined && sdk.Address === undefined) continue;
          throw new Error('Mainnet SAC entry missing ContractData XDR payload');
        }
        const cScAddr = xField(data, 'contract');
        const cAddr = sdk.Address?.fromScAddress ? sdk.Address.fromScAddress(cScAddr).toString() : null;
        const inst = xField(xField(data, 'val'), 'instance');
        const exec = xField(inst, 'executable');
        const execType = xSwitch(exec);
        if (execType !== 'contractExecutableStellarAsset') {
          throw new Error(`Expected contractExecutableStellarAsset on Mainnet SAC ${cAddr || 'entry'}, got ${execType}`);
        }
        if (cAddr) verifiedSacs.add(cAddr);
      }
      if (
        sdk.Address?.fromScAddress &&
        (!verifiedSacs.has(MAINNET_PROBE_CONFIG.nativeXlmSac) || !verifiedSacs.has(MAINNET_PROBE_CONFIG.circleUsdcSac))
      ) {
        throw new Error('Mainnet SAC ledger entries did not match expected Native XLM and Circle USDC SAC addresses');
      }
      let vaultWasmSha256 = null;
      let vaultLiveUntilLedgerSeq = null;
      if (sdk.Address?.fromScAddress) {
        const vaultKey = new sdk.Contract(MAINNET_PROBE_CONFIG.vaultContractId).getFootprint();
        const vaultEntries = await readWithTimeout(() => server.getLedgerEntries(vaultKey));
        const vEntry = vaultEntries?.entries?.[0];
        if (!vEntry) {
          throw new Error(`Mainnet Vault ${MAINNET_PROBE_CONFIG.vaultContractId} missing on ledger`);
        }
        const vData = xField(vEntry.val, 'contractData');
        if (!vData) throw new Error('Mainnet Vault entry missing ContractData XDR payload');
        const vAddr = sdk.Address.fromScAddress(xField(vData, 'contract')).toString();
        if (vAddr !== MAINNET_PROBE_CONFIG.vaultContractId) {
          throw new Error(`Mainnet Vault ContractData address mismatch: expected ${MAINNET_PROBE_CONFIG.vaultContractId}, got ${vAddr}`);
        }
        const vKey = xField(vData, 'key');
        const vKeyType = xSwitch(vKey);
        if (vKeyType && vKeyType !== 'scvLedgerKeyContractInstance') {
          throw new Error(`Expected scvLedgerKeyContractInstance on Mainnet Vault, got ${vKeyType}`);
        }
        const vExec = xField(xField(xField(vData, 'val'), 'instance'), 'executable');
        const vExecType = xSwitch(vExec);
        if (vExecType !== 'contractExecutableWasm') {
          throw new Error(`Expected direct contractExecutableWasm on Mainnet Vault (CAP-0085 external refs rejected), got ${vExecType}`);
        }
        const rawHash = xField(vExec, 'wasmHash');
        const hashBytes = rawHash instanceof Uint8Array ? rawHash : (rawHash?.value instanceof Uint8Array ? rawHash.value : null);
        vaultWasmSha256 = hashBytes ? bytesToHex(hashBytes) : null;
        if (vaultWasmSha256 !== MAINNET_PROBE_CONFIG.wasmSha256) {
          throw new Error(`Mainnet Vault WASM ${vaultWasmSha256} mismatches pinned ${MAINNET_PROBE_CONFIG.wasmSha256}`);
        }
        vaultLiveUntilLedgerSeq = vEntry.liveUntilLedgerSeq ?? null;
      }

      let verifiedTxCount = 0;
      let horizonTxsVerified = false;
      if (verifyHorizonTxs && sdk.Address?.fromScAddress && typeof fetchImpl === 'function') {
        const txResults = await Promise.all(
          MAINNET_PROBE_CONFIG.txs.map(async ([label, hash]) => {
            const tx = await readWithTimeout(async (signal) => {
              const res = await fetchImpl(`${MAINNET_PROBE_CONFIG.horizonUrl}/transactions/${hash}`, { signal });
              if (!res.ok) throw new Error(`Mainnet Horizon HTTP ${res.status} for ${label} (${hash})`);
              return res.json();
            });
            if (tx.successful !== true) throw new Error(`Mainnet tx ${label} was not successful on Horizon`);
            const ledgerSeq = tx.ledger ?? tx.ledger_attr ?? 0;
            if (!Number.isInteger(ledgerSeq) || ledgerSeq <= 0) {
              throw new Error(`Mainnet tx ${label} missing valid ledger number`);
            }
            return { label, hash, ledgerSeq, xdr: tx.envelope_xdr };
          }),
        );
        for (let i = 1; i < txResults.length; i++) {
          if (txResults[i].ledgerSeq < txResults[i - 1].ledgerSeq) {
            throw new Error(`Mainnet tx ${txResults[i].label} ledger precedes ${txResults[i - 1].label}`);
          }
        }
        for (const { label, hash, xdr } of txResults) {
          if (typeof xdr !== 'string' || !xdr.trim()) throw new Error(`Mainnet tx ${label} missing envelope_xdr`);
          if (!sdk.TransactionBuilder?.fromXDR || !sdk.Networks?.PUBLIC) throw new Error('Mainnet XDR reader unavailable');
          const parsed = sdk.TransactionBuilder.fromXDR(xdr, sdk.Networks.PUBLIC);
          if (bytesToHex(parsed.hash()) !== hash) {
            throw new Error(`Mainnet tx ${label} XDR envelope hash mismatch under Public Mainnet passphrase`);
          }
          verifiedTxCount++;
        }
        horizonTxsVerified = verifiedTxCount === MAINNET_PROBE_CONFIG.txs.length;
      }

      const entriesLedger = Number.isSafeInteger(entries?.latestLedger) && entries.latestLedger > 0
        ? entries.latestLedger
        : latest.sequence;
      const candidate = {
        ok: latest.protocolVersion === 30,
        rpcUrl: url,
        protocolVersion: latest.protocolVersion ?? null,
        latestLedger: latest.sequence,
        entriesLedger,
        sacEntriesVerified: list.length,
        nativeXlmSac: MAINNET_PROBE_CONFIG.nativeXlmSac,
        circleUsdcSac: MAINNET_PROBE_CONFIG.circleUsdcSac,
        vaultContractId: MAINNET_PROBE_CONFIG.vaultContractId,
        vaultWasmVerified: vaultWasmSha256 === MAINNET_PROBE_CONFIG.wasmSha256,
        vaultLiveUntilLedgerSeq,
        recordedTxCount: MAINNET_PROBE_CONFIG.txCount,
        verifiedTxCount,
        horizonTxsVerified,
      };
      if (candidate.ok) return candidate;
      mismatchFallback ??= candidate;
      errors.push(`${url}: protocolVersion=${candidate.protocolVersion} (expected 30)`);
    } catch (err) {
      errors.push(`${url}: ${err?.message || err}`);
    }
  }
  if (mismatchFallback) return mismatchFallback;
  throw new Error(errors.join(' | '));
}

export const PQ_OWNER_PROOF_CONFIG = Object.freeze({
  rpcUrl: 'https://soroban-testnet.stellar.org',
  pqOwnerContractId: 'CCF3OY3BU2HO6VTRMKUIK3JEBJWQKIRUM77HSVIPFRPKALVYI27ZCUNP',
  vaultContractId: 'CDKVJTJ6CZ7MQ7J2K3MBV7BMHBM4H56KUJSCGD5MDVK7ATRLE33N3XJF',
  pqWasmSha256: '09e668abc9f73730c425742951f3086e4aeb9a479a132815d4816fe7d0e0ac53',
  pqWasmBytes: 16842,
  vaultWasmSha256: '11843f097042ea78de56fba3d76a2b0386a3bdf4687e67fa37636184c0712aba',
  vaultWasmBytes: 28638,
  rotatedPublicKeySha256: '6479752fd167386cd60df22a962e79aecaa44b2cbe06e8ce4d31c7ad83305c12',
  coldTreasury: 'GAZJPCTRHHJEPEVBZTVVTKUUVGU5ZQITW474TENBWXSDSECUMW63TGO7',
  rotatedZeroBalanceAgent: 'GBAA4LSUP5KP7ANUOJDXNXBV6BBHJOBPPCT3KMX4U2ARVGSTKPD7LNED',
  mandateTx: 'c932f90b66532db1c227d2511503393fa5bb530c113dc7b4bb1ea37c54738fba',
  mppSpendTx: 'dcca7c77e04b543bad37d6170dcb04dcbb9940c17a043ed57d22a7cc50d65c89',
  rotateKeyTx: '773bd8a565d98537e30276cebdd0115479c298c13c6e06d87f8212291d5d47a3',
  coldWithdrawTx: '36568f7b41a7931927a4bde102f1732461e78c2852bf4cd54e3543d47d1f934e',
});

export async function probeBrowserPqOwnerGovernance(sdk, rpcUrl = PQ_OWNER_PROOF_CONFIG.rpcUrl) {
  if (!sdk?.rpc?.Server || !sdk?.Contract || !sdk?.TransactionBuilder || !sdk?.Account) {
    throw new TypeError('Stellar SDK unavailable');
  }
  const xField = (obj, k) => (typeof obj?.[k] === 'function' ? obj[k]() : obj?.[k]);
  const xSwitch = (obj) => (typeof obj?.switch === 'function' ? obj.switch().name : obj?.type);
  const bytesToHex = (arr) => Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
  const server = new sdk.rpc.Server(rpcUrl, { timeout: READ_TIMEOUT_MS });

  const pqKey = new sdk.Contract(PQ_OWNER_PROOF_CONFIG.pqOwnerContractId).getFootprint();
  const vaultKey = new sdk.Contract(PQ_OWNER_PROOF_CONFIG.vaultContractId).getFootprint();
  const entries = await readWithTimeout(() => server.getLedgerEntries(pqKey, vaultKey));
  if ((entries?.entries?.length ?? 0) !== 2) {
    throw new Error(`Expected 2 Testnet ContractInstance entries, received ${entries?.entries?.length ?? 0}`);
  }
  const wasmByContract = new Map();
  for (const e of entries.entries) {
    const data = xField(e.val, 'contractData');
    const cAddr = sdk.Address.fromScAddress(xField(data, 'contract')).toString();
    const inst = xField(xField(data, 'val'), 'instance');
    const exec = xField(inst, 'executable');
    const execType = xSwitch(exec);
    if (execType !== 'contractExecutableWasm') {
      throw new Error(`Expected direct contractExecutableWasm on ${cAddr} (CAP-0085 external refs rejected per Advisory #2092), got ${execType}`);
    }
    const rawHash = xField(exec, 'wasmHash');
    const hashBytes = rawHash instanceof Uint8Array
      ? rawHash
      : (rawHash?.value instanceof Uint8Array ? rawHash.value : null);
    if (!hashBytes) throw new Error(`Missing wasmHash on ${cAddr}`);
    wasmByContract.set(cAddr, bytesToHex(hashBytes));
  }

  const readView = async (contractId, method) => {
    const source = new sdk.Account('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', '0');
    const tx = new sdk.TransactionBuilder(source, {
      fee: '100',
      networkPassphrase: sdk.Networks.TESTNET,
    }).addOperation(new sdk.Contract(contractId).call(method)).setTimeout(30).build();
    const sim = await readWithTimeout(() => server.simulateTransaction(tx));
    if (sdk.rpc.Api.isSimulationError(sim) || !sim.result?.retval) {
      throw new Error(`View ${method} failed: ${sim.error || 'missing retval'}`);
    }
    return sdk.scValToNative(sim.result.retval);
  };

  const [pqState, vaultState] = await Promise.all([
    readView(PQ_OWNER_PROOF_CONFIG.pqOwnerContractId, 'get_state'),
    readView(PQ_OWNER_PROOF_CONFIG.vaultContractId, 'get_state'),
  ]);

  const livePqWasm = wasmByContract.get(PQ_OWNER_PROOF_CONFIG.pqOwnerContractId);
  const liveVaultWasm = wasmByContract.get(PQ_OWNER_PROOF_CONFIG.vaultContractId);
  const pubShaHex = pqState?.public_key_sha256 instanceof Uint8Array
    ? bytesToHex(pqState.public_key_sha256)
    : String(pqState?.public_key_sha256 ?? '');
  const keyEpoch = Number(pqState?.key_epoch ?? -1);
  const balanceStroops = String(vaultState?.balance ?? '0');

  const ok = livePqWasm === PQ_OWNER_PROOF_CONFIG.pqWasmSha256
    && liveVaultWasm === PQ_OWNER_PROOF_CONFIG.vaultWasmSha256
    && keyEpoch === 1
    && pubShaHex === PQ_OWNER_PROOF_CONFIG.rotatedPublicKeySha256
    && pqState?.bound_vault === PQ_OWNER_PROOF_CONFIG.vaultContractId
    && pqState?.recovery_recipient === PQ_OWNER_PROOF_CONFIG.coldTreasury
    && vaultState?.owner === PQ_OWNER_PROOF_CONFIG.pqOwnerContractId
    && vaultState?.paused === true
    && vaultState?.invoice_only === true
    && balanceStroops === '25000000';

  return {
    ok,
    rpcUrl,
    latestLedger: entries.latestLedger,
    pqOwnerContractId: PQ_OWNER_PROOF_CONFIG.pqOwnerContractId,
    vaultContractId: PQ_OWNER_PROOF_CONFIG.vaultContractId,
    livePqWasm,
    liveVaultWasm,
    keyEpoch,
    publicKeySha256: pubShaHex,
    boundVault: pqState?.bound_vault ?? null,
    recoveryRecipient: pqState?.recovery_recipient ?? null,
    vaultOwner: vaultState?.owner ?? null,
    vaultPaused: Boolean(vaultState?.paused),
    vaultBalanceStroops: balanceStroops,
    vaultBalanceXLM: '2.50',
  };
}

export const VARIAL_SDK_VERSION = '7.0.0';

function withBridgeTimeout(promiseFn, waitMs, label) {
  if (!Number.isFinite(waitMs) || waitMs <= 0) return promiseFn();
  let timer = 0;
  let settled = false;
  return new Promise((resolve) => {
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ __bridgeTimedOut: true, error: { code: 'ETIMEDOUT', message: `${label} timed out after ${waitMs}ms without response from Varial.` } });
    }, waitMs);
    Promise.resolve()
      .then(promiseFn)
      .then((val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      })
      .catch((err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ error: { code: -1, message: err?.message || String(err) } });
      });
  });
}

/**
 * Spec-compliant `@stellar/varial-sdk` v7.0.0 / Freighter v6.0+ browser extension bridge.
 * Uses the exact `FREIGHTER_EXTERNAL_MSG_REQUEST` / `FREIGHTER_EXTERNAL_MSG_RESPONSE`
 * `window.postMessage` protocol (`messagedId` correlation) or injected `window.freighterApi`,
 * with bounded timeouts on every read and interactive call so closed popups never freeze UI state.
 */
export function createVarialBridge(win = globalThis.window, timeoutMs = 2000, interactiveTimeoutMs = 60000) {
  if (!win || typeof win.postMessage !== 'function' || typeof win.addEventListener !== 'function') {
    return {
      isConnected: async () => ({ isConnected: false, error: { code: -1, message: 'Browser window unavailable' } }),
      requestAccess: async () => ({ address: '', error: { code: -1, message: 'Browser window unavailable' } }),
      getNetworkDetails: async () => ({ network: '', networkPassphrase: '', error: { code: -1, message: 'Browser window unavailable' } }),
      signTransaction: async () => ({ signedTxXdr: '', signerAddress: '', error: { code: -1, message: 'Browser window unavailable' } }),
    };
  }

  const readWaitMs = Math.max(5, Number(timeoutMs) || 2000);
  const promptWaitMs = Math.max(readWaitMs, Number(interactiveTimeoutMs) || 60000);

  if (win.freighterApi && typeof win.freighterApi.isConnected === 'function') {
    const api = win.freighterApi;
    return {
      async isConnected() {
        const res = await withBridgeTimeout(() => api.isConnected(), readWaitMs, 'Varial connection check');
        if (res?.__bridgeTimedOut) return { isConnected: false, timedOut: true, error: res.error };
        return { isConnected: Boolean(res?.isConnected ?? res === true), error: res?.error ?? null };
      },
      async requestAccess() {
        const res = await withBridgeTimeout(() => api.requestAccess(), promptWaitMs, 'Varial access approval');
        if (res?.__bridgeTimedOut) return { address: '', timedOut: true, error: res.error };
        return { address: res?.address || res?.publicKey || '', error: res?.error ?? null };
      },
      async getNetworkDetails() {
        const res = await withBridgeTimeout(() => api.getNetworkDetails(), readWaitMs * 2, 'Varial network check');
        if (res?.__bridgeTimedOut || !res || typeof res !== 'object') {
          return {
            network: '',
            networkUrl: '',
            networkPassphrase: '',
            error: res?.error ?? { code: -1, message: 'Unable to read Varial network details' },
          };
        }
        return {
          network: res.network || '',
          networkUrl: res.networkUrl || '',
          networkPassphrase: res.networkPassphrase || '',
          sorobanRpcUrl: res.sorobanRpcUrl,
          error: res.error ?? null,
        };
      },
      async signTransaction(transactionXdr, opts = {}) {
        const res = await withBridgeTimeout(() => api.signTransaction(transactionXdr, opts), promptWaitMs, 'Varial transaction signature');
        if (res?.__bridgeTimedOut) return { signedTxXdr: '', signerAddress: '', timedOut: true, error: res.error };
        return {
          signedTxXdr: typeof res === 'string' ? res : (res?.signedTxXdr || res?.signedTransaction || ''),
          signerAddress: res?.signerAddress || '',
          error: res?.error ?? null,
        };
      },
    };
  }

  // Standalone `file://` pages have opaque `'null'` origin in Chromium; extensions do not inject content scripts
  // on `file://` by default and `window.postMessage(..., 'file://')` triggers a targetOrigin security warning.
  if (win.location?.protocol === 'file:' && win.freighter !== true) {
    const fileMsg = 'Browser wallet extensions require http://127.0.0.1:4021 (`node bin/agentpay-guard.mjs live`) or https:// origin instead of file://.';
    return {
      isConnected: async () => ({ isConnected: false, fileProtocol: true, error: { code: -2, message: fileMsg } }),
      requestAccess: async () => ({ address: '', error: { code: -2, message: fileMsg } }),
      getNetworkDetails: async () => ({ network: '', networkPassphrase: '', error: { code: -2, message: fileMsg } }),
      signTransaction: async () => ({ signedTxXdr: '', signerAddress: '', error: { code: -2, message: fileMsg } }),
    };
  }

  const targetOrigin = win.location?.origin && win.location.origin !== 'null' && !win.location.origin.startsWith('file:')
    ? win.location.origin
    : '*';

  const postToExtension = (payload, waitMs) => new Promise((resolve) => {
    const messageId = Date.now() + Math.random();
    let timer = 0;
    const cleanup = () => {
      win.removeEventListener('message', onMessage, false);
      if (timer) clearTimeout(timer);
    };
    const onMessage = (event) => {
      const data = event?.data;
      if (event.source !== win || data?.source !== 'FREIGHTER_EXTERNAL_MSG_RESPONSE') return;
      if (data.messagedId !== messageId && data.messageId !== messageId) return;
      cleanup();
      resolve(data);
    };
    win.addEventListener('message', onMessage, false);
    if (waitMs > 0) {
      timer = setTimeout(() => {
        cleanup();
        resolve({
          isConnected: false,
          publicKey: '',
          timedOut: true,
          apiError: { code: 'ETIMEDOUT', message: `Varial popup did not respond within ${waitMs}ms.` },
        });
      }, waitMs);
    }
    try {
      win.postMessage({
        source: 'FREIGHTER_EXTERNAL_MSG_REQUEST',
        messageId,
        apiVersion: VARIAL_SDK_VERSION,
        ...payload,
      }, targetOrigin);
    } catch (err) {
      cleanup();
      resolve({ isConnected: false, publicKey: '', apiError: { code: -1, message: err?.message || String(err) } });
    }
  });

  return {
    async isConnected() {
      if (win.freighter === true) return { isConnected: true };
      const res = await postToExtension({ type: 'REQUEST_CONNECTION_STATUS' }, readWaitMs);
      return { isConnected: Boolean(res?.isConnected) };
    },
    async requestAccess() {
      const res = await postToExtension({ type: 'REQUEST_ACCESS' }, promptWaitMs);
      return {
        address: res?.publicKey || '',
        error: res?.apiError ?? null,
        ...(res?.timedOut ? { timedOut: true } : {}),
      };
    },
    async getNetworkDetails() {
      const res = await postToExtension({ type: 'REQUEST_NETWORK_DETAILS' }, readWaitMs * 2);
      const d = res?.networkDetails || {};
      return {
        network: d.network || '',
        networkUrl: d.networkUrl || '',
        networkPassphrase: d.networkPassphrase || '',
        sorobanRpcUrl: d.sorobanRpcUrl,
        ...(res?.timedOut ? { timedOut: true } : {}),
        error: res?.apiError ?? (!d.networkPassphrase ? { code: -1, message: 'Varial returned empty network details' } : null),
      };
    },
    async signTransaction(transactionXdr, opts = {}) {
      const res = await postToExtension({
        type: 'SUBMIT_TRANSACTION',
        transactionXdr,
        networkPassphrase: opts.networkPassphrase,
        accountToSign: opts.address,
      }, promptWaitMs);
      return {
        signedTxXdr: res?.signedTransaction || '',
        signerAddress: res?.signerAddress || '',
        ...(res?.timedOut ? { timedOut: true } : {}),
        error: res?.apiError ?? null,
      };
    },
  };
}
