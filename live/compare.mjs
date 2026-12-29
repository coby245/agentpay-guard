export const contractId = 'CAFAXY4KCV6KXLEMDQ2B7AY62SY4ZGW7ANBHS3NA42HFDYUXL4RI5ZC4';
export const mandateId = '4e37ef1f287ac66e9248b3224a9999d4d61fb2a3892f9317a6481dd35c643f40';
export const merchant = 'GDGRPC4HVVMT2NHASQPAKC6PL74QELRVNPNHPFUPGZM26JS4SNMFPC3G';

const rpcUrl = 'https://soroban-testnet.stellar.org';
const timeoutMs = 10_000;
export const mandateExpiry = 7275845;
const accept = 'ACCEPT';
const mismatch = 'MandateMismatch (#16)';
const inconclusive = 'INCONCLUSIVE';
const duplicateRefund = 'InvoiceAlreadyRefunded (#23)';
const cancelledSpend = 'InvoiceCancelled (#26)';
const price = 15_000_000n;
const nativeSac = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

function comparisonCases(approvedHash, queryHash, skuHash) {
  return Object.freeze([
    Object.freeze({ name: 'approved', hash: approvedHash, expected: accept }),
    Object.freeze({ name: 'query', hash: queryHash, expected: mismatch }),
    Object.freeze({ name: 'sku', hash: skuHash, expected: mismatch }),
  ]);
}

// Recorded v2 commitments for the Flagship Vault testnet mandate.
export const cases = comparisonCases(
  'c94c0db7571073745735df6e34aff11aefaa827925d5f9836bacc1f5e376082a',
  '45a8a9ce8f3e090bb8d05d74040cbec905c8a791164d6d9183ecf42ede664df0',
  '7a2aea95746a86b4fd57afee44c5aef29a1c58731c1ca42bc95f8c6a92b9c103',
);

export const flagshipProofs = Object.freeze({
  wasmSha256: '11843f097042ea78de56fba3d76a2b0386a3bdf4687e67fa37636184c0712aba',
  owner: 'GCQ3LZ75XJXVQFGYZ4NPC7V7FIEJ7P6RCQYRLZSAWHFJDFCFC6IL2MWZ',
  agent: 'GAKSRU4BGXO6QTGOX2SIQGSIIYQRI7BUTME5ULFLMDYEKO6X22LV6VIB',
  merchant2: 'GAZCM5SA57QLFJM3CT7FNHRV5ESDGDFXRZGC5DWBQC4IIBLLNZYHOX3X',
  agentEd25519PubHex: '1528d38135dde84ccebea4881a484621147c349b09da2cab60f0453bd7d6975f',
  facilitator: 'GA5T37OVGGKFCMB77YM6O4DJ5UFME643GXCTTZENHA762Z7NF2QZEBRH',
  keptInvoiceId: '4b642f5e013da266854085fed8bc48727902723c64198c47702d01ddee967684',
  keptSpendTx: 'af80c61bb80e0ee51b3e8019f8f182cc13c98c7e54e565b963f62f16878ca272',
  refundedInvoiceId: '0c42509a3c03677d23fe9778305a036b8eec10735a4cab71f8c825bb170f5a28',
  refundSpendTx: '6935c4c5097651597a0ee27bdae207cfa045fe1949f321df512dc60e44e46e4c',
  unauthorizedRefundTx: '262f576be9e5de54d9e983477a6d4b778adc43c358726641247436117e7c1637',
  refundTx: '49581c63b68438cf5638d52535cd6c3727274016a224411ae7aa0dd821233140',
  cancelledInvoiceId: '4b5c7ce4765bb2f9515f598fe1ae599d89bd940dc59e3def66c84257bd48980a',
  cancelTx: '7dd272e6255272cee3f3ef159a53e62211e07384843b013a1b7dc2c1bcd2b9cf',
  x402InvoiceId: '79de046cd11b97f5f78e634175de2ba2984a6fcc0b8523cb0d326d4b75658cce',
  x402TransferTx: '99b153e7fed7df5deea945f98ecef37e0d74162a51c4873f0692ca8c09790f86',
  mandateTx: 'af755292729f52dff359b045ac92e5b9452b3b78b71e8c2b9547af6435144f80',
  httpX402UsdcVaultId: 'CA7BE5CFSKLIS72TSY4QMGOZCU275Z64BQSERZGJVOY2WQDK722GKZJ5',
  httpX402ZeroBalanceAgent: 'GCKARQ3KB6BJNG5CY5YNSXPWXRQHIVDSNBWHS4RAHBHTOCFYHYFBA4ZB',
  httpX402SettleTx: '569cbcc13b9fd14bd6cbfac8a5e636895c0ccd481b2be317e9f592ed5ad86d0c',
  httpX402FacilitatorMode: 'hosted_x402_org',
});

export const legacyV63Fixture = Object.freeze({
  contractId: 'CDZFQ3FCNBJL3U2IVRMF3RGL34DWQ5AONH7NQL3527SNJQ4L22L3HO6A',
  mandateId: 'c6da1537c60b8909567b81f5cf90f9029ea1f3bfcf32aefa2552cce59f3e232a',
  merchant: 'GBBIGKHXUVMLYUZPH4PF4AG2JEXAV3VWHAYWPN7KJKA3WR6KQWOZEJAB',
  mandateExpiry: 7275845,
  cases: comparisonCases(
  '03dc157969f4f7cfbe8370eb99fdc75cde6b7e40a2b0112fe3c898025325770e',
  '4191ac442fd0d9cfd5f7714c980fea2c0bbd281a4c4ed52fe9c315a946654c4e',
  '5f08ef67f8e1cceebac38213591555c02ea18f4d5c4df3ce74b029f95d43939f',
  ),
});

export const legacyV61Fixture = Object.freeze({
  contractId: 'CCMHNV3TLJK6LL77VZNALOZUX637XE5RZA6PYTTT7DNSNSSC6LS57KQD',
  mandateId: '8760f99eb749914b9503f993ca3ae7027b775d9846906d62777714cb13a51c64',
  merchant: 'GAWZBGUSQIBENBJSAFESBBLLI272OWDHOB3UYOD5XBFGJLIVXFO36DCM',
  mandateExpiry: 7275845,
  cases: comparisonCases(
    'ce7da7c588f92a4455617b81b2a67b2dc09c4f60fa32f764cc19aad278465dbe',
    '47b26d1a369a0403e7d65c578a13a2ac805a5475c73af7cfb91636d1c1c4e19f',
    '6e6eea1dc1b7e38a9ca8dc4dec0355fc69287fb213a48bcafac0435c0b850799',
  ),
});

const hexBytes = (hex) => Uint8Array.from(hex.match(/../g), (pair) => parseInt(pair, 16));
const isLedger = (value) => Number.isSafeInteger(value) && value > 0 && value <= 0xffffffff;
export function simulationLedgerIssue(ledger, head = 0, expiry = Infinity, mandate = Infinity) {
  if (!isLedger(ledger)) return 'Simulation did not report a valid ledger.';
  if (ledger < head - 5) return 'Simulation ledger is more than 5 ledgers behind the latest RPC reading.';
  if (ledger >= mandate) return 'The reference mandate has expired.';
  if (ledger >= expiry) return 'The invoice expired during simulation. Run the comparison again.';
  return '';
}
const errorMessage = (error) => error?.message || String(error);
const primarySimulationError = (result) => result.error?.split('\n', 1)[0].trim();
const xdrType = (v) => (typeof v?.switch === 'function' ? v.switch().name : v?.type);
const xdrField = (obj, k) => (typeof obj?.[k] === 'function' ? obj[k]() : obj?.[k]);
const xdrBytes = (v) => {
  const raw = xdrField(v, 'bytes') ?? v;
  if (raw instanceof Uint8Array) return raw;
  if (raw?.value instanceof Uint8Array) return raw.value;
  return null;
};
const setXdrField = (obj, k, val) => {
  if (typeof obj?.[k] === 'function') obj[k](val);
  else obj[k] = val;
};

function buildUnsignedTransaction(sdk, address, sequence, operation) {
  // TransactionBuilder advances its source account's sequence when building.
  const source = new sdk.Account(address, sequence);
  return new sdk.TransactionBuilder(source, {
    fee: '1000000', networkPassphrase: sdk.Networks.TESTNET,
  }).addOperation(operation).setTimeout(60).build();
}

async function withTimeout(label, request) {
  let timer;
  const state = { expired: false };
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        state.expired = true;
        reject(new Error(`${label} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
    });
    return await Promise.race([request(state), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

const defaultFixture = { contractId, mandateId, merchant, mandateExpiry, cases };

/** Retry an otherwise matching batch if its responses span multiple ledgers. */
export async function runComparison(sdk, fixture = defaultFixture, { maxAttempts = 3, retryDelayMs = 250, server } = {}) {
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new RangeError('maxAttempts must be a positive integer');
  if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) throw new RangeError('retryDelayMs must be nonnegative');
  for (let attempt = 1; ; attempt++) {
    const rows = await compareOnce(sdk, fixture, server);
    const matches = rows.every((row, index) => isLedger(row.ledger) && row.verdict === fixture.cases[index].expected);
    if (attempt === maxAttempts || !matches || new Set(rows.map((row) => row.ledger)).size <= 1) return rows;
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
  }
}

function invoiceArgs(sdk, source, amount, hash, expiry, mandate) {
  const val = (value, type) => sdk.nativeToScVal(value, { type });
  return [val(source, 'address'), val(amount, 'i128'), val(hexBytes(hash), 'bytes'),
    val(expiry, 'u32'), val(16122026n, 'u64'), val(hexBytes(mandate), 'bytes')];
}

async function compareOnce(sdk, fixture, server) {
  const { contractId, mandateId, merchant, mandateExpiry, cases } = fixture;
  let contract, sequence, head, expiry;
  try {
    server ??= new sdk.rpc.Server(rpcUrl, { timeout: timeoutMs });
    contract = new sdk.Contract(contractId);
    const [latest, account] = await Promise.all([
      withTimeout('getLatestLedger', () => server.getLatestLedger()),
      withTimeout('getAccount', () => server.getAccount(merchant)),
    ]);
    if (!isLedger(latest?.sequence)) throw new Error('RPC did not return a valid latest ledger');
    sequence = account.sequenceNumber();
    head = latest.sequence;
    if (head >= mandateExpiry) throw new Error('The reference mandate has expired.');
    expiry = Math.min(head + 200, mandateExpiry);
  } catch (error) {
    return cases.map(({ hash }) => ({
      hash, ledger: null, verdict: inconclusive, detail: errorMessage(error),
    }));
  }

  return Promise.all(cases.map(async ({ hash, expected }) => {
    let ledger = null;
    try {
      const op = contract.call('register_invoice', ...invoiceArgs(sdk, merchant, price, hash, expiry, mandateId));
      const tx = buildUnsignedTransaction(sdk, merchant, sequence, op);
      const result = await withTimeout('simulateTransaction', (state) =>
        simulateWithOverloadRetry(sdk, server, tx, () => state.expired));
      ledger = isLedger(result?.latestLedger) ? result.latestLedger : null;
      const issue = simulationLedgerIssue(ledger, head, expiry, mandateExpiry);
      if (issue) throw new Error(issue);

      let verdict;
      if (sdk.rpc.Api.isSimulationError(result)) {
        const primaryError = primarySimulationError(result);
        if (!/^(?:HostError: )?Error\(Contract, #16\)$/.test(primaryError)) {
          throw new Error(primaryError || 'Simulation reported an unspecified error');
        }
        verdict = mismatch;
      } else {
        requireRegistration(sdk, result, 'invoice');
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
  const matchesFixture = [cases, legacyV63Fixture.cases, legacyV61Fixture.cases].some((fixtureCases) =>
    rows.every((row, i) => row.hash === fixtureCases[i].hash && row.verdict === fixtureCases[i].expected));
  if (!matchesFixture) return 'UNEXPECTED';
  return new Set(rows.map(row => row.ledger)).size === 1 ? 'MATCH' : 'SPLIT_LEDGER';
}

const isTransientOverload = (text) =>
  /preflight queue full|retry later|\b(?:429|502|503|504)\b/i.test(String(text ?? ''));

async function simulateWithOverloadRetry(sdk, server, tx, isExpired = () => false) {
  for (let attempt = 0; ; attempt++) {
    try {
      const sim = await server.simulateTransaction(tx);
      if (attempt < 2 && !isExpired() && sdk.rpc.Api.isSimulationError(sim)
        && isTransientOverload(primarySimulationError(sim))) {
        await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
        continue;
      }
      return sim;
    } catch (error) {
      if (attempt >= 2 || isExpired() || !isTransientOverload(errorMessage(error))) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }
}

function checkedSimulation(result, head, expiry) {
  const issue = simulationLedgerIssue(result?.latestLedger, head, expiry);
  if (issue) throw new Error(issue);
  return result;
}

function contractRejection(sdk, result, code) {
  return sdk.rpc.Api.isSimulationError(result)
    && new RegExp(`^(?:HostError: )?Error\\(Contract, #${code}\\)$`).test(primarySimulationError(result));
}

function simulationValue(sdk, result) {
  if (sdk.rpc.Api.isSimulationRestore(result)) throw new Error('Simulation requires ledger entry restoration');
  if (sdk.rpc.Api.isSimulationError(result)) {
    throw new Error(primarySimulationError(result) || 'Simulation reported an unspecified error');
  }
  return result.result?.retval;
}

function requireRegistration(sdk, result, kind) {
  const value = simulationValue(sdk, result);
  if (xdrType(value) !== 'scvBytes' || xdrBytes(value)?.length !== 32) {
    throw new Error(`Simulation did not return a 32-byte ${kind} ID`);
  }
}

function requireTrue(sdk, result, description) {
  const value = simulationValue(sdk, result);
  if (xdrType(value) !== 'scvBool' || xdrField(value, 'b') !== true) {
    throw new Error(`Expected a true ScVal for the ${description} invoice`);
  }
}

function requireRejection(sdk, result, code, expected) {
  if (!contractRejection(sdk, result, code)) {
    const observed = primarySimulationError(result);
    if (!observed) simulationValue(sdk, result);
    throw new Error(`Expected ${expected}, observed ${observed || 'no contract error'}`);
  }
}

/** Simulate five flagship checks without signing or submitting transactions. */
export async function verifyFlagshipCapabilities(sdk) {
  const unverified = {
    ok: false, ledger: null, refundVerified: false, duplicateRefundVerdict: inconclusive,
    cancelVerified: false, spendCancelledVerdict: inconclusive, x402SignerVerified: false,
  };
  try {
    return await withTimeout('Flagship capability verification', async (state) => {
      const server = new sdk.rpc.Server(rpcUrl, { timeout: timeoutMs });
      const contract = new sdk.Contract(contractId);
      const account = await server.getAccount(merchant);
      if (state.expired) throw new Error(`Flagship capability verification timed out after ${timeoutMs} ms`);
      const val = (value, type) => sdk.nativeToScVal(value, { type });
      const refunded = val(hexBytes(flagshipProofs.refundedInvoiceId), 'bytes');
      const cancelled = val(hexBytes(flagshipProofs.cancelledInvoiceId), 'bytes');
      const signer = hexBytes(flagshipProofs.agentEd25519PubHex);
      const checks = [
        ['is_refunded', [refunded], (result) => requireTrue(sdk, result, 'refunded')],
        ['refund_invoice', [refunded], (result) => requireRejection(sdk, result, 23, duplicateRefund)],
        ['is_cancelled', [cancelled], (result) => requireTrue(sdk, result, 'cancelled')],
        ['spend_invoice', [cancelled, val(merchant, 'address'), val(price, 'i128')],
          (result) => requireRejection(sdk, result, 26, cancelledSpend)],
        ['get_agent_signer', [], (result) => {
          const value = simulationValue(sdk, result);
          const bytes = xdrType(value) === 'scvBytes' ? xdrBytes(value) : null;
          if (bytes?.length !== signer.length || !signer.every((byte, index) => byte === bytes[index])) {
            throw new Error('Expected the recorded 32-byte Ed25519 public key');
          }
        }],
      ];
      const responses = await Promise.allSettled(checks.map(async ([method, args, verify]) => {
        const tx = buildUnsignedTransaction(sdk, merchant, account.sequenceNumber(), contract.call(method, ...args));
        const result = checkedSimulation(await simulateWithOverloadRetry(sdk, server, tx, () => state.expired));
        verify(result);
        return result.latestLedger;
      }));
      const details = responses.flatMap((response, index) => response.status === 'rejected'
        ? [`${checks[index][0]}: ${errorMessage(response.reason)}`] : []);
      const [refund, duplicate, cancel, spend, agent] = responses.map(({ status }) => status === 'fulfilled');
      return {
        ok: details.length === 0,
        ledger: Math.max(...responses.map((response) => response.value ?? 0)) || null,
        refundVerified: refund,
        duplicateRefundVerdict: duplicate ? duplicateRefund : inconclusive,
        cancelVerified: cancel,
        spendCancelledVerdict: spend ? cancelledSpend : inconclusive,
        x402SignerVerified: agent,
        ...(details.length > 0 && { detail: details.join(' | ') }),
      };
    });
  } catch (error) {
    return { ...unverified, detail: errorMessage(error) };
  }
}

function proofScVal(sdk, invoice, signature) {
  const { ScVal, ScMapEntry } = sdk.xdr;
  return ScVal.scvMap([
    new ScMapEntry({ key: ScVal.scvSymbol('invoice_id'), val: ScVal.scvBytes(invoice) }),
    new ScMapEntry({ key: ScVal.scvSymbol('signature'), val: ScVal.scvBytes(signature) }),
  ]);
}

function vaultCredentials(sdk, entry, vaultContractId) {
  const credentials = xdrField(entry, 'credentials');
  const type = xdrType(credentials);
  const addrCreds = type === 'sorobanCredentialsAddressV2'
    ? xdrField(credentials, 'addressV2')
    : type === 'sorobanCredentialsAddress'
      ? xdrField(credentials, 'address')
      : null;
  const scAddr = xdrField(addrCreds, 'address');
  if (!addrCreds || !scAddr || sdk.Address.fromScAddress(scAddr).toString() !== vaultContractId) {
    throw new TypeError('Expected authorization credentials for the requested vault');
  }
  return addrCreds;
}

/** Sign the Soroban authorization entry while leaving the input entry intact. */
export async function signBrowserVaultX402Entry(sdk, {
  vaultContractId, agentKeypair, invoiceIdHex, entry, validUntilLedgerSeq,
  networkPassphrase = sdk.Networks.TESTNET,
}) {
  if (typeof invoiceIdHex !== 'string' || !/^[0-9a-f]{64}$/i.test(invoiceIdHex)) {
    throw new TypeError('Invoice ID must be 32 bytes in hex');
  }
  if (!isLedger(validUntilLedgerSeq)) throw new RangeError('Authorization expiry must be a positive u32 ledger');
  if (!sdk.StrKey.isValidContract(vaultContractId)) throw new TypeError('Expected a vault contract ID');
  if (typeof networkPassphrase !== 'string' || !networkPassphrase) throw new TypeError('Expected a network passphrase');

  const encoder = new TextEncoder();
  const sha256 = async (bytes) => new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
  const domain = encoder.encode('agentpay-x402-v1');
  const invoice = hexBytes(invoiceIdHex);
  async function signPayload(payload) {
    const preimage = new Uint8Array(domain.length + 64);
    preimage.set(domain);
    preimage.set(payload, domain.length);
    preimage.set(invoice, domain.length + 32);
    return proofScVal(sdk, invoice, agentKeypair.sign(await sha256(preimage)));
  }

  // Newer SDKs expose address-bound CAP-71 credentials (`sorobanCredentialsAddressV2`).
  const rawCreds = xdrField(entry, 'credentials');
  if (xdrType(rawCreds) === 'sorobanCredentialsAddressV2') {
    return sdk.authorizeEntry(entry, async (_preimage, payload) => ({
      address: vaultContractId, signatureScVal: await signPayload(payload),
    }), validUntilLedgerSeq, networkPassphrase, vaultContractId);
  }

  const { xdr } = sdk;
  const clone = xdr.SorobanAuthorizationEntry.fromXDR(entry.toXDR());
  const credentials = vaultCredentials(sdk, clone, vaultContractId);
  setXdrField(credentials, 'signatureExpirationLedger', validUntilLedgerSeq);
  const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(new xdr.HashIdPreimageSorobanAuthorization({
    networkId: await sha256(encoder.encode(networkPassphrase)),
    nonce: xdrField(credentials, 'nonce'),
    signatureExpirationLedger: validUntilLedgerSeq,
    invocation: xdrField(clone, 'rootInvocation'),
  }));
  setXdrField(credentials, 'signature', await signPayload(await sha256(preimage.toXDR())));
  return clone;
}

/** Run defensive checks against the deployed flagship using unsigned, unsubmitted simulations. */
export async function runSecurityDrills(sdk) {
  const proofs = flagshipProofs;
  const val = (value, type) => sdk.nativeToScVal(value, { type });
  const address = (value) => val(value, 'address');
  const bytes = (value) => val(hexBytes(value), 'bytes');
  const spendArgs = (id) => [bytes(id), address(merchant), val(price, 'i128')];
  const server = new sdk.rpc.Server(rpcUrl, { timeout: timeoutMs });
  const vault = new sdk.Contract(contractId);
  // RPC simulation ignores the envelope sequence. Each source identifies its role in the call.
  const simulate = (source, operation) => withTimeout('simulateTransaction', async (state) => {
    const tx = buildUnsignedTransaction(sdk, source, '0', operation);
    return checkedSimulation(await simulateWithOverloadRetry(sdk, server, tx, () => state.expired));
  });
  const call = (source, method, ...args) => simulate(source, vault.call(method, ...args));
  const latestLedger = withTimeout('getLatestLedger', async () => {
    const { sequence } = await server.getLatestLedger();
    if (!isLedger(sequence)) throw new Error('RPC did not return a valid latest ledger');
    return sequence;
  });
  const register = async (source, amount, hash) => {
    const ledger = await latestLedger;
    if (ledger >= mandateExpiry) throw new Error('The reference mandate has expired.');
    return call(source, 'register_invoice',
      ...invoiceArgs(sdk, source, amount, hash, Math.min(ledger + 200, mandateExpiry), mandateId));
  };

  const forgedTransfer = async () => {
    const token = new sdk.Contract(nativeSac);
    const operation = token.call('transfer', address(contractId), address(merchant), val(price, 'i128'));
    const recording = await simulate(proofs.facilitator, operation);
    simulationValue(sdk, recording);
    const entry = recording.result?.auth?.[0];
    if (recording.result?.auth?.length !== 1) throw new Error('Expected one vault authorization entry');
    const credentials = vaultCredentials(sdk, entry, contractId);
    setXdrField(credentials, 'signatureExpirationLedger', recording.latestLedger + 200);
    setXdrField(credentials, 'signature', proofScVal(sdk, hexBytes(proofs.x402InvoiceId), new Uint8Array(64)));
    const hostFn = xdrField(xdrField(xdrField(operation, 'body'), 'invokeHostFunctionOp'), 'hostFunction');
    return simulate(proofs.facilitator, sdk.Operation.invokeHostFunction({ func: hostFn, auth: [entry] }));
  };

  const scenarios = [
    ['direct-spend', 'InvoiceOnlyMode (#21)', 21, () => call(proofs.agent, 'spend', address(merchant), val(price, 'i128'))],
    ['query-tamper', mismatch, 16, () => register(merchant, price, cases[1].hash)],
    ['sku-tamper', mismatch, 16, () => register(merchant, price, cases[2].hash)],
    ['stranger-merchant', 'MerchantNotAllowed (#5)', 5, () => register(proofs.facilitator, price, cases[0].hash)],
    ['mandate-exceeded', 'MandateExceeded (#18)', 18, () => register(merchant, 250_000_000n, cases[0].hash)],
    ['invoice-replay', 'InvoiceAlreadyUsed (#10)', 10, () => call(proofs.agent, 'spend_invoice', ...spendArgs(proofs.keptInvoiceId))],
    ['duplicate-refund', duplicateRefund, 23, () => call(merchant, 'refund_invoice', bytes(proofs.refundedInvoiceId))],
    ['cancelled-spend', cancelledSpend, 26, () => call(proofs.agent, 'spend_invoice', ...spendArgs(proofs.cancelledInvoiceId))],
    ['stranger-cancel', 'UnauthorizedCancel (#27)', 27, () => call(proofs.merchant2, 'cancel_invoice', address(proofs.merchant2), bytes(proofs.cancelledInvoiceId))],
    ['forged-x402-auth', 'Error(Auth, InvalidAction)', null, forgedTransfer],
  ];
  const drills = await Promise.all(scenarios.map(async ([id, expected, code, run]) => {
    try {
      const result = await run();
      const detail = primarySimulationError(result);
      const blocked = code === null
        ? sdk.rpc.Api.isSimulationError(result) && /^(?:HostError: )?Error\(Auth, InvalidAction\)$/.test(detail)
        : contractRejection(sdk, result, code);
      const verdict = blocked ? expected : inconclusive;
      return { id, expected, blocked, ledger: result.latestLedger, verdict,
        ...(!blocked && { detail: detail || 'Simulation did not return the expected rejection' }) };
    } catch (error) {
      return { id, expected, blocked: false, ledger: null, verdict: inconclusive, detail: errorMessage(error) };
    }
  }));
  const blockedCount = drills.filter(({ blocked }) => blocked).length;
  return {
    ok: blockedCount === drills.length, blockedCount, totalCount: drills.length,
    ledger: Math.max(...drills.map((drill) => drill.ledger ?? 0)) || null, drills,
  };
}

const orderPicks = Object.freeze({
  tier: Object.freeze({ amount: price, hash: cases[1].hash, code: 16, verdict: mismatch }),
  product: Object.freeze({ amount: price, hash: cases[2].hash, code: 16, verdict: mismatch }),
  price: Object.freeze({ amount: 250_000_000n, hash: cases[0].hash, code: 18, verdict: 'MandateExceeded (#18)' }),
});

/**
 * Preview how the deployed vault answers an order problem. Every step is an
 * independent unsigned simulation of current ledger state, so a later step
 * does not see the effect of an earlier one.
 */
export async function previewOrderFix(sdk, situation, { pick = 'tier', server } = {}) {
  if (!Object.hasOwn(orderPicks, pick)) throw new TypeError('Unknown order pick');
  const picked = orderPicks[pick];
  const proofs = flagshipProofs;
  const val = (value, type) => sdk.nativeToScVal(value, { type });
  const address = (value) => val(value, 'address');
  const bytes = (value) => val(hexBytes(value), 'bytes');
  const register = (hash, amount) => [merchant, 'register_invoice',
    (expiry) => invoiceArgs(sdk, merchant, amount, hash, expiry, mandateId)];
  const spend = (id) => [proofs.agent, 'spend_invoice', () => [bytes(id), address(merchant), val(price, 'i128')]];
  const cancel = (caller, id) => [caller, 'cancel_invoice', () => [address(caller), bytes(id)]];
  const approved = ['approved-order', accept, null, register(cases[0].hash, price)];
  const cancelled = ['cancelled-order', cancelledSpend, 26, spend(proofs.cancelledInvoiceId)];
  const situations = {
    'wrong-item': () => [approved, ['picked-order', picked.verdict, picked.code, register(picked.hash, picked.amount)]],
    'switch-item': () => {
      if (pick === 'price') throw new TypeError('Switching needs a different item');
      return [
        cancelled,
        ['withdraw-approval', accept, null, [proofs.owner, 'revoke_mandate', () => [bytes(mandateId)]]],
        ['new-item-unapproved', mismatch, 16, register(picked.hash, price)],
        ['approve-new-item', accept, null, [proofs.owner, 'register_mandate', (expiry) => [
          address(merchant), bytes(picked.hash), val(30_000_000n, 'i128'), val(expiry, 'u32'), val(18122026n, 'u64'),
        ]]],
      ];
    },
    'cancel-unpaid': () => [
      cancelled,
      ['cancel-twice', cancelledSpend, 26, cancel(proofs.owner, proofs.cancelledInvoiceId)],
      ['stranger-cancel', 'UnauthorizedCancel (#27)', 27, cancel(proofs.merchant2, proofs.cancelledInvoiceId)],
    ],
    'cancel-paid': () => [
      ['cancel-paid-order', 'InvoiceAlreadyUsed (#10)', 10, cancel(proofs.owner, proofs.keptInvoiceId)],
      ['merchant-refund', accept, null, [merchant, 'refund_invoice', () => [bytes(proofs.keptInvoiceId)]]],
    ],
    'cancel-mistake': () => [cancelled, approved],
  };
  if (!Object.hasOwn(situations, situation)) throw new TypeError('Unknown order situation');
  const plan = situations[situation]();

  server ??= new sdk.rpc.Server(rpcUrl, { timeout: timeoutMs });
  const vault = new sdk.Contract(contractId);
  const latestLedger = withTimeout('getLatestLedger', async () => {
    const { sequence } = await server.getLatestLedger();
    if (!isLedger(sequence)) throw new Error('RPC did not return a valid latest ledger');
    return sequence;
  });
  const steps = await Promise.all(plan.map(async ([id, expected, code, [source, method, args]]) => {
    try {
      const head = await latestLedger;
      const registration = method === 'register_invoice' || method === 'register_mandate';
      const expiry = registration ? Math.min(head + 200, mandateExpiry) : undefined;
      if (registration && head >= expiry) throw new Error('The reference mandate has expired.');
      const operation = vault.call(method, ...args(expiry));
      const result = await withTimeout('simulateTransaction', async (state) => {
        // RPC simulation ignores the envelope sequence.
        const tx = buildUnsignedTransaction(sdk, source, '0', operation);
        return checkedSimulation(await simulateWithOverloadRetry(sdk, server, tx, () => state.expired), head, expiry);
      });
      if (code !== null) requireRejection(sdk, result, code, expected);
      else if (registration) requireRegistration(sdk, result, method === 'register_invoice' ? 'invoice' : 'mandate');
      else if (method === 'refund_invoice') {
        const value = simulationValue(sdk, result);
        if (xdrType(value) !== 'scvI128' || sdk.scValToNative(value) !== price) {
          throw new Error(`Expected a refund of ${price} stroops`);
        }
      } else if (xdrType(simulationValue(sdk, result)) !== 'scvVoid') {
        throw new Error(`Unexpected return type for ${method}`);
      }
      return { id, expected, ok: true, verdict: expected, ledger: result.latestLedger };
    } catch (error) {
      return { id, expected, ok: false, verdict: inconclusive, ledger: null, detail: errorMessage(error) };
    }
  }));
  return {
    situation, ok: steps.every(({ ok }) => ok), steps,
    ledger: Math.max(...steps.map((step) => step.ledger ?? 0)) || null,
  };
}
