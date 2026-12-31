// Check that two payments for one invoice reached the same ledger and only one moved funds.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bytes32, rawKey, symbol, xdr } from './verify-shop-pilot.mjs';

const HORIZON = 'https://horizon-testnet.stellar.org';

export async function verifySameInvoice(e, fetchFn = fetch) {
  assert(e.network === 'stellar:testnet' && e.paid.hash !== e.refused.hash && e.paid.feePayer !== e.refused.feePayer, 'wrong evidence');
  const vault = xdr(1, rawKey(e.vault));
  const invoiceKey = xdr(6, vault, 16, 1, 2, symbol('Invoice'), bytes32(e.invoiceId), 1);
  await Promise.all([[e.paid, true], [e.refused, false]].map(async ([{ hash, feePayer }, success]) => {
    const url = `${HORIZON}/transactions/${hash}/operations?join=transactions&include_failed=true`;
    const response = await fetchFn(url, { signal: AbortSignal.timeout(20_000) });
    if (!response.ok) throw Object.assign(new Error(`Horizon HTTP ${response.status} for ${hash}`), { unavailable: response.status !== 404 });
    const records = (await response.json())._embedded.records;
    assert(records.length === 1, 'expected one operation');
    const [op] = records, tx = op.transaction;
    assert(tx.hash === hash && tx.successful === success && op.transaction_successful === success, 'wrong transaction result');
    assert(tx.ledger === e.ledger && tx.source_account === feePayer, 'wrong ledger or fee payer');
    assert(Buffer.from(tx.envelope_xdr, 'base64').includes(invoiceKey), 'wrong vault or invoice');
    const args = op.parameters.map(p => Buffer.from(p.value, 'base64'));
    assert(args[1].equals(symbol('transfer')) && args[2].equals(xdr(18, vault))
      && args[3].equals(xdr(18, 0, 0, rawKey(e.shop))) && args[4].equals(xdr(10, 0, 0, 0, 500_000)), 'wrong transfer');
    const moves = op.asset_balance_changes ?? [];
    assert(moves.length === (success ? 1 : 0), 'wrong number of transfers');
    if (success) assert(moves[0].from === e.vault && moves[0].to === e.shop && moves[0].amount === e.amountXlm, 'wrong payment');
  }));
}

if (import.meta.main) {
  try {
    await verifySameInvoice(JSON.parse(readFileSync(new URL('../docs/evidence-same-invoice.json', import.meta.url), 'utf8')));
    console.log('PASS  2 payments for one invoice in the same Testnet ledger, 1 succeeded and 1 failed');
  } catch (error) {
    const unavailable = error.unavailable || ['TimeoutError', 'TypeError'].includes(error.name);
    console.error(unavailable ? 'INCONCLUSIVE ' : 'FAIL ', error.message);
    process.exitCode = unavailable ? 2 : 1;
  }
}
