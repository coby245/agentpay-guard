// Policy engine: decides whether an AI agent may sign a Stellar payment.
// Pure and synchronous so it can be unit-tested without any network access.

import { expandPlainDecimal } from './xlm.mjs';

export const Decision = Object.freeze({
  APPROVED: 'APPROVED',
  BLOCKED: 'BLOCKED',
  NEEDS_APPROVAL: 'NEEDS_APPROVAL',
});

export function defaultPolicy(allowlist = []) {
  return {
    perTxCapXLM: 10,        // hard cap: anything above is blocked outright
    dailyCapXLM: 25,        // hard cap on total spend per UTC day
    approvalThresholdXLM: 3, // above this (but within caps) a human must approve
    allowlist: [...allowlist],
  };
}

/**
 * @param {object} policy  {perTxCapXLM, dailyCapXLM, approvalThresholdXLM, allowlist[]}
 * @param {object} state   {spentTodayXLM}
 * @param {object} request {destination, amountXLM, humanApproved?}
 * @returns {{decision: string, reasons: string[]}}
 */
export function evaluate(policy, state, request) {
  const reasons = [];
  const amount = Number(request.amountXLM);

  if (!Number.isFinite(amount) || amount <= 0) {
    return { decision: Decision.BLOCKED, reasons: ['amount must be a positive number'] };
  }
  if (!request.destination || typeof request.destination !== 'string') {
    return { decision: Decision.BLOCKED, reasons: ['destination is required'] };
  }
  if (!policy.allowlist.includes(request.destination)) {
    reasons.push('destination is not on the allowlist');
    return { decision: Decision.BLOCKED, reasons };
  }
  if (amount > policy.perTxCapXLM) {
    reasons.push(`${amount} XLM exceeds the per-transaction cap of ${policy.perTxCapXLM} XLM`);
    return { decision: Decision.BLOCKED, reasons };
  }
  const spent = Number(state.spentTodayXLM || 0);
  let used = expandPlainDecimal(spent);
  // A numeric running total can drift by a floating-point rounding error.
  if (used === null && typeof state.spentTodayXLM === 'number') {
    const rounded = Number(spent.toFixed(7));
    if (Math.abs(spent - rounded) <= Number.EPSILON * spent) used = expandPlainDecimal(rounded);
  }
  const cost = expandPlainDecimal(request.amountXLM);
  const cap = expandPlainDecimal(policy.dailyCapXLM);
  if (used === null || cost === null || cost <= 0n || cap === null) {
    return { decision: Decision.BLOCKED, reasons: ['Amounts must use whole stroops.'] };
  }
  if (used + cost > cap) {
    reasons.push(
      `daily cap would be exceeded (${spent} + ${amount} > ${policy.dailyCapXLM} XLM)`,
    );
    return { decision: Decision.BLOCKED, reasons };
  }
  if (amount > policy.approvalThresholdXLM && !request.humanApproved) {
    reasons.push(
      `${amount} XLM is above the human-approval threshold of ${policy.approvalThresholdXLM} XLM`,
    );
    return { decision: Decision.NEEDS_APPROVAL, reasons };
  }
  reasons.push('within allowlist, per-transaction cap, daily cap and approval threshold');
  return { decision: Decision.APPROVED, reasons };
}

export function validatePolicy(policy) {
  const errors = [];
  for (const key of ['perTxCapXLM', 'dailyCapXLM', 'approvalThresholdXLM']) {
    if (!Number.isFinite(policy[key]) || policy[key] < 0) errors.push(`${key} must be >= 0`);
  }
  if (policy.approvalThresholdXLM > policy.perTxCapXLM) {
    errors.push('approvalThresholdXLM cannot exceed perTxCapXLM');
  }
  if (!Array.isArray(policy.allowlist)) errors.push('allowlist must be an array');
  return errors;
}
