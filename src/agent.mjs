// Agent payment service: every payment the agent attempts goes through the
// policy engine first, is written to the audit log, and only then signed.
import crypto from 'node:crypto';
import { evaluate, Decision, defaultPolicy } from './policy.mjs';
import { store } from './store.mjs';
import { payXLM, EXPLORER_TX } from './stellar.mjs';
import { createInvoice, redeemInvoice } from './merchant.mjs';

export function currentPolicy(merchantPublicKey) {
  return store.policy(defaultPolicy([merchantPublicKey]));
}

/**
 * Attempt a payment from the agent wallet.
 * Returns {status, body} mirroring HTTP semantics for the API layer.
 */
export async function attemptPayment({ agent, merchant, destination, amountXLM, memo, humanApproved = false, purpose }) {
  const effective = currentPolicy(merchant.publicKey());
  const verdict = evaluate(effective, { spentTodayXLM: store.spentToday() }, {
    destination,
    amountXLM,
    humanApproved,
  });

  const base = {
    purpose: purpose || 'payment',
    destination,
    amountXLM: Number(amountXLM),
    decision: verdict.decision,
    reasons: verdict.reasons,
  };

  if (verdict.decision === Decision.BLOCKED) {
    store.addAudit({ ...base, txHash: null });
    return { status: 403, body: { ...base, message: 'Blocked by policy. Nothing was signed.' } };
  }

  if (verdict.decision === Decision.NEEDS_APPROVAL) {
    const pending = {
      id: crypto.randomUUID(),
      destination,
      amountXLM: Number(amountXLM),
      memo: memo || null,
      purpose: base.purpose,
      createdAt: new Date().toISOString(),
    };
    store.savePending([pending, ...store.pending()]);
    store.addAudit({ ...base, txHash: null, pendingId: pending.id });
    return {
      status: 202,
      body: { ...base, pendingId: pending.id, message: 'Waiting for human approval in the dashboard.' },
    };
  }

  // Reserve against the daily cap synchronously BEFORE signing, so two
  // concurrent payments cannot both pass the check-then-spend race.
  const reserve = store.reserveSpend(amountXLM, effective.dailyCapXLM);
  if (!reserve.ok) {
    const blocked = {
      ...base, decision: Decision.BLOCKED,
      reasons: [`daily cap would be exceeded (${reserve.spentTodayXLM} + ${amountXLM} > ${effective.dailyCapXLM} XLM)`],
    };
    store.addAudit({ ...blocked, txHash: null });
    return { status: 403, body: { ...blocked, message: 'Blocked by policy. Nothing was signed.' } };
  }
  let result;
  try {
    result = await payXLM({ fromKeypair: agent, destination, amountXLM, memo });
  } catch (err) {
    store.releaseSpend(amountXLM); // payment never submitted: give the cap back
    store.addAudit({ ...base, decision: 'PAYMENT_FAILED', reasons: [String(err?.message || err)], txHash: null });
    return { status: 502, body: { ...base, message: `Payment submission failed: ${err?.message || err}` } };
  }
  const entry = store.addAudit({ ...base, txHash: result.hash, ledger: result.ledger });
  return {
    status: 200,
    body: {
      ...base,
      txHash: result.hash,
      ledger: result.ledger,
      explorer: EXPLORER_TX + result.hash,
      auditId: entry.id,
      message: 'Payment submitted on Stellar testnet.',
    },
  };
}

export async function approvePending({ agent, merchant, pendingId }) {
  // Atomic claim: a second concurrent approve of the same id gets 404.
  const item = store.claimPending(pendingId);
  if (!item) return { status: 404, body: { error: 'pending approval not found' } };
  return attemptPayment({
    agent,
    merchant,
    destination: item.destination,
    amountXLM: item.amountXLM,
    memo: item.memo,
    purpose: item.purpose,
    humanApproved: true,
  });
}

/**
 * Full pay-per-call flow: request data -> 402 invoice -> policy check ->
 * pay on testnet with memo nonce -> redeem tx hash -> receive data.
 */
export async function buyData({ agent, merchant }) {
  const invoice = createInvoice(merchant.publicKey());
  store.addAudit({
    purpose: 'merchant-invoice',
    destination: merchant.publicKey(),
    amountXLM: invoice.priceXLM,
    decision: 'INVOICE_402',
    reasons: [`merchant quoted ${invoice.priceXLM} XLM, memo ${invoice.memo}`],
    txHash: null,
  });

  const payment = await attemptPayment({
    agent,
    merchant,
    destination: merchant.publicKey(),
    amountXLM: invoice.priceXLM,
    memo: invoice.memo,
    purpose: 'pay-per-call',
  });
  if (payment.status !== 200) {
    return { status: payment.status, body: { invoice, payment: payment.body } };
  }

  const redeemed = await redeemInvoice(invoice.id, payment.body.txHash, agent.publicKey());
  store.addAudit({
    purpose: 'merchant-redeem',
    destination: merchant.publicKey(),
    amountXLM: invoice.priceXLM,
    decision: redeemed.status === 200 ? 'DATA_RELEASED' : 'REDEEM_FAILED',
    reasons: [redeemed.status === 200 ? 'merchant verified payment on Horizon' : redeemed.body.error],
    txHash: payment.body.txHash,
  });
  return {
    status: redeemed.status,
    body: { invoice, payment: payment.body, merchant: redeemed.body },
  };
}
