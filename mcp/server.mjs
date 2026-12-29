#!/usr/bin/env node
// AgentPay Guard MCP server (stdio, JSON-RPC 2.0, newline-delimited).
// Validates purchases against vault mandates and delegates approved payments.
// The server holds no keys and moves no money itself.
import readline from 'node:readline';
import dns from 'node:dns';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Contract, Networks, TransactionBuilder, nativeToScVal, rpc as stellarRpc } from '@stellar/stellar-sdk';
import {
  guardedFetch, readBody, toProblemDetails, DEFAULT_FETCH_TIMEOUT_MS, DEFAULT_MAX_BODY_BYTES,
} from '../sdk/guarded-fetch.mjs';
import {
  computePurchaseCommitment, normalizePurchaseDescriptor, canonicalizeQuery,
} from '../sdk/purchase-commitment.mjs';
import { isInvoiceCancelled, loadDeployment, parseExactStroops, readMandate, readContractState, rpc } from '../src/contract.mjs';
import { listCatalogServices } from '../src/catalog.mjs';

const SERVER_INFO = { name: 'agentpay-guard', version: '6.6.0' };
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
const PRE_CONNECT_ERRORS = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'EHOSTUNREACH', 'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT', 'ERR_NON_PUBLIC_ADDRESS',
]);
const HEX_ID = /^[0-9a-f]{64}$/i;
const DECIMAL_AMOUNT = { type: ['number', 'string'], description: 'Token units with at most seven decimal places' };
const BLOCKED_IPS = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 3],
]) {
  BLOCKED_IPS.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['2001:20::', 28],
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
]) {
  BLOCKED_IPS.addSubnet(network, prefix, 'ipv6');
}
const GLOBAL_IPV6 = new BlockList();
GLOBAL_IPV6.addSubnet('2000::', 3, 'ipv6');

function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !BLOCKED_IPS.check(address, 'ipv4');
  return family === 6 && GLOBAL_IPV6.check(address, 'ipv6') && !BLOCKED_IPS.check(address, 'ipv6');
}

function isExplicitLoopback(value, url) {
  return LOOPBACK_HOSTS.includes(url.hostname) &&
    /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/?#]|$)/i.test(value);
}

export function validateWebhookEndpoint(value) {
  const url = new URL(value);
  if (url.username || url.password || url.href.includes('#')) {
    throw new TypeError('Payment webhook URL must omit credentials and fragments');
  }
  if (isExplicitLoopback(value, url)) return url.href;
  const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const publicHost = isIP(hostname)
    ? isPublicAddress(hostname)
    : hostname.includes('.') && !/\.(?:localhost|local|internal|lan|home\.arpa)$/.test(hostname);
  if (url.protocol !== 'https:' || !publicHost) {
    throw new TypeError('Payment webhook must be a public HTTPS URL or an explicit loopback HTTP(S) URL');
  }
  return url.href;
}

function lookupPublicHost(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
      return callback(Object.assign(new Error('Payment webhook resolved to a non-public address'), { code: 'ERR_NON_PUBLIC_ADDRESS' }));
    }
    // Connect using the addresses validated by this lookup, with the original TLS hostname.
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

function requestPublicWebhook(endpoint, { method, headers, body, signal }) {
  return new Promise((resolve, reject) => {
    const request = httpsRequest(endpoint, {
      method,
      headers: { ...headers, 'content-length': Buffer.byteLength(body) },
      signal,
      lookup: lookupPublicHost,
      agent: false,
    }, (response) => {
      resolve({
        status: response.statusCode,
        ok: response.statusCode >= 200 && response.statusCode < 300,
        body: Readable.toWeb(response, {
          strategy: { highWaterMark: 16_384, size: (chunk) => chunk.byteLength },
        }),
      });
    });
    request.on('error', reject);
    request.end(body);
  });
}

const SUPPORTED_MCP_PROTOCOL_VERSIONS = Object.freeze([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);

class UnknownToolError extends Error {
  constructor(toolName) {
    super(`unknown tool: ${toolName}`);
    this.code = -32602;
  }
}

class InvalidToolParamsError extends TypeError {
  constructor(message) {
    super(message);
    this.code = -32602;
  }
}

export const TOOLS = [
  {
    name: 'guarded_fetch',
    description: 'Fetch a pay-per-call URL under a hard budget, bound to an on-chain ' +
      'buyer mandate. mandateId + commitment are required and verified against the ' +
      'vault mandate (purpose_hash, merchant, expiry) before any payment; mismatch ' +
      'is rejected before payment. Rejects 402 quotes above ' +
      'maxAmount before paying.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        maxAmount: { type: ['number', 'string'], description: 'hard per-purchase budget in token units' },
        purpose: { type: 'string', description: 'buyer purpose label, e.g. premium-market-signal' },
        mandateId: { type: 'string', description: 'hex buyer-mandate id registered on the vault (required)' },
        commitment: { type: 'object', description: 'canonical purchase commitment descriptor (see docs/purchase-commitment.md); its hash must equal the mandate purpose_hash' },
        contractId: { type: 'string', description: 'vault contract id; defaults to deployment.json' },
        timeoutMs: { type: 'number', description: 'optional per-request timeout in milliseconds' },
        quotedAmount: DECIMAL_AMOUNT,
      },
      required: ['url', 'maxAmount', 'purpose', 'mandateId', 'commitment'],
      additionalProperties: false,
    },
  },
  {
    name: 'check_purchase',
    description: 'Check a proposed purchase against the current Testnet mandate and vault limits without fetching the merchant or making a payment.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        maxAmount: DECIMAL_AMOUNT,
        mandateId: { type: 'string', pattern: '^[0-9a-fA-F]{64}$' },
        commitment: { type: 'object' },
        contractId: { type: 'string', description: 'Vault contract id; defaults to deployment.json' },
        quotedAmount: DECIMAL_AMOUNT,
      },
      required: ['url', 'maxAmount', 'mandateId', 'commitment'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'verify_receipt',
    description: 'Read-only inspection of an existing local receipt and on-chain refund/cancel flags (`x-apg-readonly: 1`) without making a payment or mutating delivery/refund state.',
    inputSchema: {
      type: 'object',
      properties: {
        invoiceId: { type: 'string', minLength: 1 },
        txHash: { type: 'string', pattern: '^[0-9a-fA-F]{64}$' },
        localReceiptUrl: { type: 'string', description: 'Explicit loopback receipt endpoint; defaults to the local checkout origin plus /api/merchant/receipt' },
        contractId: { type: 'string', description: 'Vault contract id for a 64-hex invoice id; defaults to deployment.json' },
      },
      anyOf: [{ required: ['invoiceId'] }, { required: ['txHash'] }],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'mandate_status',
    description: 'Read buyer mandate + vault state from Stellar testnet (simulation only, no signing).',
    inputSchema: {
      type: 'object',
      properties: {
        mandateId: { type: 'string', pattern: '^[0-9a-fA-F]{64}$', description: '64-hex mandate id; defaults to deployment.json demoMandate' },
        contractId: { type: 'string', description: 'vault contract id; defaults to deployment.json' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'catalog_list',
    description: 'List sample pay-per-call services and instructions for creating separate v2 mandates and daily sub-caps per merchant.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
];

const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

function assertStrictToolInput(name, args) {
  const tool = TOOL_BY_NAME.get(name);
  if (!tool) throw new UnknownToolError(name);
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new InvalidToolParamsError(`Tool "${name}" arguments must be a JSON object`);
  }
  const allowedProps = tool.inputSchema?.properties ?? {};
  if (tool.inputSchema?.additionalProperties === false) {
    for (const key of Object.keys(args)) {
      if (!Object.hasOwn(allowedProps, key)) {
        throw new InvalidToolParamsError(`Unexpected property "${key}" for tool "${name}"`);
      }
    }
  }
  for (const [key, value] of Object.entries(args)) {
    const types = [allowedProps[key]?.type ?? []].flat();
    const actual = Array.isArray(value) ? 'array' : typeof value;
    if (value != null && types.length && !types.includes(actual)) {
      throw new InvalidToolParamsError(`Property "${key}" for tool "${name}" must be ${types.join(' or ')}`);
    }
  }
}

/**
 * Verify a guarded_fetch request against the on-chain buyer mandate.
 * Pure given the mandate record: returns { ok, commitmentHash, reasons[] }.
 * Checks: commitment hash == mandate purpose_hash, commitment merchant ==
 * mandate merchant, commitment expiry == mandate expiry, mandate not
 * revoked/expired, and the URL is exactly the committed
 * origin + path + canonical query (v1 commitments bind no query, so a
 * v1-mandated fetch must carry no query string at all).
 */
export function verifyMandateBinding({ url, commitment, mandate }) {
  const reasons = [];
  let commitmentHash = null;
  let normalized = null;
  try {
    normalized = normalizePurchaseDescriptor(commitment);
    commitmentHash = computePurchaseCommitment(commitment);
  } catch (e) {
    return { ok: false, commitmentHash: null, reasons: [`invalid commitment: ${e?.message || e}`] };
  }
  if (!mandate) {
    return { ok: false, commitmentHash, reasons: ['mandate not found on-chain'] };
  }
  if (commitmentHash !== String(mandate.purposeHashHex).toLowerCase()) {
    reasons.push('commitment hash does not match mandate purpose_hash');
  }
  if (normalized.merchant !== mandate.merchant) {
    reasons.push(`commitment merchant ${normalized.merchant} != mandate merchant ${mandate.merchant}`);
  }
  if (Number(normalized.expiryLedger) !== Number(mandate.expiryLedger)) {
    reasons.push(`commitment expiryLedger ${normalized.expiryLedger} != mandate expiry ${mandate.expiryLedger}`);
  }
  if (mandate.revoked) reasons.push('mandate is revoked');
  if (!Number.isSafeInteger(mandate.latestLedger) || mandate.latestLedger <= 0) {
    reasons.push('unable to verify current ledger for mandate expiry');
  } else if (mandate.latestLedger >= mandate.expiryLedger) {
    reasons.push(`mandate expired at ledger ${mandate.expiryLedger} (now ${mandate.latestLedger})`);
  }
  let u = null;
  try { u = new URL(url); } catch { reasons.push(`invalid url: ${url}`); }
  if (u) {
    const origin = `${u.protocol}//${u.host}`.toLowerCase();
    if (origin !== normalized.origin) {
      reasons.push(`url origin ${origin} != committed origin ${normalized.origin}`);
    }
    if (u.pathname !== normalized.path) {
      reasons.push(`url path ${u.pathname} != committed path ${normalized.path}`);
    }
    let urlQuery = null;
    try {
      urlQuery = canonicalizeQuery(u.search);
    } catch (e) {
      reasons.push(`invalid url query: ${e?.message || e}`);
    }
    if (urlQuery !== null) {
      if (normalized.version >= 2) {
        if (urlQuery !== normalized.query) {
          reasons.push(`url query "${urlQuery}" != committed query "${normalized.query}"`);
        }
      } else if (urlQuery !== '') {
        reasons.push('v1 commitment binds no query; url query string is not mandated');
      }
    }
  }
  return { ok: reasons.length === 0, commitmentHash, reasons };
}

function localEndpoint(value, label) {
  const url = new URL(value);
  if (!isExplicitLoopback(value, url) || url.username || url.password || url.href.includes('#')) {
    throw new TypeError(`${label} must be a loopback HTTP(S) URL without credentials or a fragment`);
  }
  return url.href;
}

async function isInvoiceRefunded(contractId, source, invoiceId) {
  const contract = new Contract(contractId);
  const id = nativeToScVal(Buffer.from(invoiceId, 'hex'), { type: 'bytes' });
  const tx = new TransactionBuilder(await rpc.getAccount(source), {
    fee: '1000000',
    networkPassphrase: Networks.TESTNET,
  }).addOperation(contract.call('is_refunded', id)).setTimeout(120).build();
  const sim = await rpc.simulateTransaction(tx);
  if (stellarRpc.Api.isSimulationError(sim)) throw new Error(`is_refunded simulation failed: ${sim.error}`);
  const value = sim.result?.retval;
  const valueType = typeof value?.switch === 'function' ? value.switch().name : value?.type;
  if (valueType !== 'scvBool') throw new Error('Invalid is_refunded return value');
  return typeof value.b === 'function' ? value.b() : value.b;
}

async function readInvoiceFlags(contractId, source, invoiceId) {
  const [refunded, cancelled] = await Promise.allSettled([
    isInvoiceRefunded(contractId, source, invoiceId),
    isInvoiceCancelled(contractId, source, invoiceId),
  ]);
  return {
    refunded: refunded.value ?? null,
    cancelled: cancelled.value ?? null,
    reasons: [refunded, cancelled].filter(({ status }) => status === 'rejected')
      .map(({ reason }) => String(reason?.message ?? reason)),
  };
}

async function readLocalReceipt(fetchResponse, endpoint, ids) {
  const signal = AbortSignal.timeout(5_000);
  const res = await fetchResponse(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-apg-readonly': '1' },
    body: JSON.stringify(ids),
    redirect: 'error',
    signal,
  });
  if (res.redirected || (res.status >= 300 && res.status < 400)) {
    void res.body?.cancel?.().catch(() => {});
    throw new Error('Receipt endpoint redirected');
  }
  const { body } = await readBody(res, 5_000, DEFAULT_MAX_BODY_BYTES, signal);
  signal.throwIfAborted();
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error(`Receipt endpoint HTTP ${res.status} returned an unreadable or oversized response`);
  }
  return { status: res.status, body };
}

function checkPurchaseLimits(args, mandate, vault, reasons) {
  const limits = {
    maxAmount: args.maxAmount ?? null,
    mandateRemaining: mandate?.remaining ?? null,
    vaultRemainingToday: vault?.remainingTodayXLM ?? null,
    perTxCap: vault?.perTxCapXLM ?? null,
  };
  const max = parseExactStroops(args.maxAmount);
  const hasQuote = args.quotedAmount !== undefined;
  const quote = hasQuote ? parseExactStroops(args.quotedAmount) : null;
  if (max === null || max <= 0n) reasons.push('maxAmount must be positive with at most seven decimal places');
  if (hasQuote && (quote === null || quote <= 0n)) {
    reasons.push('quotedAmount must be positive with at most seven decimal places');
  } else if (quote !== null) {
    if (max !== null && quote > max) reasons.push('quotedAmount exceeds maxAmount');
    if (args.commitment && /^\d+$/.test(String(args.commitment.amountBoundStroops)) &&
        quote > BigInt(args.commitment.amountBoundStroops)) {
      reasons.push('quotedAmount exceeds commitment amountBoundStroops');
    }
  }
  if (vault?.paused === true) reasons.push('vault is paused');
  else if (vault?.paused !== false) reasons.push('vault pause status is unavailable');
  for (const key of ['mandateRemaining', 'vaultRemainingToday', 'perTxCap']) {
    const cap = parseExactStroops(limits[key]);
    if (cap === null) reasons.push(`${key} is unavailable or invalid`);
    else if (cap === 0n) reasons.push(`${key} is exhausted`);
    else if (quote !== null && quote > cap) reasons.push(`quotedAmount exceeds ${key}`);
  }
  return limits;
}

export function createCallTool({
  readMandateImpl = readMandate,
  readContractStateImpl = readContractState,
  readInvoiceFlagsImpl = readInvoiceFlags,
  loadDeploymentImpl = loadDeployment,
  webhook = process.env.APG_PAY_WEBHOOK,
  payAdapter,
  localCheckoutUrl = process.env.APG_LOCAL_CHECKOUT_URL,
  fetchImpl,
} = {}) {
  const fetchResponse = fetchImpl ?? globalThis.fetch;
  return async function callTool(name, args = {}) {
    assertStrictToolInput(name, args);
    if (name === 'catalog_list') {
      return {
        services: listCatalogServices(),
        mandateInstructions: [
          'For each service, supply the actual merchant address, origin, asset, expiry ledger, and approved query to buildServiceCommitment in src/catalog.mjs.',
          'Use the vault owner to allowlist each merchant with add_merchant_with_cap and set an individual daily sub-cap in stroops.',
          'Hash each descriptor with computePurchaseCommitment and register a separate mandate with that purpose_hash, merchant, expiry, and cumulative budget.',
          'Pass the matching mandateId and v2 commitment to guarded_fetch.',
        ],
      };
    }
    if (name === 'check_purchase') {
      const deployment = loadDeploymentImpl();
      const expectedDepNetwork = /^(?:stellar:)?(?:pubnet|mainnet)$/i.test(String(deployment?.network ?? ''))
        ? 'stellar:pubnet'
        : 'stellar:testnet';
      const contractId = args.contractId || deployment?.contractId || null;
      const source = deployment?.agent;
      const mandateId = args.mandateId ?? null;
      const validId = typeof mandateId === 'string' && HEX_ID.test(mandateId);
      const reasons = [];
      let normalizedPre = null;
      if (args.commitment && typeof args.commitment === 'object') {
        try {
          normalizedPre = normalizePurchaseDescriptor(args.commitment);
          if (normalizedPre.method !== 'GET') reasons.push('purchase commitment must authorize GET');
          if (normalizedPre.network !== expectedDepNetwork) {
            reasons.push(`purchase commitment must authorize ${expectedDepNetwork === 'stellar:pubnet' ? 'Stellar Public Mainnet' : 'Stellar Testnet'}`);
          }
        } catch { /* verifyMandateBinding reports malformed commitment */ }
      }
      if (!validId) reasons.push('mandateId must be a 64-hex buyer mandate id');
      if (!contractId || !source) reasons.push('no contractId/agent simulation source (deployment.json missing?)');
      let mandate = null;
      let vault = null;
      if (validId && contractId && source && (!normalizedPre || normalizedPre.network === expectedDepNetwork)) {
        const [mandateRead, vaultRead] = await Promise.allSettled([
          Promise.resolve().then(() => readMandateImpl(contractId, source, mandateId.toLowerCase())),
          Promise.resolve().then(() => readContractStateImpl(contractId, source)),
        ]);
        mandate = mandateRead.value ?? null;
        vault = vaultRead.value ?? null;
        if (mandateRead.status === 'rejected') reasons.push(`mandate read failed: ${mandateRead.reason}`);
        if (vaultRead.status === 'rejected') reasons.push(`vault read failed: ${vaultRead.reason}`);
      }
      const binding = verifyMandateBinding({ url: args.url, commitment: args.commitment, mandate });
      reasons.push(...binding.reasons);
      try {
        const url = new URL(args.url);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
          reasons.push('purchase URL must use HTTP(S) without credentials');
        }
      } catch {
        // verifyMandateBinding reports invalid URLs.
      }
      const limits = checkPurchaseLimits(args, mandate, vault, reasons);
      return { eligible: reasons.length === 0, commitmentHash: binding.commitmentHash, mandateId, contractId, reasons, limits };
    }
    if (name === 'verify_receipt') {
      const { invoiceId = null, txHash = null } = args;
      if (invoiceId !== null && (typeof invoiceId !== 'string' || !invoiceId.trim())) {
        throw new TypeError('invoiceId must be a nonempty string');
      }
      if (txHash !== null && (typeof txHash !== 'string' || !HEX_ID.test(txHash))) {
        throw new TypeError('txHash must be a 64-hex transaction hash');
      }
      if (!invoiceId && !txHash) throw new TypeError('verify_receipt requires invoiceId or txHash');
      const chainInvoiceId = invoiceId && HEX_ID.test(invoiceId) ? invoiceId.toLowerCase() : null;
      const ids = { invoiceId: chainInvoiceId ?? invoiceId, txHash: txHash?.toLowerCase() ?? null };
      const endpoint = args.localReceiptUrl !== undefined
        ? localEndpoint(args.localReceiptUrl, 'localReceiptUrl')
        : localCheckoutUrl
          ? new URL('/api/merchant/receipt', localEndpoint(localCheckoutUrl, 'APG_LOCAL_CHECKOUT_URL')).href
          : null;
      const deployment = chainInvoiceId ? loadDeploymentImpl() : null;
      const contractId = args.contractId || deployment?.contractId || null;
      const source = deployment?.agent;
      const reasons = [];
      const [local, chain] = await Promise.allSettled([
        endpoint ? readLocalReceipt(fetchResponse, endpoint, ids) : null,
        chainInvoiceId && contractId && source
          ? Promise.resolve().then(() => readInvoiceFlagsImpl(contractId, source, chainInvoiceId))
          : null,
      ]);
      const localReceipt = local.value ?? null;
      const flags = chain.value;
      const onChain = flags ? {
        refunded: typeof flags.refunded === 'boolean' ? flags.refunded : null,
        cancelled: typeof flags.cancelled === 'boolean' ? flags.cancelled : null,
      } : null;
      if (local.status === 'rejected') reasons.push(`local receipt lookup failed: ${local.reason}`);
      if (chain.status === 'rejected') reasons.push(`invoice flag lookup failed: ${chain.reason}`);
      if (Array.isArray(flags?.reasons)) reasons.push(...flags.reasons);
      if (chainInvoiceId && (!contractId || !source)) reasons.push('no contractId/agent simulation source for invoice flags');
      if (!endpoint && !chainInvoiceId) reasons.push('no local receipt endpoint configured');
      const body = localReceipt?.body;
      // Error responses can echo the requested identifiers without finding a payment.
      const found = [200, 202, 503].includes(localReceipt?.status);
      const identityMatches = (!ids.invoiceId || ids.invoiceId === body?.invoiceId) &&
        (!ids.txHash || (typeof body?.txHash === 'string' && ids.txHash === body.txHash.toLowerCase()));
      if (localReceipt && !found) reasons.push(`local receipt lookup returned HTTP ${localReceipt.status}`);
      if (found && !identityMatches) reasons.push('local response does not match the requested receipt identifiers');
      const locallySettled = found && identityMatches && (
        (localReceipt.status === 200 && body.delivery === 'released' && typeof body.txHash === 'string' && HEX_ID.test(body.txHash)) ||
        body.paymentState === 'confirmed' ||
        ['pending', 'manual_review', 'refunded'].includes(body.refund?.status)
      );
      const alreadySettled = locallySettled || onChain?.refunded === true;
      if (alreadySettled && onChain?.cancelled === true) reasons.push('settlement evidence conflicts with invoice cancellation');
      const safeToRetryWithoutPaying = alreadySettled && onChain?.cancelled !== true &&
        (!found || identityMatches);
      return {
        ...ids, contractId, alreadySettled, safeToRetryWithoutPaying,
        localReceipt: found && !identityMatches ? null : localReceipt,
        onChain, reasons,
      };
    }
    if (name === 'guarded_fetch') {
      const attachProblem = (out) => (
        out?.decision === 'reject' ? { ...out, problemDetails: toProblemDetails(out) } : out
      );
      // Mandate binding is mandatory and checked before any fetch or
      // payment call.
      if (!args.mandateId || !/^[0-9a-fA-F]{64}$/.test(String(args.mandateId))) {
        return attachProblem({
          decision: 'reject', code: 'MandateMismatch', status: 402,
          amount: null, purpose: args.purpose ?? null,
          commitmentHash: null, mandateId: args.mandateId ?? null,
          reason: 'mandateId (64-hex buyer mandate id) is required; refusing unbound purchase',
        });
      }
      if (!args.commitment || typeof args.commitment !== 'object') {
        return attachProblem({
          decision: 'reject', code: 'MandateMismatch', status: 402,
          amount: null, purpose: args.purpose ?? null,
          commitmentHash: null, mandateId: args.mandateId,
          reason: 'commitment descriptor is required; refusing unbound purchase',
        });
      }
      const deployment = loadDeploymentImpl();
      const expectedDepNetwork = /^(?:stellar:)?(?:pubnet|mainnet)$/i.test(String(deployment?.network ?? ''))
        ? 'stellar:pubnet'
        : 'stellar:testnet';
      try {
        const normalizedDesc = normalizePurchaseDescriptor(args.commitment);
        if (normalizedDesc.network !== expectedDepNetwork) {
          return attachProblem({
            decision: 'reject', code: 'QuoteNetworkMismatch', status: 402,
            amount: null, purpose: args.purpose ?? null,
            commitmentHash: computePurchaseCommitment(normalizedDesc), mandateId: args.mandateId,
            reason: `purchase commitment network (${normalizedDesc.network}) does not match configured vault network (${expectedDepNetwork})`,
          });
        }
      } catch (descErr) {
        return attachProblem({
          decision: 'reject', code: 'MandateMismatch', status: 402,
          amount: null, purpose: args.purpose ?? null,
          commitmentHash: null, mandateId: args.mandateId,
          reason: `invalid commitment descriptor: ${descErr?.message || descErr}`,
        });
      }
      const contractId = args.contractId || deployment?.contractId;
      const source = deployment?.agent;
      if (!contractId || !source) {
        throw new Error('no contractId/agent simulation source (deployment.json missing?)');
      }
      const mandate = await readMandateImpl(contractId, source, String(args.mandateId).toLowerCase());
      const binding = verifyMandateBinding({ url: args.url, commitment: args.commitment, mandate });
      if (!binding.ok) {
        return attachProblem({
          decision: 'reject', code: 'MandateMismatch', status: 402,
          amount: null, purpose: args.purpose ?? null,
          commitmentHash: binding.commitmentHash, mandateId: args.mandateId,
          reason: `mandate binding failed: ${binding.reasons.join('; ')}`,
        });
      }
      const { commitmentHash } = binding;
      const timeoutMs = Number.isFinite(args.timeoutMs) && args.timeoutMs > 0
        ? Number(args.timeoutMs)
        : DEFAULT_FETCH_TIMEOUT_MS;
      let checkoutErrorReceipt = null;
      const pay = async ({ url, amount, atomic, purpose, quote, verifyFinalQuote }) => {
        if (!payAdapter && !localCheckoutUrl && !webhook) {
          throw new Error('no payment rail configured; provide payAdapter or set APG_LOCAL_CHECKOUT_URL or APG_PAY_WEBHOOK');
        }
        const controller = new AbortController();
        const { signal } = controller;
        const label = payAdapter ? 'payment adapter' : localCheckoutUrl ? 'local checkout' : 'payment webhook';
        const request = {
          url, amount, amountStroops: atomic.toString(), purpose,
          mandateId: args.mandateId, commitmentHash, quote,
        };
        const checkoutRequest = {
          ...request, contractId, commitment: normalizePurchaseDescriptor(args.commitment),
        };
        let timer;
        let uncertainOnError = false;
        const performPayment = async () => {
          if (payAdapter) {
            return payAdapter({ ...checkoutRequest, atomic, verifyFinalQuote, signal });
          }
          const endpoint = localCheckoutUrl
            ? localEndpoint(localCheckoutUrl, 'APG_LOCAL_CHECKOUT_URL')
            : validateWebhookEndpoint(webhook);
          // The default public webhook transport validates DNS at connection time.
          const send = !fetchImpl && !LOOPBACK_HOSTS.includes(new URL(endpoint).hostname)
            ? requestPublicWebhook
            : fetchResponse;
          const payload = JSON.stringify(localCheckoutUrl ? checkoutRequest : request);
          // A lost connection can mean the checkout received the POST and signed.
          uncertainOnError = true;
          const res = await send(endpoint, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: payload,
            redirect: 'error',
            signal,
          });
          signal.throwIfAborted();
          if (res.redirected || (res.status >= 300 && res.status < 400)) {
            void res.body?.cancel?.().catch(() => {});
            throw new Error(`${label} HTTP ${res.status}`);
          }
          if (!res.ok || res.status === 202) {
            uncertainOnError = res.status === 202 || res.status === 408 || res.status >= 500;
            const err = new Error(`${label} HTTP ${res.status}`);
            const extractErrorReceipt = (rawText) => {
              const trimmed = String(rawText || '').replace(/\0+/g, '').trim();
              if (!trimmed) return null;
              for (const suffix of ['', '}', '}}', '"}', '"}}']) {
                try {
                  const parsed = JSON.parse(trimmed + suffix);
                  if (parsed?.paymentUncertain === true) uncertainOnError = true;
                  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
                    && (parsed.receipt || parsed.txHash || parsed.invoiceId || parsed.refund)) {
                    return parsed.receipt ?? {
                      txHash: parsed.txHash ?? null,
                      invoiceId: parsed.invoiceId ?? null,
                      ...(parsed.refund ? { refund: parsed.refund } : {}),
                    };
                  }
                } catch {}
              }
              const txMatch = trimmed.match(/"txHash"\s*:\s*"([0-9a-fA-F]{64})"/);
              const invMatch = trimmed.match(/"invoiceId"\s*:\s*"([^"\\]+)"/);
              const refMatch = trimmed.match(/"refund"\s*:\s*(\{[^{}]*\})/);
              let refundObj = null;
              if (refMatch) { try { refundObj = JSON.parse(refMatch[1]); } catch {} }
              if (txMatch || invMatch || refundObj) {
                return {
                  txHash: txMatch ? txMatch[1] : null,
                  invoiceId: invMatch ? invMatch[1] : null,
                  ...(refundObj ? { refund: refundObj } : {}),
                };
              }
              return null;
            };
            let partialText = '';
            let timedOut = false;
            if (res?.body && typeof res.body.getReader === 'function' && !res.bodyUsed) {
              const reader = res.body.getReader();
              const decoder = new TextDecoder();
              const cancel = (reason) => { void reader.cancel(reason).catch(() => {}); };
              const onAbort = () => cancel(signal.reason);
              signal.addEventListener('abort', onAbort, { once: true });
              let readTimer;
              try {
                await Promise.race([
                  (async () => {
                    let total = 0;
                    for (;;) {
                      const { done, value } = await reader.read();
                      if (done) break;
                      const allow = Math.max(0, 65_536 - total);
                      if (allow > 0) {
                        partialText += decoder.decode(value.subarray(0, allow), { stream: true });
                        const salvaged = extractErrorReceipt(partialText);
                        if (salvaged) checkoutErrorReceipt = salvaged;
                      }
                      total += value.byteLength;
                      if (total > 65_536) {
                        cancel('Checkout error response exceeds 65536 bytes');
                        break;
                      }
                    }
                    partialText += decoder.decode();
                  })(),
                  new Promise((_, reject) => {
                    readTimer = setTimeout(() => {
                      timedOut = true;
                      const e = new Error('Checkout error body read timed out');
                      e.code = 'ETIMEDOUT';
                      cancel(e);
                      reject(e);
                    }, 5_000);
                  }),
                ]);
              } catch (readErr) {
                if (readErr?.code === 'ETIMEDOUT' || signal.aborted) timedOut = true;
              } finally {
                clearTimeout(readTimer);
                signal.removeEventListener('abort', onAbort);
                try { reader.releaseLock(); } catch {}
              }
            } else {
              const fallback = await readBody(res, 5_000, 65_536, signal);
              timedOut = Boolean(fallback.timedOut);
              if (fallback.body) partialText = JSON.stringify(fallback.body);
            }
            const salvaged = extractErrorReceipt(partialText);
            if (salvaged) {
              uncertainOnError = true;
              err.receipt = salvaged;
              checkoutErrorReceipt = salvaged;
            }
            if (timedOut) err.code = 'ETIMEDOUT';
            throw err;
          }
          if (!res.body?.getReader || res.bodyUsed) throw new Error(`${label} response body is unreadable`);
          const { body, tooLarge, parseError, timedOut } = await readBody(res, 0, DEFAULT_MAX_BODY_BYTES, signal);
          if (tooLarge) throw new Error(`${label} response exceeds the ${DEFAULT_MAX_BODY_BYTES}-byte limit. Verify payment state before retrying.`);
          if (parseError || timedOut) throw new Error(`${label} response contains malformed or unreadable JSON`);
          return body;
        };
        const deadline = new Promise((_, reject) => {
          timer = setTimeout(() => {
            const err = new Error(`${label} timed out after ${timeoutMs} ms`);
            err.code = 'ETIMEDOUT';
            if (checkoutErrorReceipt) err.receipt = checkoutErrorReceipt;
            reject(err);
            controller.abort(err);
          }, timeoutMs);
        });
        try {
          return await Promise.race([deadline, performPayment()]);
        } catch (err) {
          if (!uncertainOnError || PRE_CONNECT_ERRORS.has(err?.cause?.code ?? err?.code)) throw err;
          throw Object.assign(new Error(err?.message ?? String(err), { cause: err }), {
            paymentUncertain: true, code: err?.code, receipt: err?.receipt, settle: err?.settle,
          });
        } finally {
          clearTimeout(timer);
        }
      };
      const r = await guardedFetch(args.url, {
        maxAmount: args.maxAmount,
        purpose: args.purpose,
        commitment: args.commitment,
        timeoutMs,
        pay,
        fetchImpl: fetchResponse,
      });
      // The SDK's receipt recognizer also serves success responses and requires
      // a scalar identifier. Keep checkout evidence that contains only refund state.
      if (checkoutErrorReceipt && !r.receipt) {
        return attachProblem({
          ...r, commitmentHash, mandateId: args.mandateId,
          code: 'PaymentOutcomeUncertain',
          receipt: checkoutErrorReceipt, paymentUncertain: true,
          reason: `${r.reason} Verify the receipt or refund before retrying.`,
        });
      }
      return attachProblem({ ...r, commitmentHash, mandateId: args.mandateId });
    }
    if (name === 'mandate_status') {
      if (args.mandateId !== undefined && (typeof args.mandateId !== 'string' || !HEX_ID.test(args.mandateId))) {
        throw new TypeError('mandateId must be a 64-hex buyer mandate id');
      }
      const deployment = loadDeploymentImpl();
      const contractId = args.contractId || deployment?.contractId;
      const rawMandateId = args.mandateId || deployment?.demoMandate?.mandateId;
      if (!contractId || !rawMandateId) throw new Error('no contractId/mandateId (deployment.json missing?)');
      if (typeof rawMandateId !== 'string' || !HEX_ID.test(rawMandateId)) {
        throw new TypeError('mandateId must be a 64-hex buyer mandate id');
      }
      const mandateId = rawMandateId.toLowerCase();
      const source = deployment?.agent;
      if (!source) throw new Error('deployment.json has no agent address for simulation source');
      const [mandate, vault] = await Promise.all([
        readMandateImpl(contractId, source, mandateId),
        readContractStateImpl(contractId, source),
      ]);
      return { contractId, mandate, vault };
    }
    throw new UnknownToolError(name);
  };
}

const callTool = createCallTool();

export function negotiateMcpProtocolVersion(requested) {
  if (requested === undefined) return '2024-11-05';
  if (typeof requested !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(requested)) {
    throw new InvalidToolParamsError('initialize params.protocolVersion must be a YYYY-MM-DD date string');
  }
  if (SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(requested)) {
    return requested;
  }
  return SUPPORTED_MCP_PROTOCOL_VERSIONS[0];
}

// MCP allows a string or an integer, never null.
function isValidJsonRpcId(id) {
  return typeof id === 'string' || Number.isSafeInteger(id);
}

function main() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
  let queue = Promise.resolve();
  rl.on('line', (line) => {
    queue = queue.then(async () => {
      if (!line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || !msg.method) {
        const errId = msg && typeof msg === 'object' && !Array.isArray(msg) && isValidJsonRpcId(msg.id) ? msg.id : null;
        send({ jsonrpc: '2.0', id: errId, error: { code: -32600, message: 'Invalid Request' } });
        return;
      }
      const hasId = Object.hasOwn(msg, 'id');
      if (hasId && !isValidJsonRpcId(msg.id)) {
        send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request id' } });
        return;
      }
      const { id, method, params } = msg;
      if (params !== undefined && (params === null || typeof params !== 'object' || Array.isArray(params))) {
        if (hasId) send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: expected object' } });
        return;
      }
      try {
        if (method === 'initialize') {
          const negotiated = negotiateMcpProtocolVersion(params?.protocolVersion);
          if (hasId) {
            send({
              jsonrpc: '2.0',
              id,
              result: {
                protocolVersion: negotiated,
                capabilities: { tools: {} },
                serverInfo: SERVER_INFO,
              },
            });
          }
        } else if (!hasId && method.startsWith('notifications/')) {
          // Notification: no response
        } else if (method === 'tools/list') {
          if (hasId) send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
        } else if (method === 'tools/call') {
          if (typeof params?.name !== 'string' || !params.name) {
            if (hasId) send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: tools/call requires string name' } });
            return;
          }
          const rawArgs = params.arguments === undefined ? {} : params.arguments;
          try {
            assertStrictToolInput(params.name, rawArgs);
          } catch (schemaErr) {
            if (hasId) {
              send({
                jsonrpc: '2.0',
                id,
                error: { code: schemaErr.code || -32602, message: String(schemaErr?.message || schemaErr) },
              });
            }
            return;
          }
          try {
            const result = await callTool(params.name, rawArgs);
            if (hasId) {
              send({
                jsonrpc: '2.0',
                id,
                result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: false },
              });
            }
          } catch (e) {
            if (hasId) {
              send({
                jsonrpc: '2.0',
                id,
                result: { content: [{ type: 'text', text: String(e?.message || e) }], isError: true },
              });
            }
          }
        } else if (method === 'ping') {
          if (hasId) send({ jsonrpc: '2.0', id, result: {} });
        } else if (hasId) {
          send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
        }
      } catch (e) {
        if (hasId) {
          send({
            jsonrpc: '2.0',
            id,
            error: { code: e?.code || -32603, message: String(e?.message || e) },
          });
        }
      }
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
