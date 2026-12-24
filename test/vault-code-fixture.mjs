import { readFileSync } from 'node:fs';
import { VAULT_WASM_SHA256 } from '../sdk/merchant-invoices.mjs';

const { xdr } = JSON.parse(readFileSync(new URL('../testdata/vault-instance.json', import.meta.url), 'utf8'));
const real = Buffer.from(xdr, 'base64');
const at = real.indexOf(Buffer.from(VAULT_WASM_SHA256, 'hex'));
const other = Buffer.from(real);
other[at] ^= 1;

/** RPC reply for a vault instance recorded on Testnet, or for the same contract running other code. */
export const vaultCode = (published = true) =>
  Response.json({ result: { entries: [{ xdr: (published ? real : other).toString('base64') }] } });
