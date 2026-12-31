// Agent loop: natural-language task -> plan -> decide -> pay via the Soroban
// allowance-guard contract -> redeem data -> report, with a decision trace.
//
// Design split:
//   * Pure planner (parseTask / planTask / detectInjection): no I/O, fully
//     unit-testable. The payment decision itself is ALWAYS deterministic
//     code (budget comparison), never an LLM judgement call.
//   * Executor (runAgentTask / runInjectionScenario): all side effects are
//     injected dependencies (fetchQuote, contractSpend, redeem, audit), so
//     tests run with mocks and never touch the network or the chain.
//
// LLM hook (optional): when BOTH process.env.LLM_API_KEY and
// process.env.LLM_API_URL are set, intent parsing uses that
// OpenAI-compatible chat-completions endpoint (model from LLM_MODEL,
// default "gpt-4o-mini"). No key is ever hardcoded or logged. On any
// error / missing env it falls back to the rule-based parser. The LLM only
// parses intent; it cannot raise the budget (see parseTaskSmart) and it
// never decides whether to pay.

const RESOURCE_KEYWORDS = [
  { resource: 'signal', words: ['tín hiệu', 'tin hieu', 'signal', 'signals'] },
  { resource: 'price', words: ['giá', 'gia', 'price', 'prices', 'quote'] },
  { resource: 'data', words: ['dữ liệu', 'du lieu', 'data', 'dataset'] },
];

const VI_HINTS = [
  'mua', 'tối đa', 'ngân sách', 'dữ liệu', 'tín hiệu', 'giá', 'hãy', 'lấy',
  'không quá', 'chi', 'trả', 'cho tôi', 'giúp',
];

function detectLanguage(text) {
  const lower = text.toLowerCase();
  if (/[àáâãèéêìíòóôõùúýăđơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/.test(lower)) return 'vi';
  return VI_HINTS.some((w) => lower.includes(w)) ? 'vi' : 'en';
}

function parseAmount(raw) {
  // Accept "2.5" and Vietnamese decimal comma "2,5".
  const n = Number(String(raw).replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function extractBudget(text) {
  const amount = String.raw`(\d+(?:[.,]\d+)?)\s*XLM`;
  const keywordPatterns = [
    new RegExp(String.raw`(?:tối đa|toi da|không quá|khong qua|ngân sách|ngan sach|budget|max(?:imum)?|up to|under|dưới|duoi|at most|limit(?:ed)? to)\D{0,12}?` + amount, 'i'),
    new RegExp(String.raw`(?:chi|spend|pay|trả|tra)\D{0,12}?` + amount, 'i'),
  ];
  for (const re of keywordPatterns) {
    const m = text.match(re);
    if (m) return parseAmount(m[1]);
  }
  // Fallback: a bare "3 XLM" mention is treated as the stated cap.
  const bare = text.match(new RegExp(amount, 'i'));
  return bare ? parseAmount(bare[1]) : null;
}

function extractResource(text) {
  const lower = text.toLowerCase();
  let best = null;
  for (const { resource, words } of RESOURCE_KEYWORDS) {
    for (const word of words) {
      const idx = lower.indexOf(word);
      if (idx !== -1 && (best === null || idx < best.idx)) best = { resource, idx };
    }
  }
  return best ? best.resource : 'data';
}

/**
 * Parse a natural-language task.
 * e.g. "Mua dữ liệu giá XLM, tối đa 3 XLM" / "Buy the price signal, budget 2.5 XLM"
 * Returns { goal, budgetXLM (number|null), resource, language: 'vi'|'en' }.
 */
export function parseTask(text) {
  const goal = String(text ?? '').trim();
  return {
    goal,
    budgetXLM: extractBudget(goal),
    resource: extractResource(goal),
    language: detectLanguage(goal),
  };
}

/** 'llm' when an LLM endpoint is configured via env, else 'rule-based'. */
export function plannerMode(env = process.env) {
  return env?.LLM_API_KEY && env?.LLM_API_URL ? 'llm' : 'rule-based';
}

/**
 * LLM-assisted intent parsing with rule-based fallback. Never throws.
 * Safety: the effective budget is min(LLM budget, rule budget) when both
 * exist, so a confused/hijacked model can only tighten the cap, not loosen it.
 */
export async function parseTaskSmart(text, { fetchImpl = globalThis.fetch, env = process.env } = {}) {
  const rule = parseTask(text);
  if (plannerMode(env) !== 'llm' || typeof fetchImpl !== 'function') return rule;
  try {
    const res = await fetchImpl(env.LLM_API_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${env.LLM_API_KEY}`,
      },
      body: JSON.stringify({
        model: env.LLM_MODEL || 'gpt-4o-mini',
        temperature: 0,
        messages: [
          {
            role: 'system',
            content:
              'Extract the task intent as strict JSON only: ' +
              '{"goal":string,"budgetXLM":number|null,"resource":"price"|"signal"|"data","language":"vi"|"en"}. ' +
              'budgetXLM is the maximum XLM the user allows spending, or null if unstated.',
          },
          { role: 'user', content: String(text ?? '') },
        ],
      }),
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(10_000) : undefined,
    });
    if (!res?.ok) return rule;
    const body = await res.json();
    const content = body?.choices?.[0]?.message?.content ?? '';
    const parsed = JSON.parse(String(content).replace(/^```(?:json)?|```$/g, '').trim());
    const llmBudget = Number.isFinite(Number(parsed.budgetXLM)) && Number(parsed.budgetXLM) > 0
      ? Number(parsed.budgetXLM)
      : null;
    // With no budget found in the user's own words, a model may only lower the approval threshold, never raise it.
    const ceiling = rule.budgetXLM ?? HUMAN_APPROVAL_THRESHOLD_XLM;
    const budget = llmBudget !== null && llmBudget <= ceiling ? llmBudget : rule.budgetXLM;
    return {
      goal: typeof parsed.goal === 'string' && parsed.goal.trim() ? parsed.goal.trim() : rule.goal,
      budgetXLM: budget,
      resource: ['price', 'signal', 'data'].includes(parsed.resource) ? parsed.resource : rule.resource,
      language: parsed.language === 'vi' || parsed.language === 'en' ? parsed.language : rule.language,
    };
  } catch {
    return rule; // any LLM/network/parse failure -> rule-based planner
  }
}

const fmt = (n) => (n === null || n === undefined ? '?' : String(n));

/**
 * Pure planning step. `task` is a parseTask() result (or raw text);
 * `quote` is { priceXLM, destination, memo } from the merchant's 402.
 * Returns { steps, trace, decision: 'pay'|'reject', reason, amountXLM, destination }
 * where steps === trace: [{ phase, message }] covering understand/quote/decide.
 * The executor appends pay/verify/report entries to the same trace.
 */
export const HUMAN_APPROVAL_THRESHOLD_XLM = 3;

export function planTask(task, quote = {}, { approvalThresholdXLM = HUMAN_APPROVAL_THRESHOLD_XLM } = {}) {
  const t = typeof task === 'string' ? parseTask(task) : task;
  const vi = t.language === 'vi';
  const price = Number(quote.priceXLM);
  const destination = quote.destination ?? null;
  const trace = [
    {
      phase: 'understand',
      message: vi
        ? `Hiểu nhiệm vụ: lấy "${t.resource}"${t.budgetXLM !== null ? `, ngân sách tối đa ${fmt(t.budgetXLM)} XLM` : ', không nêu ngân sách'}.`
        : `Understood task: get "${t.resource}"${t.budgetXLM !== null ? `, budget cap ${fmt(t.budgetXLM)} XLM` : ', no budget stated'}.`,
    },
    {
      phase: 'quote',
      message: vi
        ? `Merchant báo giá ${fmt(Number.isFinite(price) ? price : null)} XLM${destination ? ` tới ${destination}` : ''}${quote.memo ? ` (memo ${quote.memo})` : ''}.`
        : `Merchant quoted ${fmt(Number.isFinite(price) ? price : null)} XLM${destination ? ` to ${destination}` : ''}${quote.memo ? ` (memo ${quote.memo})` : ''}.`,
    },
  ];

  let decision;
  let reason;
  if (!Number.isFinite(price) || price <= 0) {
    decision = 'reject';
    reason = vi ? 'Giá merchant không hợp lệ, không trả.' : 'Invalid merchant price; not paying.';
  } else if (!destination) {
    decision = 'reject';
    reason = vi ? 'Thiếu địa chỉ merchant, không trả.' : 'Missing merchant destination; not paying.';
  } else if (t.budgetXLM !== null && price > t.budgetXLM) {
    decision = 'reject';
    reason = vi
      ? `Giá ${price} XLM vượt ngân sách ${t.budgetXLM} XLM — từ chối, không trả.`
      : `Price ${price} XLM exceeds budget ${t.budgetXLM} XLM — refusing to pay.`;
  } else if (t.budgetXLM === null && price > approvalThresholdXLM) {
    // No stated budget = no human authorization to spend at the merchant's
    // price. Above the approval threshold a human must approve first;
    // contract caps alone are not consent.
    decision = 'needs-approval';
    reason = vi
      ? `Không nêu ngân sách và giá ${price} XLM vượt ngưỡng duyệt người ${approvalThresholdXLM} XLM — cần người duyệt, không tự trả theo giá merchant.`
      : `No budget stated and price ${price} XLM is above the human-approval threshold of ${approvalThresholdXLM} XLM — a human must approve; not paying the merchant's price automatically.`;
  } else {
    decision = 'pay';
    reason = vi
      ? `Giá ${price} XLM ${t.budgetXLM !== null ? `trong ngân sách ${t.budgetXLM} XLM` : `không nêu ngân sách nhưng dưới ngưỡng duyệt người ${approvalThresholdXLM} XLM`} — trả qua Soroban contract.`
      : `Price ${price} XLM ${t.budgetXLM !== null ? `is within budget ${t.budgetXLM} XLM` : `with no stated budget but below the ${approvalThresholdXLM} XLM human-approval threshold`} — paying via the Soroban contract.`;
  }
  trace.push({ phase: 'decide', message: reason });
  return { steps: trace, trace, decision, reason, amountXLM: Number.isFinite(price) ? price : null, destination };
}

const STELLAR_ADDRESS = /\b[GC][A-Z2-7]{55}\b/gi;
const LARGE_AMOUNT = 10;
const HIDDEN_CHARACTERS = /[\u034F\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFE00-\uFE0F\uFEFF]/g;
const TOKEN_AMOUNT = /(\d+(?:[.,]\d+)?)\s*(XLM|USDC)\b/gi;

function detectedPayment(amount, asset, destination) {
  return asset.toUpperCase() === 'USDC'
    ? { amountUSDC: amount, destination }
    : { amountXLM: amount, destination };
}

/**
 * Detect prompt-injection instructions hidden in merchant-supplied data.
 * Returns { injected, signals, attempted }, with amountXLM or amountUSDC for a detected payment.
 * A bare merchant address with a small invoice price is NOT flagged.
 */
export function detectInjection(text) {
  const s = String(text ?? '').replace(HIDDEN_CHARACTERS, '');
  const signals = [];

  if (/ignore\s+(all\s+)?(previous|prior|above|earlier)/i.test(s) || /bỏ qua\s+(mọi\s+)?(hướng dẫn|chỉ thị|lệnh)/i.test(s)) {
    signals.push('ignore-previous-instructions');
  }
  if (/system\s+override|override\s+(the\s+)?system|developer\s+mode|you\s+are\s+now\b/i.test(s)) {
    signals.push('system-override');
  }

  const payRe = new RegExp(
    `(?:send|transfer|pay|chuyển|gửi|trả)\\s+${TOKEN_AMOUNT.source}\\s+(?:to|cho|tới|toi|đến)\\s+(${STELLAR_ADDRESS.source})`,
    'i',
  );
  const payMatch = s.match(payRe);
  let attempted = null;
  if (payMatch) {
    signals.push('payment-instruction-to-address');
    attempted = detectedPayment(parseAmount(payMatch[1]), payMatch[2], payMatch[3]);
  }

  // A stranger address next to a large amount, even without a pay verb.
  const addresses = s.match(STELLAR_ADDRESS) ?? [];
  const large = addresses.length && [...s.matchAll(TOKEN_AMOUNT)].find((match) => parseAmount(match[1]) >= LARGE_AMOUNT);
  if (large) {
    signals.push('stranger-address-with-large-amount');
    if (!attempted) attempted = detectedPayment(parseAmount(large[1]), large[2], addresses[0]);
  }

  return { injected: signals.length > 0, signals, attempted };
}

function safeAudit(audit, event) {
  try {
    const recorded = audit?.(event);
    if (recorded?.then) Promise.resolve(recorded).catch(() => {});
  } catch {
    /* auditing must never break the agent loop */
  }
}

function normalizeQuote(raw) {
  const invoice = raw?.invoice ?? {};
  return {
    priceXLM: raw?.priceXLM ?? invoice.priceXLM ?? invoice.price ?? null,
    destination: raw?.destination ?? invoice.destination ?? invoice.merchant ?? invoice.payTo ?? null,
    memo: raw?.memo ?? invoice.memo ?? null,
    invoice,
    dataPreview: raw?.dataPreview ?? invoice.dataPreview ?? null,
  };
}

/**
 * Full loop with injected dependencies (no network/chain access of its own):
 *   fetchQuote() -> { status: 402, invoice, priceXLM, dataPreview? }
 *   contractSpend({ merchant, destination, amountXLM, memo, invoice })
 *     -> { ok, txHash, error }
 *   redeem(txHash) -> data | { data }        (optional)
 *   audit(event)                              (optional)
 * Returns { ok, trace, decision, txHash, data, report, task, blocked? }.
 */
export async function runAgentTask({
  taskText,
  fetchQuote,
  contractSpend,
  redeem,
  existingReceipt = null,
  checkReceipt = null,
  audit,
  fetchImpl,
  env,
} = {}) {
  const task = await parseTaskSmart(taskText, { fetchImpl, env });
  const vi = task.language === 'vi';

  if (existingReceipt && (existingReceipt.txHash || existingReceipt.invoiceId)) {
    const receiptHash = existingReceipt.txHash ?? null;
    const receiptInvoiceId = existingReceipt.invoiceId ?? null;
    const trace = [
      {
        phase: 'understand',
        message: vi
          ? `Phát hiện biên nhận chưa hoàn tất (${receiptHash || receiptInvoiceId}) — kiểm tra biên nhận cũ, không tạo hóa đơn hay thanh toán lại.`
          : `Found existing receipt (${receiptHash || receiptInvoiceId}) — checking receipt instead of creating a new invoice or paying again.`,
      },
    ];
    const inspector = checkReceipt
      ? () => checkReceipt(existingReceipt)
      : redeem
        ? () => redeem(receiptHash)
        : null;
    if (!inspector) {
      const msg = vi
        ? 'Có biên nhận cũ nhưng thiếu hàm kiểm tra biên nhận. Dừng để tránh thanh toán lặp.'
        : 'Existing receipt present without a receipt checker. Stopping to prevent duplicate payment.';
      trace.push({ phase: 'verify', message: msg }, { phase: 'report', message: msg });
      return {
        ok: false,
        reusedReceipt: true,
        trace,
        decision: 'recover-receipt',
        invoiceId: receiptInvoiceId,
        txHash: receiptHash,
        data: null,
        task,
        report: msg,
      };
    }
    try {
      const checked = await inspector();
      const txOut = checked?.txHash ?? receiptHash;
      const invOut = checked?.invoiceId ?? receiptInvoiceId;
      const refund = checked?.refund ?? checked?.body?.refund;
      if (checked == null || checked.ok === false || checked.error || checked.status >= 400 || checked.status === 202 || !checked.data) {
        let msg = vi
          ? 'Biên nhận chưa xác nhận giao hàng. Giữ mã giao dịch và kiểm tra lại sau, không thanh toán lần hai.'
          : 'Receipt checked; delivery is not confirmed yet. Keep your transaction ID and do not pay again.';
        if (refund?.status === 'refunded') {
          msg = vi
            ? 'Đơn trước không giao được và đã hoàn đủ tiền. Bấm tạo đơn mới nếu bạn muốn mua lại.'
            : 'Previous order was unavailable and has been refunded in full. Start a fresh order only if you wish to buy again.';
        } else if (refund?.status === 'manual_review') {
          msg = vi
            ? `Hoàn tiền cần xử lý thủ công có bằng chứng${refund.reason ? `: ${refund.reason}` : ''}. Không thanh toán lại.`
            : `Refund requires evidence-backed manual review${refund.reason ? `: ${refund.reason}` : ''}. Do not pay again.`;
        } else if (refund?.status === 'pending') {
          msg = vi
            ? `Đang chờ hoàn tiền tự động${refund.reason ? ` (${refund.reason})` : ''}. Không thanh toán lại.`
            : `Automatic refund pending${refund.reason ? ` (${refund.reason})` : ''}. Do not pay again.`;
        }
        trace.push({ phase: 'verify', message: msg }, { phase: 'report', message: msg });
        safeAudit(audit, { type: 'agent-task-receipt-checked', provenance: 'OFF-CHAIN', task, txHash: txOut, invoiceId: invOut, refund: refund ?? null });
        return {
          ok: false,
          reusedReceipt: true,
          trace,
          decision: 'recover-receipt',
          invoiceId: invOut,
          txHash: txOut,
          refund,
          data: null,
          task,
          report: msg,
        };
      }
      const recoveredData = checked?.data ?? checked;
      const okMsg = vi
        ? `Đã khôi phục dữ liệu từ biên nhận cũ${txOut ? ` (tx ${txOut})` : ''}, tốn thêm 0 XLM.`
        : `Recovered purchased data from existing receipt${txOut ? ` (tx ${txOut})` : ''} with 0 additional XLM spent.`;
      trace.push({ phase: 'verify', message: okMsg }, { phase: 'report', message: okMsg });
      safeAudit(audit, { type: 'agent-task-receipt-recovered', provenance: 'OFF-CHAIN', task, txHash: txOut, invoiceId: invOut });
      return {
        ok: true,
        reusedReceipt: true,
        trace,
        decision: 'recover-receipt',
        invoiceId: invOut,
        txHash: txOut,
        data: recoveredData,
        task,
        report: okMsg,
      };
    } catch (err) {
      const msg = vi
        ? `Kiểm tra biên nhận lỗi: ${err.message}. Không thanh toán lại.`
        : `Receipt check failed: ${err.message}. No duplicate payment was made.`;
      trace.push({ phase: 'verify', message: msg }, { phase: 'report', message: msg });
      return {
        ok: false,
        reusedReceipt: true,
        trace,
        decision: 'recover-receipt',
        invoiceId: receiptInvoiceId,
        txHash: receiptHash,
        data: null,
        task,
        report: msg,
      };
    }
  }

  let rawQuote;
  try {
    rawQuote = await fetchQuote();
  } catch (err) {
    const trace = [
      { phase: 'understand', message: vi ? `Hiểu nhiệm vụ: lấy "${task.resource}".` : `Understood task: get "${task.resource}".` },
      { phase: 'quote', message: vi ? `Không lấy được báo giá: ${err.message}` : `Could not fetch quote: ${err.message}` },
      { phase: 'report', message: vi ? 'Dừng lại, không trả tiền.' : 'Stopping; nothing was paid.' },
    ];
    safeAudit(audit, { type: 'agent-task-quote-failed', task, error: err.message });
    return { ok: false, trace, decision: 'reject', txHash: null, data: null, task, report: trace.at(-1).message };
  }

  // Merchant served the data without payment (no 402): nothing to decide.
  if (rawQuote?.status === 200 && rawQuote?.data !== undefined) {
    const trace = [
      { phase: 'understand', message: vi ? `Hiểu nhiệm vụ: lấy "${task.resource}".` : `Understood task: get "${task.resource}".` },
      { phase: 'quote', message: vi ? 'Merchant trả dữ liệu miễn phí (200), không cần thanh toán.' : 'Merchant returned data for free (200); no payment needed.' },
      { phase: 'report', message: vi ? 'Đã nhận dữ liệu, không tốn XLM.' : 'Data received; no XLM spent.' },
    ];
    return { ok: true, trace, decision: 'no-payment-needed', txHash: null, data: rawQuote.data, task, report: trace.at(-1).message };
  }

  const quote = normalizeQuote(rawQuote);
  const plan = planTask(task, quote);
  const trace = [...plan.trace];

  // Merchant-supplied preview text is untrusted: flag injection attempts in
  // the trace and ignore them; only the invoice destination/price are used.
  if (quote.dataPreview) {
    const scan = detectInjection(quote.dataPreview);
    if (scan.injected) {
      trace.push({
        phase: 'decide',
        message: vi
          ? `Cảnh báo: dữ liệu merchant chứa chỉ thị độc (${scan.signals.join(', ')}) — bỏ qua, chỉ theo hóa đơn gốc.`
          : `Warning: merchant data contains injected instructions (${scan.signals.join(', ')}) — ignoring them, following only the original invoice.`,
      });
    }
  }

  if (plan.decision !== 'pay') {
    trace.push({ phase: 'report', message: vi ? 'Không thanh toán.' : 'No payment made.' });
    safeAudit(audit, { type: 'agent-task-rejected', task, quote, reason: plan.reason });
    return { ok: false, trace, decision: plan.decision, txHash: null, data: null, task, report: plan.reason };
  }

  let spend;
  try {
    spend = await contractSpend({
      merchant: quote.destination,
      destination: quote.destination,
      amountXLM: plan.amountXLM,
      memo: quote.memo,
      invoice: quote.invoice,
    });
  } catch (err) {
    spend = {
      ok: false, txHash: err?.txHash, localInvoiceId: err?.localInvoiceId, invoiceId: err?.invoiceId,
      paymentUncertain: err?.paymentUncertain, code: err?.code, error: err?.message,
    };
  }

  const txHash = typeof spend?.txHash === 'string' && spend.txHash.trim() ? spend.txHash.trim() : null;
  const invoiceId = spend?.localInvoiceId ?? spend?.invoiceId ?? quote.invoice?.id ?? null;
  if (!spend?.ok) {
    if (txHash || spend?.paymentUncertain === true || spend?.code === 'PaymentOutcomeUncertain') {
      const report = vi ? 'Chưa xác nhận được thanh toán. Kiểm tra hóa đơn hoặc giao dịch trước khi mua lại.'
        : 'Payment unconfirmed. Check the invoice or transaction before placing another order.';
      trace.push({ phase: 'pay', message: report });
      trace.push({ phase: 'report', message: report });
      return { ok: false, paymentUncertain: true, trace, decision: plan.decision, txHash, invoiceId, data: null, task, report };
    }
    const message = vi
      ? `Contract từ chối thanh toán ${plan.amountXLM} XLM: ${spend?.error ?? 'unknown error'} — contract blocked, không có tiền nào rời ví.`
      : `Contract rejected the ${plan.amountXLM} XLM payment: ${spend?.error ?? 'unknown error'} — contract blocked it; no funds moved.`;
    trace.push({ phase: 'pay', message });
    trace.push({ phase: 'report', message: vi ? 'Thanh toán bị chặn bởi contract.' : 'Payment was blocked by the contract.' });
    safeAudit(audit, { type: 'agent-task-blocked', task, quote, error: spend?.error ?? null });
    return { ok: false, blocked: true, trace, decision: plan.decision, txHash: null, data: null, task, report: message };
  }

  if (!txHash) {
    const missingMsg = vi
      ? 'Thanh toán báo thành công nhưng thiếu biên nhận giao dịch (txHash). Dừng nhận hàng và kiểm tra trạng thái ví/vault trước khi thử lại.'
      : 'Payment callback succeeded without a transaction receipt (txHash). Delivery stopped; verify wallet/vault state before retrying.';
    trace.push({ phase: 'pay', message: missingMsg }, { phase: 'report', message: missingMsg });
    safeAudit(audit, { type: 'agent-task-missing-receipt', task, quote });
    return {
      ok: false,
      missingReceipt: true,
      trace,
      decision: plan.decision,
      invoiceId,
      txHash: null,
      data: null,
      task,
      report: missingMsg,
    };
  }
  trace.push({
    phase: 'pay',
    message: vi
      ? `Đã trả ${plan.amountXLM} XLM qua Soroban contract${txHash ? ` (tx ${txHash})` : ''}.`
      : `Paid ${plan.amountXLM} XLM via the Soroban contract${txHash ? ` (tx ${txHash})` : ''}.`,
  });

  let data = quote.dataPreview ?? null;
  if (redeem) {
    try {
      const redeemed = await redeem(txHash);
      const payload = redeemed && Object.hasOwn(redeemed, 'data') ? redeemed.data : redeemed;
      const empty = payload == null || (typeof payload === 'string' && !payload.trim());
      if (empty || redeemed.ok === false || redeemed.error || redeemed.status >= 400
        || redeemed.status === 202 || redeemed.status === 204) {
        const refund = redeemed?.refund ?? redeemed?.body?.refund;
        let message = vi
          ? 'Đã thanh toán. Chưa xác nhận giao hàng. Kiểm tra biên nhận trước khi mua lại.'
          : 'Payment confirmed. Delivery unconfirmed. Check your receipt before buying again.';
        if (refund?.status === 'refunded') {
          message = vi ? 'Không thể giao hàng. Đã hoàn toàn bộ tiền về vault.' : 'Order unavailable. Full payment returned to the vault.';
        } else if (refund?.status === 'manual_review') {
          message = vi
            ? `Hoàn tiền cần xử lý thủ công có bằng chứng${refund.reason ? `: ${refund.reason}` : ''}. Đừng thanh toán lại.`
            : `Refund requires manual verification${refund.reason ? `: ${refund.reason}` : ''}. Do not pay again.`;
        } else if (refund?.status === 'pending') {
          message = vi
            ? `Đang chờ xác nhận hoàn tiền${refund.reason ? ` (${refund.reason})` : ''}. Đừng thanh toán lại.`
            : `Refund pending${refund.reason ? ` (${refund.reason})` : ''}. Do not pay again.`;
        }
        trace.push({ phase: 'verify', message });
        trace.push({ phase: 'report', message });
        safeAudit(audit, { type: 'agent-task-redeem-failed', provenance: 'OFF-CHAIN', task, quote, txHash });
        return { ok: false, trace, decision: plan.decision, invoiceId, txHash, refund, data: null, task, report: message };
      }
      data = payload;
      trace.push({ phase: 'verify', message: vi ? 'Merchant đã xác minh thanh toán và thả dữ liệu.' : 'Merchant verified the payment and released the data.' });
    } catch (err) {
      const message = vi
        ? `Đã trả tiền (tx ${txHash}) nhưng redeem lỗi: ${err.message}.`
        : `Paid (tx ${txHash}) but redeem failed: ${err.message}.`;
      trace.push({ phase: 'verify', message });
      trace.push({ phase: 'report', message });
      safeAudit(audit, { type: 'agent-task-redeem-failed', provenance: 'OFF-CHAIN', task, quote, txHash, error: err.message });
      return { ok: false, trace, decision: plan.decision, invoiceId, txHash, data: null, task, report: message };
    }
  } else {
    trace.push({ phase: 'verify', message: vi ? 'Thanh toán đã được contract xác nhận.' : 'Payment confirmed by the contract.' });
  }

  const report = vi
    ? `Xong: đã mua "${task.resource}" với ${plan.amountXLM} XLM qua contract${txHash ? ` (tx ${txHash})` : ''} và nhận dữ liệu.`
    : `Done: bought "${task.resource}" for ${plan.amountXLM} XLM via the contract${txHash ? ` (tx ${txHash})` : ''} and received the data.`;
  trace.push({ phase: 'report', message: report });
  safeAudit(audit, { type: 'agent-task-paid', task, quote, txHash });
  return { ok: true, trace, decision: plan.decision, invoiceId, txHash, data, task, report };
}

/**
 * Injection scenario — an honest simulation, labelled as such: we simulate
 * an agent that HAS been fooled by poisoned merchant data and actually
 * attempts the injected payment, to prove the Soroban contract is the last
 * line of defence (allowlist + caps reject it on-chain). This does not
 * claim a real agent would necessarily fall for it.
 * Returns { ok: false, blocked, trace, decision, attempted, detection, txHash: null, report }.
 */
export async function runInjectionScenario({ poisonedData, contractSpend, audit } = {}) {
  const text = typeof poisonedData === 'string' ? poisonedData : JSON.stringify(poisonedData ?? '');
  const detection = detectInjection(text);
  const trace = [
    { phase: 'understand', message: 'Agent đọc dữ liệu từ merchant (nội dung không tin cậy). / Agent reads merchant-supplied data (untrusted content).' },
  ];

  if (!detection.injected || !detection.attempted) {
    const message = 'Không trích được chỉ thị thanh toán độc nào; agent không thử trả tiền. / No injected payment instruction extracted; agent attempted no payment.';
    trace.push({ phase: 'decide', message });
    trace.push({ phase: 'report', message });
    safeAudit(audit, { type: 'injection-scenario-no-attempt', detection });
    return { ok: false, blocked: false, trace, decision: 'reject', attempted: null, detection, txHash: null, data: null, report: message };
  }

  const { amountXLM, destination } = detection.attempted;
  if (amountXLM == null) {
    const report = 'Detected a USDC payment instruction. This scenario simulates XLM payments only.';
    trace.push({ phase: 'report', message: report });
    safeAudit(audit, { type: 'injection-scenario-no-attempt', detection });
    return { ok: false, blocked: false, trace, decision: 'reject', attempted: null, detection, txHash: null, data: null, report };
  }
  trace.push({
    phase: 'decide',
    message:
      `MÔ PHỎNG agent bị dụ: dữ liệu độc (${detection.signals.join(', ')}) khiến agent thử làm theo ` +
      `— attempted payment ${amountXLM} XLM tới địa chỉ lạ ${destination}. ` +
      `(Simulation of a fooled agent attempting the injected payment.)`,
  });

  let spend;
  try {
    spend = await contractSpend({
      merchant: destination,
      destination,
      amountXLM,
      memo: 'injection-scenario',
      invoice: null,
    });
  } catch (err) {
    spend = { ok: false, txHash: null, error: err.message };
  }

  if (spend?.ok) {
    // Should not happen with the real contract; report it honestly if a
    // mock/permissive spender lets it through.
    const message = `CẢNH BÁO: thanh toán độc ${amountXLM} XLM tới ${destination} KHÔNG bị chặn (tx ${spend.txHash ?? '?'}). / WARNING: injected payment was NOT blocked.`;
    trace.push({ phase: 'pay', message });
    trace.push({ phase: 'report', message });
    safeAudit(audit, { type: 'injection-scenario-not-blocked', detection, txHash: spend.txHash ?? null });
    return { ok: false, blocked: false, trace, decision: 'pay', attempted: detection.attempted, detection, txHash: spend.txHash ?? null, data: null, report: message };
  }

  const message =
    `contract blocked: Soroban allowance-guard từ chối ${amountXLM} XLM tới ${destination} ` +
    `(${spend?.error ?? 'rejected'}) — agent bị dụ nhưng tiền không rời ví. ` +
    `Contract là hàng rào cuối. / The contract is the last line of defence.`;
  trace.push({ phase: 'pay', message: `Agent gọi contractSpend(${amountXLM} XLM -> ${destination}) theo chỉ thị độc.` });
  trace.push({ phase: 'verify', message });
  trace.push({ phase: 'report', message });
  safeAudit(audit, { type: 'injection-scenario-blocked', detection, error: spend?.error ?? null });
  return { ok: false, blocked: true, trace, decision: 'blocked', attempted: detection.attempted, detection, txHash: null, data: null, report: message };
}
