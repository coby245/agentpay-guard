import { RPC_URL } from '../../src/contract.mjs';
import { CliError } from './errors.mjs';

export async function currentLedger(fetchImpl = fetch) {
  try {
    const res = await fetchImpl(RPC_URL, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getLatestLedger' }),
    });
    if (res.ok) {
      const { result, error } = await res.json();
      const seq = result?.sequence;
      if (!error && Number.isInteger(seq) && seq > 0 && seq <= 0xffff_ffff) return seq;
    }
  } catch { /* Keep RPC diagnostics out of the command output. */ }
  throw new CliError('Could not read the latest Stellar Testnet ledger.');
}
