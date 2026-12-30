// RFC 9457 Problem Details (`application/problem+json`) formatter for AgentPay Guard.
//
// Converts either:
//   1. An `evaluateCandidateOrder(...)` / pre-sign policy evaluation result, or
//   2. A `guardedFetch(...)` rejection result (`{ decision: 'reject', ... }`)
// into a standard machine-readable RFC 9457 Problem Details JSON payload for
// HTTP 402 agents, facilitators, and MCP hosts.

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';
export const PROBLEM_BASE_URI = 'https://coby245.github.io/agentpay-guard/problems/';
export const UNCERTAIN_SIGNED_STROOPS = 'unknown_reconcile_before_retry';

export const SOROBAN_CODE_BY_NAME = Object.freeze({
  Paused: 3,
  MerchantNotAllowed: 5,
  PerTxCapExceeded: 6,
  DailyCapExceeded: 7,
  InsufficientBalance: 8,
  MerchantCapExceeded: 9,
  InvoiceAlreadyUsed: 10,
  InvoiceExpired: 11,
  InvoiceMismatch: 12,
  InvoiceNotFound: 14,
  MandateNotFound: 15,
  MandateMismatch: 16,
  MandateExpired: 17,
  MandateExceeded: 18,
  MandateRevoked: 19,
  InvoiceOnlyMode: 21,
  InvoiceUnpaid: 22,
  InvoiceAlreadyRefunded: 23,
  AgentSignerNotSet: 24,
  UnsupportedAuthContext: 25,
  InvoiceCancelled: 26,
  UnauthorizedCancel: 27,
});

export const SOROBAN_NAME_BY_CODE = Object.freeze(
  Object.fromEntries(Object.entries(SOROBAN_CODE_BY_NAME).map(([name, num]) => [num, name])),
);

export const PROBLEM_CATALOG = Object.freeze({
  InvalidQuoteAmount: {
    slug: 'invalid-quote-amount',
    title: 'Invalid HTTP 402 quote amount',
    status: 400,
  },
  QuoteNetworkMismatch: {
    slug: 'quote-network-mismatch',
    title: 'Quoted network differs from buyer mandate',
    status: 402,
  },
  QuoteAssetMismatch: {
    slug: 'quote-asset-mismatch',
    title: 'Quoted token asset differs from buyer mandate',
    status: 402,
  },
  QuotePayeeMismatch: {
    slug: 'quote-payee-mismatch',
    title: 'Quoted payee differs from buyer mandate',
    status: 402,
  },
  QuoteAmountExceeded: {
    slug: 'quote-amount-exceeded',
    title: 'Quoted amount exceeds buyer-approved price ceiling',
    status: 402,
  },
  Paused: {
    slug: 'vault-paused',
    title: 'Soroban vault is paused by owner',
    status: 403,
  },
  MerchantNotAllowed: {
    slug: 'merchant-not-allowed',
    title: 'Payee is outside the Soroban vault merchant allowlist',
    status: 402,
  },
  PerTxCapExceeded: {
    slug: 'per-tx-cap-exceeded',
    title: 'Purchase exceeds Soroban vault per-transaction cap',
    status: 402,
  },
  DailyCapExceeded: {
    slug: 'daily-cap-exceeded',
    title: 'Purchase exceeds Soroban vault daily UTC spend cap',
    status: 402,
  },
  InsufficientBalance: {
    slug: 'insufficient-vault-balance',
    title: 'Soroban vault balance is insufficient for invoice amount',
    status: 402,
  },
  MerchantCapExceeded: {
    slug: 'merchant-cap-exceeded',
    title: 'Purchase exceeds per-merchant daily Soroban sub-cap',
    status: 402,
  },
  InvoiceAlreadyUsed: {
    slug: 'invoice-already-used',
    title: 'Invoice has already been settled on-chain',
    status: 409,
  },
  InvoiceExpired: {
    slug: 'invoice-expired',
    title: 'Invoice ledger expiration window has elapsed',
    status: 410,
  },
  InvoiceMismatch: {
    slug: 'invoice-mismatch',
    title: 'Transfer parameters do not match registered on-chain invoice',
    status: 402,
  },
  InvoiceNotFound: {
    slug: 'invoice-not-found',
    title: 'Invoice is not registered on the Soroban vault',
    status: 404,
  },
  MandateNotFound: {
    slug: 'mandate-not-found',
    title: 'Buyer mandate is not registered on the Soroban vault',
    status: 404,
  },
  MandateMismatch: {
    slug: 'mandate-mismatch',
    title: 'Canonical v2 purchase commitment differs from buyer mandate',
    status: 402,
  },
  MandateExpired: {
    slug: 'mandate-expired',
    title: 'Buyer mandate ledger expiration window has elapsed',
    status: 410,
  },
  MandateExceeded: {
    slug: 'mandate-exceeded',
    title: 'Purchase exceeds remaining Soroban mandate allowance',
    status: 402,
  },
  MandateRevoked: {
    slug: 'mandate-revoked',
    title: 'Buyer mandate was revoked by vault owner',
    status: 403,
  },
  InvoiceOnlyMode: {
    slug: 'invoice-only-mode',
    title: 'Vault enforces invoice-only mandate mode; direct spend is disabled',
    status: 403,
  },
  InvoiceUnpaid: {
    slug: 'invoice-unpaid',
    title: 'Invoice has not been settled on-chain',
    status: 409,
  },
  InvoiceAlreadyRefunded: {
    slug: 'invoice-already-refunded',
    title: 'Invoice has already been refunded on-chain',
    status: 409,
  },
  AgentSignerNotSet: {
    slug: 'agent-signer-not-set',
    title: 'Agent Ed25519 custom-account signer is not registered or was cleared',
    status: 403,
  },
  UnsupportedAuthContext: {
    slug: 'unsupported-auth-context',
    title: 'Soroban authorization context violates vault single-transfer policy',
    status: 403,
  },
  InvoiceCancelled: {
    slug: 'invoice-cancelled',
    title: 'Invoice was cancelled before settlement',
    status: 409,
  },
  UnauthorizedCancel: {
    slug: 'unauthorized-cancel',
    title: 'Caller is not authorized to cancel this invoice',
    status: 403,
  },
  PaymentOutcomeUncertain: {
    slug: 'payment-outcome-uncertain',
    title: 'Payment settlement outcome uncertain; reconcile before retrying',
    status: 504,
  },
  DeliveryVerificationFailed: {
    slug: 'delivery-verification-failed',
    title: 'Merchant delivery response failed post-payment verification',
    status: 502,
  },
  PaymentRejected: {
    slug: 'payment-rejected',
    title: 'Autonomous purchase rejected before settlement',
    status: 402,
  },
});

export function classifySorobanContractError(input) {
  const text = String(input?.message ?? input ?? '');
  if (!text) return null;
  const numMatch = text.match(/Error\(\s*Contract\s*,\s*#(\d+)\s*\)/i) ?? text.match(/(?:^|[\s(])#(\d+)\b/);
  if (numMatch) {
    const num = Number(numMatch[1]);
    const name = SOROBAN_NAME_BY_CODE[num];
    if (name) {
      return { code: name, sorobanErrorCode: num, status: PROBLEM_CATALOG[name]?.status ?? 402 };
    }
  }
  for (const [name, num] of Object.entries(SOROBAN_CODE_BY_NAME)) {
    if (new RegExp(`\\b${name}\\b`, 'i').test(text)) {
      return { code: name, sorobanErrorCode: num, status: PROBLEM_CATALOG[name]?.status ?? 402 };
    }
  }
  return null;
}

function safeHttpStatus(candidate, fallback) {
  return Number.isInteger(candidate) && candidate >= 400 && candidate <= 599 ? candidate : fallback;
}

function safeDetail(candidate, fallback) {
  if (typeof candidate === 'string') {
    return candidate.trim().length > 0 ? candidate : fallback;
  }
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

function inferCodeFromGuardedFetch(result) {
  if (result?.paymentUncertain === true) return 'PaymentOutcomeUncertain';
  if (typeof result?.code === 'string' && Object.hasOwn(PROBLEM_CATALOG, result.code)) {
    return result.code;
  }
  if (result?.receipt) return 'DeliveryVerificationFailed';
  const reason = String(result?.reason ?? '');
  const sorobanMatch = classifySorobanContractError(reason);
  if (sorobanMatch) return sorobanMatch.code;
  if (/outside.*allowlist/i.test(reason)) return 'MerchantNotAllowed';
  if (/mandate allowance/i.test(reason)) return 'MandateExceeded';
  if (/commitment|mandate binding failed/i.test(reason)) return 'MandateMismatch';
  if (/asset differs/i.test(reason)) return 'QuoteAssetMismatch';
  if (/network differs/i.test(reason)) return 'QuoteNetworkMismatch';
  if (/payTo destination differs|payee differs/i.test(reason)) return 'QuotePayeeMismatch';
  if (/exceeds budget|exceeds maxAmount|exceeds the buyer-approved price/i.test(reason)) return 'QuoteAmountExceeded';
  if (/could not parse 402 quote|invalid or missing price|unparseable 402 quote|invalid maxAmount|quote body/i.test(reason)) {
    return 'InvalidQuoteAmount';
  }
  return 'PaymentRejected';
}

/**
 * Format an order evaluation or guardedFetch rejection as RFC 9457 Problem Details.
 * Returns `null` when the order/result is allowed (`decision === 'allow'` or both layers pass).
 * Note (RFC 9457 §3.1.2): HTTP endpoints serializing a Problem Details response MUST use the
 * returned `problem.status` for both the HTTP response status code and the JSON `status` member.
 */
export function toProblemDetails(input, options = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('Expected an order evaluation or guardedFetch result object');
  }
  const instance = safeUriReference(options.instance);

  // Shape A: evaluateCandidateOrder(...) output
  if (input.layer1Sdk && input.layer2Soroban) {
    const l1Ok = input.layer1Sdk.allowed === true;
    const l2Ok = input.layer2Soroban.expectedAllowed === true;
    if (l1Ok && l2Ok) return null;

    const primaryLayer = !l1Ok ? 'layer1_sdk_presign' : 'layer2_soroban_check_auth';
    const rawCode = !l1Ok ? input.layer1Sdk.code : input.layer2Soroban.expectedCode;
    const code = typeof rawCode === 'string' && rawCode ? rawCode : 'PaymentRejected';
    const meta = PROBLEM_CATALOG[code] ?? PROBLEM_CATALOG.PaymentRejected;
    const sorobanCode = !l2Ok ? (SOROBAN_CODE_BY_NAME[input.layer2Soroban.expectedCode] ?? null) : null;
    const violatedFields = Array.isArray(input.diffs)
      ? input.diffs
        .filter((d) => d && d.changed)
        .map(({ field, approved, candidate }) => ({
          field: String(field),
          approved: String(approved ?? ''),
          candidate: String(candidate ?? ''),
        }))
      : [];

    const rawDetail = !l1Ok ? input.layer1Sdk.detail : input.layer2Soroban.detail;
    const approvedCommitment = options.approvedCommitment ?? input.approvedCommitment;
    return {
      type: `${PROBLEM_BASE_URI}${meta.slug}`,
      title: meta.title,
      status: meta.status,
      detail: safeDetail(rawDetail, meta.title),
      code,
      enforcementLayer: primaryLayer,
      sorobanErrorCode: sorobanCode,
      signedStroops: '0',
      agentSignerBalanceStroops: '0',
      ...(typeof approvedCommitment === 'string' && approvedCommitment ? { approvedCommitment } : {}),
      ...(typeof input.hash === 'string' && input.hash ? { candidateCommitment: input.hash } : {}),
      ...(instance ? { instance } : {}),
      violatedFields,
    };
  }

  // Shape B: guardedFetch(...) output
  if (input.decision === 'allow') return null;
  if (input.decision !== 'reject') {
    throw new TypeError('Unsupported input shape for toProblemDetails');
  }

  const uncertain = input.paymentUncertain === true || input.code === 'PaymentOutcomeUncertain'
    || options.code === 'PaymentOutcomeUncertain';
  const hasReceipt = Boolean(input.receipt || input.mppReceipt || input.settle?.success === true);
  const invoiceId = input.invoiceId ?? input.receipt?.invoiceId;
  const code = uncertain ? 'PaymentOutcomeUncertain' : options.code ?? inferCodeFromGuardedFetch(input);
  const meta = PROBLEM_CATALOG[code] ?? PROBLEM_CATALOG.PaymentRejected;
  const preserveUpstreamStatus = code === 'DeliveryVerificationFailed' || code === 'PaymentRejected';
  const status = !uncertain && options.status !== undefined
    ? safeHttpStatus(options.status, meta.status)
    : preserveUpstreamStatus
      ? safeHttpStatus(input.status, meta.status)
      : meta.status;
  const enforcementLayer = uncertain
    ? 'settlement_confirmation'
    : hasReceipt
      ? (input.enforcementLayer ?? 'delivery_verification')
      : (input.enforcementLayer ?? (SOROBAN_CODE_BY_NAME[code] ? 'layer2_soroban_check_auth' : 'layer1_sdk_presign'));
  const signedStroops = uncertain
    ? UNCERTAIN_SIGNED_STROOPS
    : hasReceipt
      ? 'settled_see_receipt'
      : '0';

  return {
    type: `${PROBLEM_BASE_URI}${meta.slug}`,
    title: meta.title,
    status,
    detail: safeDetail(input.reason, meta.title),
    code,
    enforcementLayer,
    sorobanErrorCode: Number.isInteger(input.sorobanErrorCode)
      ? input.sorobanErrorCode
      : (SOROBAN_CODE_BY_NAME[code] ?? null),
    signedStroops,
    paymentUncertain: uncertain,
    ...(uncertain && typeof invoiceId === 'string' && invoiceId.trim() ? { invoiceId } : {}),
    ...(typeof input.commitmentHash === 'string' && input.commitmentHash ? { approvedCommitment: input.commitmentHash } : {}),
    ...(input.purpose != null && String(input.purpose) ? { purpose: String(input.purpose) } : {}),
    ...(instance ? { instance } : {}),
    ...(hasReceipt ? { receiptPresent: true } : {}),
  };
}
