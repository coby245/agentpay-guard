export const contractId = 'CCMHNV3TLJK6LL77VZNALOZUX637XE5RZA6PYTTT7DNSNSSC6LS57KQD';
export const mandateId = '8760f99eb749914b9503f993ca3ae7027b775d9846906d62777714cb13a51c64';
export const merchant = 'GAWZBGUSQIBENBJSAFESBBLLI272OWDHOB3UYOD5XBFGJLIVXFO36DCM';

const rpcUrl = 'https://soroban-testnet.stellar.org';
const timeoutMs = 10_000;
export const mandateExpiry = 7275845;
const accept = 'ACCEPT';
const mismatch = 'MandateMismatch (#16)';
const inconclusive = 'INCONCLUSIVE';

// Recorded v2 commitments for this public testnet mandate.
export const cases = Object.freeze([
  Object.freeze({
    name: 'approved',
    hash: 'ce7da7c588f92a4455617b81b2a67b2dc09c4f60fa32f764cc19aad278465dbe',
    expected: accept,
  }),
  Object.freeze({
    name: 'query',
    hash: '47b26d1a369a0403e7d65c578a13a2ac805a5475c73af7cfb91636d1c1c4e19f',
    expected: mismatch,
  }),
  Object.freeze({
    name: 'sku',
    hash: '6e6eea1dc1b7e38a9ca8dc4dec0355fc69287fb213a48bcafac0435c0b850799',
    expected: mismatch,
  }),
]);

const hexBytes = (hex) => Uint8Array.from(hex.match(/../g), (pair) => parseInt(pair, 16));
const isLedger = (value) => Number.isSafeInteger(value) && value > 0 && value <= 0xffffffff;
const errorMessage = (error) => error?.message || String(error);

async function withTimeout(label, request) {
  let timer;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs} ms`)), timeoutMs);
    });
    return await Promise.race([request(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Simulate three unsigned register_invoice transactions on Stellar testnet. */
export async function runComparison(sdk) {
  let server, contract, sequence, expiry;
  try {
    server = new sdk.rpc.Server(rpcUrl, { timeout: timeoutMs });
    contract = new sdk.Contract(contractId);
    const [latest, account] = await Promise.all([
      withTimeout('getLatestLedger', () => server.getLatestLedger()),
      withTimeout('getAccount', () => server.getAccount(merchant)),
    ]);
    if (!isLedger(latest?.sequence)) throw new Error('RPC did not return a valid latest ledger');
    sequence = account.sequenceNumber();
    if (latest.sequence >= mandateExpiry) throw new Error('The reference mandate has expired.');
    expiry = Math.min(latest.sequence + 200, mandateExpiry);
  } catch (error) {
    return cases.map(({ hash }) => ({
      hash, ledger: null, verdict: inconclusive, detail: errorMessage(error),
    }));
  }

  const val = (value, type) => sdk.nativeToScVal(value, { type });
  const bytes = (hex) => val(hexBytes(hex), 'bytes');
  return Promise.all(cases.map(async ({ hash, expected }) => {
    let ledger = null;
    try {
      // TransactionBuilder advances its source account's sequence when building.
      const source = new sdk.Account(merchant, sequence);
      const op = contract.call(
        'register_invoice',
        val(merchant, 'address'),
        val(15000000n, 'i128'),
        bytes(hash),
        val(expiry, 'u32'),
        val(16122026n, 'u64'),
        bytes(mandateId),
      );
      const tx = new sdk.TransactionBuilder(source, {
        fee: '1000000', networkPassphrase: sdk.Networks.TESTNET,
      }).addOperation(op).setTimeout(60).build();
      const result = await withTimeout('simulateTransaction', () => server.simulateTransaction(tx));
      if (!isLedger(result?.latestLedger)) throw new Error('Simulation did not report a valid ledger');
      ledger = result.latestLedger;

      let verdict;
      if (sdk.rpc.Api.isSimulationError(result)) {
        const primaryError = result.error?.split('\n', 1)[0].trim();
        if (!/^(?:HostError: )?Error\(Contract, #16\)$/.test(primaryError)) {
          throw new Error(primaryError || 'Simulation reported an unspecified error');
        }
        verdict = mismatch;
      } else {
        if (sdk.rpc.Api.isSimulationRestore(result)) throw new Error('Simulation requires ledger entry restoration');
        const invoiceId = result.result?.retval;
        if (invoiceId?.switch().name !== 'scvBytes' || invoiceId.bytes().length !== 32) {
          throw new Error('Simulation did not return a 32-byte invoice ID');
        }
        verdict = accept;
      }
      return verdict === expected
        ? { hash, ledger, verdict }
        : { hash, ledger, verdict, detail: `Expected ${expected}, observed ${verdict}` };
    } catch (error) {
      return { hash, ledger, verdict: inconclusive, detail: errorMessage(error) };
    }
  }));
}

export function comparisonStatus(rows) {
  if (rows.length !== cases.length || rows.some(row =>
    !isLedger(row.ledger) || row.verdict === inconclusive)) return 'INCONCLUSIVE';
  if (rows.some((row, i) => row.hash !== cases[i].hash || row.verdict !== cases[i].expected)) return 'UNEXPECTED';
  return new Set(rows.map(row => row.ledger)).size === 1 ? 'MATCH' : 'SPLIT_LEDGER';
}
