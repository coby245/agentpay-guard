// Agent payment service: every payment the agent attempts goes through the
// policy engine first, is written to the audit log, and only then signed.
import crypto from 'node:crypto';
import { evaluate, Decision, defaultPolicy } from './policy.mjs';
import { store, withStoreLockSync } from './store.mjs';
import { payXLM, EXPLORER_TX } from './stellar.mjs';
import {
  createInvoice,
  clearCheckoutInFlight,
  redeemInvoice,
  getInvoice,
  findRecoverableOrder,
  inspectReceipt,
  markDeliveryTransmitted,
} from './merchant.mjs';
import { bindPayment, clearRejectedPayment } from './refunds.mjs';

export function currentPolicy(merchantPublicKey) {
  return store.policy(defaultPolicy([merchantPublicKey]));
}

/**
 * Attempt a payment from the agent wallet.
 * Returns {status, body} mirroring HTTP semantics for the API layer.
 */
export async function attemptPayment({
  agent,
  merchant,
  destination,
  amountXLM,
  memo,
  humanApproved = false,
  purpose,
  beforeSubmit,
  onDefinitiveReject,
  payImpl = payXLM,
}) {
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
    withStoreLockSync(() => {
      store.savePending([pending, ...store.pending()]);
    });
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
      ...base,
      decision: Decision.BLOCKED,
      reasons: [`daily cap would be exceeded (${reserve.spentTodayXLM} + ${amountXLM} > ${effective.dailyCapXLM} XLM)`],
    };
    store.addAudit({ ...blocked, txHash: null });
    return { status: 403, body: { ...blocked, message: 'Blocked by policy. Nothing was signed.' } };
  }

  let submittedHash = null;
  let result;
  try {
    result = await payImpl({
      fromKeypair: agent,
      destination,
      amountXLM,
      memo,
      beforeSubmit: (txHash, meta) => {
        // A failed local bind aborts payXLM before it can broadcast.
        beforeSubmit?.(txHash, meta);
        submittedHash = txHash;
      },
    });
  } catch (err) {
    const definitiveReject = !submittedHash || Boolean(err?.response?.data?.extras?.result_codes);
    if (definitiveReject) {
      try {
        if (submittedHash) onDefinitiveReject?.(submittedHash, err);
      } finally {
        // Even a failed invoice cleanup cannot spend this reservation.
        store.releaseSpend(amountXLM, reserve.reservedDate);
      }
      store.addAudit({ ...base, decision: 'PAYMENT_FAILED', reasons: [String(err?.message || err)], txHash: null });
      return { status: 502, body: { ...base, message: `Payment submission failed: ${err?.message || err}` } };
    }
    // Ambiguous outcome after broadcast: preserve the reservation + txHash so
    // reconciliation / receipt check can verify settlement instead of double-paying.
    store.addAudit({
      ...base,
      decision: 'PAYMENT_UNCERTAIN',
      provenance: 'OFF-CHAIN',
      reasons: [`Submission response lost after broadcast: ${err?.message || err}`],
      txHash: submittedHash,
    });
    return {
      status: 202,
      body: {
        ...base,
        txHash: submittedHash,
        uncertain: true,
        explorer: EXPLORER_TX + submittedHash,
        message: 'Payment outcome uncertain after broadcast. Check the receipt before retrying.',
      },
    };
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
 * bind payment pre-submit -> pay on testnet -> redeem tx hash -> receive data.
 * Reuses an unresolved order receipt instead of charging twice unless
 * forceNewOrder is explicitly set.
 */
export async function buyData({
  agent,
  merchant,
  forceNewOrder = false,
  deferTransmitMark = false,
  payImpl,
  lookup,
  productFile,
  refundDeps,
}) {
  if (!forceNewOrder) {
    const existing = findRecoverableOrder(agent.publicKey(), merchant.publicKey());
    if (existing) {
      const checked = await inspectReceipt({
        invoiceId: existing.id,
        payer: agent.publicKey(),
        merchant,
        lookup,
        productFile,
        refundDeps,
      });
      if (checked.status === 200 && checked.body?.data && !deferTransmitMark) {
        markDeliveryTransmitted(existing.id, 'recovered_via_receipt');
        checked.body.deliveryStage = 'recovered_via_receipt';
      }
      store.addAudit({
        purpose: 'receipt-recovery',
        destination: merchant.publicKey(),
        amountXLM: 0,
        decision: checked.status === 200 && checked.body?.data ? 'DATA_RELEASED' : 'RECEIPT_CHECKED',
        provenance: 'OFF-CHAIN',
        reasons: [`Reused receipt for order ${existing.id} instead of creating a duplicate payment`],
        txHash: null,
      });
      return {
        status: checked.status,
        body: {
          reusedReceipt: true,
          invoice: getInvoice(existing.id) || existing,
          merchant: checked.body,
        },
      };
    }
  }

  const invoice = createInvoice(merchant.publicKey(), {
    payer: agent.publicKey(),
    checkoutInFlight: true,
  });
  store.addAudit({
    purpose: 'merchant-invoice',
    destination: merchant.publicKey(),
    amountXLM: invoice.priceXLM,
    decision: 'INVOICE_402',
    reasons: [`merchant quoted ${invoice.priceXLM} XLM, memo ${invoice.memo}`],
    txHash: null,
  });

  if (invoice.destination !== merchant.publicKey() || !(invoice.priceXLM > 0) || Date.parse(invoice.expiresAt) <= Date.now()) {
    clearCheckoutInFlight(invoice.id);
    return { status: 409, body: { error: 'final invoice quote validation failed before signing', invoice } };
  }

  let preboundHash = null;
  const payment = await attemptPayment({
    agent,
    merchant,
    destination: merchant.publicKey(),
    amountXLM: invoice.priceXLM,
    memo: invoice.memo,
    purpose: 'pay-per-call',
    payImpl,
    beforeSubmit: (txHash, meta) => {
      preboundHash = txHash;
      bindPayment(invoice.id, txHash, agent.publicKey(), null, { state: 'submitted', maxTime: meta?.maxTime });
    },
    onDefinitiveReject: (txHash) => clearRejectedPayment(invoice.id, txHash),
  });
  if (payment.status !== 200) {
    if (!getInvoice(invoice.id)?.payment) clearCheckoutInFlight(invoice.id);
    return { status: payment.status, body: { invoice: getInvoice(invoice.id) || invoice, payment: payment.body } };
  }

  const effectiveTxHash = payment.body?.txHash || preboundHash || null;
  if (!effectiveTxHash) {
    if (!getInvoice(invoice.id)?.payment) clearCheckoutInFlight(invoice.id);
    return {
      status: 202,
      body: {
        invoice: getInvoice(invoice.id) || invoice,
        payment: payment.body,
        error: 'Payment callback succeeded without a transaction receipt; check receipt before retrying.',
      },
    };
  }

  const currentAfterPay = getInvoice(invoice.id);
  if (currentAfterPay?.redeemedTxHash === effectiveTxHash) {
    const status = currentAfterPay.delivery === 'released' ? 200 : 503;
    return {
      status,
      body: {
        invoice: currentAfterPay,
        payment: { ...payment.body, txHash: effectiveTxHash },
        merchant: currentAfterPay.delivery === 'released'
          ? {
              invoiceId: currentAfterPay.id,
              resource: currentAfterPay.resource,
              paidXLM: currentAfterPay.priceXLM,
              txHash: effectiveTxHash,
              deliveryStage: currentAfterPay.deliveryStage || 'response_prepared',
              data: currentAfterPay.releasedPayload,
            }
          : {
              error: 'Order unavailable after payment',
              invoiceId: currentAfterPay.id,
              txHash: effectiveTxHash,
              refund: currentAfterPay.refund || null,
            },
      },
    };
  }

  if (currentAfterPay?.payment?.state === 'submitted') {
    bindPayment(invoice.id, effectiveTxHash, agent.publicKey(), null, { state: 'confirmed' });
  }
  const redeemed = await redeemInvoice(invoice.id, effectiveTxHash, agent.publicKey(), {
    merchant,
    lookup,
    productFile,
    refundDeps,
  });
  store.addAudit({
    purpose: 'merchant-redeem',
    destination: merchant.publicKey(),
    amountXLM: invoice.priceXLM,
    decision: redeemed.status === 200 ? 'DATA_RELEASED' : 'REDEEM_FAILED',
    reasons: [redeemed.status === 200 ? 'merchant verified payment on Horizon' : redeemed.body.error],
    txHash: effectiveTxHash,
  });
  return {
    status: redeemed.status,
    body: {
      invoice: getInvoice(invoice.id) || invoice,
      payment: { ...payment.body, txHash: effectiveTxHash },
      merchant: redeemed.body,
    },
  };
}
