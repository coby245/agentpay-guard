// Check the recorded shop pilot with Node and public Testnet Horizon reads.
import assert from 'node:assert/strict';
import { verify } from 'node:crypto';
import { readFileSync } from 'node:fs';

const HORIZON = 'https://horizon-testnet.stellar.org';
const HEX32 = /^[0-9a-f]{64}$/;
const WASM = '11843f097042ea78de56fba3d76a2b0386a3bdf4687e67fa37636184c0712aba';

// Stellar addresses are base32 with a version byte and a two-byte checksum.
// Horizon supplies the full addresses for comparison. We also need their raw keys.
export function rawKey(address) {
  assert.match(address, /^[GC][A-Z2-7]{55}$/);
  const bits = [...address].map(c => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
  return Buffer.from(bits.slice(8, -16).match(/.{8}/g).map(byte => parseInt(byte, 2)));
}

// Build the few XDR values we compare. Each number here is a big-endian 32-bit word.
export function xdr(...parts) {
  return Buffer.concat(parts.map(part => {
    if (Buffer.isBuffer(part)) return part;
    const word = Buffer.alloc(4);
    word.writeUInt32BE(part);
    return word;
  }));
}

export const symbol = name => xdr(15, name.length, Buffer.from(name.padEnd(Math.ceil(name.length / 4) * 4, '\0')));
export const bytes32 = hex => xdr(13, 32, Buffer.from(hex, 'hex'));

function checkOperation(e, order, step, records) {
  const { hash, ledger, time } = order[step];
  const seller = order.shop ?? e.shop; // Order 4 used another seller.
  const source = step === 'payment' ? e.paymentSource : seller;
  assert(records?.length === 1, 'expected one operation');
  const [op] = records;
  const tx = op.transaction;
  assert(tx?.hash === hash && op.transaction_hash === hash, 'transaction hash mismatch');
  assert(tx.successful === true && op.transaction_successful === true, 'transaction failed');
  assert(tx.source_account === source && op.source_account === source, 'wrong source account');
  assert(tx.ledger === ledger && tx.created_at === time, 'wrong ledger or close time');
  assert(tx.operation_count === 1 && op.type === 'invoke_host_function', 'unexpected operation');

  // The payment source signs the inner transaction when a sponsor pays the fee.
  const signed = step === 'payment' ? tx.inner_transaction : tx;
  assert(signed && HEX32.test(signed.hash), 'missing signed transaction');
  const key = { format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: rawKey(source).toString('base64url') } };
  assert(signed.signatures.some(s => verify(null, Buffer.from(signed.hash, 'hex'), key, Buffer.from(s, 'base64'))),
    'missing source signature');

  const vault = xdr(1, rawKey(order.vault));
  const invoice = bytes32(order.invoiceId);
  const envelope = Buffer.from(tx.envelope_xdr, 'base64');
  // Look for the contract code and persistent [Invoice, id] ledger keys in the envelope.
  assert(envelope.includes(xdr(7, Buffer.from(WASM, 'hex'))), 'missing WASM key');
  assert(envelope.includes(xdr(6, vault, 16, 1, 2, symbol('Invoice'), invoice, 1)), 'wrong vault or invoice');

  const args = op.parameters.map(p => Buffer.from(p.value, 'base64'));
  const method = { register: 'register_invoice', payment: 'transfer', refund: 'refund_invoice' }[step];
  assert(args[1]?.equals(symbol(method)), `expected ${method}`);
  const shop = xdr(18, 0, 0, rawKey(seller));
  const amount = xdr(10, 0, 0, 0, 15_000_000); // i128 stroops
  if (step === 'payment') {
    assert(args[2].equals(xdr(18, vault)) && args[3].equals(shop) && args[4].equals(amount), 'wrong transfer arguments');
  } else {
    assert(args[0].equals(xdr(18, vault)), 'wrong vault contract');
  }
  const moves = op.asset_balance_changes ?? [];
  if (step === 'register') {
    assert(args[2].equals(shop), 'wrong shop on invoice');
    assert(args[3].equals(amount), 'wrong invoice amount');
    assert(args[4].equals(bytes32(order.purposeHash)), 'wrong purpose hash');
    assert(moves.length === 0, 'unexpected transfer at registration');
    return;
  }
  if (step === 'refund') assert(args[2].equals(invoice), 'wrong refund invoice');
  const [from, to] = step === 'payment' ? [order.vault, seller] : [seller, order.vault];
  const [move] = moves;
  assert(moves.length === 1 && move.type === 'transfer' && move.asset_type === 'native'
    && move.from === from && move.to === to && move.amount === e.amountXlm,
    `expected 1.5 XLM from ${from} to ${to}`);
}

export async function verifyShopPilot(e, fetchFn = fetch) {
  assert(e.network === 'stellar:testnet' && e.amountXlm === '1.5000000' && e.wasmHash === WASM, 'wrong pilot terms');
  assert(e.orders.length === 4 && new Set(e.orders.map(o => o.vault)).size === 4, 'expected four vaults');
  const checks = e.orders.flatMap(order => {
    assert(HEX32.test(order.invoiceId) && HEX32.test(order.purposeHash), 'invalid invoice or purpose hash');
    return ['register', 'payment', ...(order.refund ? ['refund'] : [])].map(step => ({ order, step }));
  });
  const hashes = checks.map(({ order, step }) => order[step]?.hash);
  assert(hashes.length === 9 && hashes.every(h => HEX32.test(h)) && new Set(hashes).size === 9, 'expected nine different transactions');

  const failed = [], unavailable = [];
  await Promise.all(checks.map(async ({ order, step }) => {
    const { hash } = order[step];
    const label = `${step} ${hash}`;
    let page;
    try {
      const url = `${HORIZON}/transactions/${hash}/operations?join=transactions`;
      const response = await fetchFn(url, { method: 'GET', signal: AbortSignal.timeout(20_000) });
      if (response.status === 404) return failed.push(`${label} missing on Testnet`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      page = await response.json();
    } catch (error) {
      if (error instanceof SyntaxError) failed.push(`${label} invalid JSON`);
      else unavailable.push(`${label} ${error.message}`);
      return;
    }
    try {
      checkOperation(e, order, step, page?._embedded?.records);
    } catch (error) {
      failed.push(`${label} ${error.message}`);
    }
  }));
  return { failed, unavailable };
}

if (import.meta.main) {
  try {
    const evidence = JSON.parse(readFileSync(new URL('../docs/evidence-shop-pilot.json', import.meta.url), 'utf8'));
    const { failed, unavailable } = await verifyShopPilot(evidence);
    for (const msg of failed) console.error('FAIL', msg);
    for (const msg of unavailable) console.error('INCONCLUSIVE  Horizon unavailable', msg);
    process.exitCode = failed.length ? 1 : unavailable.length ? 2 : 0;
    if (!process.exitCode) console.log('PASS  9 Testnet transactions, 4 invoice registrations, 4 payments of 1.5 XLM and 1 full refund');
  } catch (error) {
    console.error('FAIL', error.message);
    process.exitCode = 1;
  }
}
