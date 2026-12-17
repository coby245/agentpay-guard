// RFC 9457 Problem Details (`application/problem+json`) formatter for AgentPay Guard.
//
// Converts either:
//   1. An `evaluateCandidateOrder(...)` / pre-sign policy evaluation result, or
//   2. A `guardedFetch(...)` rejection result (`{ decision: 'reject', ... }`)
// into a standard machine-readable RFC 9457 Problem Details JSON payload for
// HTTP 402 agents, facilitators, and MCP hosts.

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';
export const PROBLEM_BASE_URI = 'https://coby245.github.io/agentpay-guard/problems/';

const SOROBAN_CODE_BY_NAME = Object.freeze({
  MerchantNotAllowed: 5,
  MandateMismatch: 16,
  MandateExceeded: 18,
  InvoiceAlreadyRefunded: 23,
  InvoiceCancelled: 26,
});

const PROBLEM_CATALOG = Object.freeze({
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
  MerchantNotAllowed: {
    slug: 'merchant-not-allowed',
    title: 'Payee is outside the Soroban vault merchant allowlist',
    status: 402,
  },
  MandateMismatch: {
    slug: 'mandate-mismatch',
    title: 'Canonical v2 purchase commitment differs from buyer mandate',
    status: 402,
  },
  MandateExceeded: {
    slug: 'mandate-exceeded',
    title: 'Purchase exceeds remaining Soroban mandate allowance',
    status: 402,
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

function inferCodeFromGuardedFetch(result) {
  const reason = String(result?.reason ?? '');
  if (/asset differs/i.test(reason)) return 'QuoteAssetMismatch';
  if (/network differs/i.test(reason)) return 'QuoteNetworkMismatch';
  if (/payTo destination differs|merchant/i.test(reason)) return 'QuotePayeeMismatch';
  if (/exceeds budget|exceeds maxAmount|exceeds the buyer-approved price/i.test(reason)) return 'QuoteAmountExceeded';
  if (/commitment|MandateMismatch|#16/i.test(reason)) return 'MandateMismatch';
  if (/invalid or missing price|unparseable 402 quote|invalid maxAmount/i.test(reason)) return 'InvalidQuoteAmount';
  if (result?.receipt) return 'DeliveryVerificationFailed';
  return 'PaymentRejected';
}

/**
 * Format an order evaluation or guardedFetch rejection as RFC 9457 Problem Details.
 * Returns `null` when the order/result is allowed (`decision === 'allow'` or both layers pass).
 */
export function toProblemDetails(input, options = {}) {
  if (!input || typeof input !== 'object') {
    throw new TypeError('Expected an order evaluation or guardedFetch result object');
  }

  // Shape A: evaluateCandidateOrder(...) output
  if (input.layer1Sdk && input.layer2Soroban) {
    const l1Ok = input.layer1Sdk.allowed === true;
    const l2Ok = input.layer2Soroban.expectedAllowed === true;
    if (l1Ok && l2Ok) return null;

    const primaryLayer = !l1Ok ? 'layer1_sdk_presign' : 'layer2_soroban_check_auth';
    const code = !l1Ok ? input.layer1Sdk.code : input.layer2Soroban.expectedCode;
    const meta = PROBLEM_CATALOG[code] ?? PROBLEM_CATALOG.PaymentRejected;
    const sorobanCode = !l2Ok ? (SOROBAN_CODE_BY_NAME[input.layer2Soroban.expectedCode] ?? null) : null;
    const violatedFields = Array.isArray(input.diffs)
      ? input.diffs
        .filter((d) => d.changed)
        .map(({ field, approved, candidate }) => ({ field, approved, candidate }))
      : [];

    const doc = {
      type: `${PROBLEM_BASE_URI}${meta.slug}`,
      title: meta.title,
      status: meta.status,
      detail: !l1Ok ? input.layer1Sdk.detail : input.layer2Soroban.detail,
      code,
      enforcementLayer: primaryLayer,
      sorobanErrorCode: sorobanCode,
      signedStroops: '0',
      agentSignerBalanceStroops: '0',
      ...(options.approvedCommitment ? { approvedCommitment: options.approvedCommitment } : {}),
      ...(typeof input.hash === 'string' && input.hash ? { candidateCommitment: input.hash } : {}),
      ...(options.instance ? { instance: String(options.instance) } : {}),
      violatedFields,
    };
    return doc;
  }

  // Shape B: guardedFetch(...) output
  if (input.decision === 'allow') return null;
  if (input.decision !== 'reject') {
    throw new TypeError('Unsupported input shape for toProblemDetails');
  }

  const code = options.code ?? inferCodeFromGuardedFetch(input);
  const meta = PROBLEM_CATALOG[code] ?? PROBLEM_CATALOG.PaymentRejected;
  const hasReceipt = Boolean(input.receipt);
  const status = Number.isInteger(input.status) && input.status >= 400 ? input.status : meta.status;

  return {
    type: `${PROBLEM_BASE_URI}${meta.slug}`,
    title: meta.title,
    status,
    detail: String(input.reason ?? meta.title),
    code,
    enforcementLayer: hasReceipt ? 'delivery_verification' : 'layer1_sdk_presign',
    sorobanErrorCode: SOROBAN_CODE_BY_NAME[code] ?? null,
    signedStroops: hasReceipt ? 'settled_see_receipt' : '0',
    ...(input.commitmentHash ? { approvedCommitment: input.commitmentHash } : {}),
    ...(input.purpose ? { purpose: String(input.purpose) } : {}),
    ...(options.instance ? { instance: String(options.instance) } : {}),
    ...(hasReceipt ? { receiptPresent: true } : {}),
  };
}
