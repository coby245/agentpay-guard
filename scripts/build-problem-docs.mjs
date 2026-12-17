// Generates static human-readable RFC 9457 Problem Type reference pages under
// `public/problems/<slug>/index.html` (and `live/problems/<slug>/index.html`) so
// every `type` URI emitted by `toProblemDetails(...)`, `formatOrderProblemDetails(...)`,
// or the MPP charge server resolves to HTTP 200 documentation per RFC 9457 §3.1.1.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PROBLEM_BASE_URI, PROBLEM_CATALOG, SOROBAN_CODE_BY_NAME } from '../sdk/problem-details.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const EXTRA_MPP_PROBLEMS = Object.freeze({
  MppVerificationFailed: {
    slug: 'mpp-verification-failed',
    title: 'MPP Smart-Account Verification Failed',
    status: 402,
    remediation: 'Re-fetch a fresh WWW-Authenticate Payment challenge, verify mandate/invoice parameters, and re-sign.',
  },
  MppChallengeReplay: {
    slug: 'mpp-challenge-replay',
    title: 'MPP Challenge Replay Rejected',
    status: 402,
    remediation: 'Do not reuse a settled or in-flight MPP challenge id; use the fresh WWW-Authenticate header returned in the 402 response.',
  },
  MppChallengeExpired: {
    slug: 'mpp-challenge-expired',
    title: 'MPP Challenge Expired',
    status: 402,
    remediation: 'Retry using the fresh WWW-Authenticate Payment challenge returned in the 402 response.',
  },
  InvalidMppCredential: {
    slug: 'invalid-mpp-credential',
    title: 'Malformed MPP Credential',
    status: 400,
    remediation: 'Encode Authorization: Payment as unpadded base64url JSON with { challenge, payload, source }.',
  },
  RpcUnavailable: {
    slug: 'rpc-unavailable',
    title: 'Soroban RPC Unavailable',
    status: 502,
    remediation: 'If paymentUncertain is true, query txHash on Horizon / Soroban RPC before retrying payment.',
  },
});

const REMEDIATION_BY_CODE = Object.freeze({
  InvalidQuoteAmount: 'Ensure the HTTP 402 quote provides a positive integer atomic amount (x402/MPP) or positive decimal token price (<= 7 decimals).',
  QuoteNetworkMismatch: 'Match the quoted CAIP-2 network (`stellar:testnet` or `stellar:pubnet`) to the buyer mandate.',
  QuoteAssetMismatch: 'Match the quoted SAC token contract (`XLM` or Circle `USDC`) to `commitment.asset`. 0 stroops were signed.',
  QuotePayeeMismatch: 'Match the quoted recipient / `payTo` address to `commitment.merchant`. 0 stroops were signed.',
  QuoteAmountExceeded: 'Lower the requested amount or ask the buyer owner to register a mandate with a higher `amountBoundStroops` ceiling.',
  MerchantNotAllowed: 'The Vault owner must allowlist the payee via `add_merchant_with_cap` (`ContractError #5`).',
  MandateMismatch: 'The candidate SKU, canonical sorted URL query, path, method, asset, or payee changed the SHA-256 v2 commitment (`ContractError #16`). 0 stroops were signed.',
  MandateExceeded: 'The purchase exceeds the remaining cumulative mandate budget (`ContractError #18`).',
  InvoiceAlreadyRefunded: 'This invoice was already refunded on-chain (`ContractError #23`); duplicate refunds are blocked.',
  InvoiceCancelled: 'This invoice was revoked via `cancel_invoice` (`ContractError #26`); request a new invoice under the active mandate.',
  PaymentOutcomeUncertain: 'STOP automatic retries! Reconcile wallet/Vault state or call MCP `verify_receipt` with the `invoiceId` / `txHash` before paying again.',
  DeliveryVerificationFailed: 'Payment receipt exists, but the merchant delivery failed post-settlement verification. Reconcile the salvaged receipt before retrying.',
  PaymentRejected: 'Inspect `detail` and `enforcementLayer` before re-attempting the purchase.',
});

const esc = (s) => String(s)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

function renderPageHtml({ title, bodyHtml }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} | AgentPay Guard RFC 9457 Registry</title>
<style>
:root{color-scheme:dark;--bg:#0b0e11;--panel:#161a1e;--surface:#1e2329;--ink:#eaecef;--muted:#848e9c;--line:#2b3139;--accent:#f0b90b;--mono:"JetBrains Mono",ui-monospace,Consolas,monospace;--sans:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.55 var(--sans);padding:24px 16px}
main{max-width:860px;margin:0 auto;background:var(--panel);border:1px solid var(--line);border-radius:4px;padding:20px 24px}
h1{font-size:18px;margin:0 0 6px}h2{font-size:14px;margin:18px 0 8px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
code,pre{font-family:var(--mono);font-size:12.5px}code{background:var(--surface);border:1px solid var(--line);padding:1px 6px;border-radius:3px}
pre{background:var(--bg);border:1px solid var(--line);border-radius:4px;padding:12px;overflow-x:auto}
a{color:var(--accent);text-decoration:none;font-weight:600}a:hover{text-decoration:underline}
table{width:100%;border-collapse:collapse;margin-top:8px}th,td{text-align:left;padding:8px;border-bottom:1px solid var(--line);font-size:13px}
th{color:var(--muted);font-weight:600}.pill{display:inline-block;padding:2px 8px;border-radius:3px;background:var(--surface);border:1px solid var(--line);font:600 12px var(--mono)}
</style>
</head>
<body>
<main>
${bodyHtml}
</main>
</body>
</html>
`;
}

export function buildProblemDocs(targetRoots = [path.resolve(REPO_ROOT, 'public/problems'), path.resolve(REPO_ROOT, 'live/problems')]) {
  const entries = [];
  for (const [code, meta] of Object.entries(PROBLEM_CATALOG)) {
    entries.push({
      code,
      slug: meta.slug,
      title: meta.title,
      status: meta.status,
      sorobanErrorCode: SOROBAN_CODE_BY_NAME[code] ?? null,
      remediation: REMEDIATION_BY_CODE[code] ?? REMEDIATION_BY_CODE.PaymentRejected,
    });
  }
  for (const [code, meta] of Object.entries(EXTRA_MPP_PROBLEMS)) {
    entries.push({
      code,
      slug: meta.slug,
      title: meta.title,
      status: meta.status,
      sorobanErrorCode: null,
      remediation: meta.remediation,
    });
  }

  const indexRows = entries.map((e) => (
    `<tr><td><a href="./${esc(e.slug)}/"><code>${esc(e.slug)}</code></a></td><td><code>${esc(e.code)}</code></td><td><span class="pill">HTTP ${e.status}</span></td><td>${e.sorobanErrorCode !== null ? `<code>#${e.sorobanErrorCode}</code>` : '—'}</td><td>${esc(e.title)}</td></tr>`
  )).join('\n');

  const indexHtml = renderPageHtml({
    title: 'RFC 9457 Problem Details Registry',
    bodyHtml: `<h1>AgentPay Guard v6.6 · RFC 9457 Problem Details Registry</h1>
<p>Machine-readable <code>application/problem+json</code> error definitions for HTTP 402 (<code>x402 v2</code> &amp; Stellar <code>MPP</code>) and MCP payment enforcement.</p>
<p><a href="../">← Return to Smart-Account Vault Terminal</a></p>
<table>
<thead><tr><th>Slug</th><th>Code</th><th>HTTP Status</th><th>Soroban</th><th>Summary</th></tr></thead>
<tbody>
${indexRows}
</tbody>
</table>`,
  });

  for (const rootDir of targetRoots) {
    fs.mkdirSync(rootDir, { recursive: true });
    fs.writeFileSync(path.join(rootDir, 'index.html'), indexHtml, 'utf8');
    for (const e of entries) {
      const dir = path.join(rootDir, e.slug);
      fs.mkdirSync(dir, { recursive: true });
      const sample = {
        type: `${PROBLEM_BASE_URI}${e.slug}`,
        title: e.title,
        status: e.status,
        detail: e.remediation,
        code: e.code,
        sorobanErrorCode: e.sorobanErrorCode,
        signedStroops: e.code === 'PaymentOutcomeUncertain'
          ? 'unknown_reconcile_before_retry'
          : e.code === 'DeliveryVerificationFailed'
            ? 'settled_see_receipt'
            : '0',
        ...(e.code === 'PaymentOutcomeUncertain' ? { paymentUncertain: true } : {}),
      };
      const page = renderPageHtml({
        title: `${e.code} (${e.slug})`,
        bodyHtml: `<h1><code>${esc(e.code)}</code> · ${esc(e.title)}</h1>
<p><span class="pill">HTTP ${e.status}</span> ${e.sorobanErrorCode !== null ? `<span class="pill">Soroban ContractError #${e.sorobanErrorCode}</span>` : ''} <span class="pill">application/problem+json</span></p>
<p><a href="../">← All RFC 9457 Problem Types</a> · <a href="../../">Smart-Account Vault Terminal</a></p>
<h2>Type URI</h2>
<p><code>${esc(PROBLEM_BASE_URI + e.slug)}</code></p>
<h2>Agent &amp; Developer Remediation</h2>
<p>${esc(e.remediation)}</p>
<h2>Example Payload</h2>
<pre>${esc(JSON.stringify(sample, null, 2))}</pre>`,
      });
      fs.writeFileSync(path.join(dir, 'index.html'), page, 'utf8');
    }
  }
  return entries.length;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const count = buildProblemDocs();
  console.log(`Generated ${count} RFC 9457 problem reference pages in public/problems and live/problems.`);
}
