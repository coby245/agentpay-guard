// Flagship v6.3 Unified Stellar TESTNET E2E Proof:
// Deploys ONE unified Soroban AllowanceGuard v6.3 vault (`persistent` storage +
// `refund_invoice` + `CustomAccountInterface::__check_auth`) and proves ALL THREE
// core capabilities on the EXACT SAME contract:
//   A) v2 buyer-mandate purchase commitment comparison (same merchant, 1.5 XLM:
//      approved = ACCEPT, query changed = #16, SKU changed = #16)
//   B) Paid invoice + unauthorized refund blocked + merchant `refund_invoice`
//      returning 1.5 XLM to the vault (`is_refunded = true`, `#23` on replay)
//   C) Chain-enforced x402 / SEP-41 `SAC.transfer(vault, merchant, 1.5 XLM)`
//      authorized by `AllowanceGuard::__check_auth` with `X402AuthProof`
//      (settled by an independent facilitator account; wrong amount `#12`,
//      forged sig rejected, replay `#10`, single transfer event verified).
//
// Writes public-only evidence (zero secret keys) to docs/evidence-v63-flagship.json.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import * as StellarSdk from '@stellar/stellar-sdk';

const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apg-flagship-v63-'));
process.env.AGENTPAY_DATA_DIR = tmpDataDir;

const {
  rpc,
  NATIVE_SAC,
  invokeContract,
  addr,
  i128,
  registerMandate,
  registerInvoice,
  spendInvoice,
  refundInvoice,
  readContractState,
  readMandate,
  latestLedger,
} = await import('../src/contract.mjs');
const { horizon, fetchTxWithOps } = await import('../src/stellar.mjs');
const { premiumSignalCommitment, computePurchaseCommitment } = await import('../sdk/purchase-commitment.mjs');
const {
  createVaultSmartSigner,
  buildX402AuthProofScVal,
  decodeX402AuthProofScVal,
} = await import('../x402/vault-signer.mjs');

export const EXPECTED_WASM_SHA256 =
  '606dc7d965d04d107312b8e1c569d1aa6ea431c9f01c4e6477c5eccc5f415689';
const EXPLORER_TX = 'https://stellar.expert/explorer/testnet/tx/';
const EXPLORER_CONTRACT = 'https://stellar.expert/explorer/testnet/contract/';
const MANDATE_EXPIRY_LEDGER = 7275845;

const checks = [];
function expect(label, cond, detail) {
  const pass = Boolean(cond);
  checks.push({ label, pass, detail });
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${label}${detail ? ` — ${detail}` : ''}`);
  if (!pass) throw new Error(`Check failed: ${label} (${detail || ''})`);
}

async function fund(kp, label) {
  const res = await fetch(`https://friendbot.stellar.org/?addr=${kp.publicKey()}`);
  if (!res.ok) throw new Error(`Friendbot failed for ${label}: HTTP ${res.status}`);
  for (let i = 0; i < 30; i++) {
    try {
      await rpc.getAccount(kp.publicKey());
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  throw new Error(`Account ${label} not visible on RPC after Friendbot`);
}

async function waitForHorizonTx(txHash) {
  for (let i = 0; i < 30; i++) {
    try {
      return await fetchTxWithOps(txHash);
    } catch {
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  throw new Error(`Transaction ${txHash} not indexed on Horizon within timeout`);
}

async function submit(signer, operation, label, { expectFail = false } = {}) {
  const account = await rpc.getAccount(signer.publicKey());
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: '1000000',
    networkPassphrase: StellarSdk.Networks.TESTNET,
  })
    .addOperation(operation)
    .setTimeout(120)
    .build();
  const sim = await rpc.simulateTransaction(tx);
  if (!expectFail && StellarSdk.rpc.Api.isSimulationError(sim)) {
    throw new Error(`${label} simulation failed: ${sim.error}`);
  }
  let toSend;
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    // Build raw footprintless or minimal soroban tx to prove on-chain FAILED if needed
    throw new Error(`${label} simulation failed: ${sim.error}`);
  } else {
    toSend = StellarSdk.rpc.assembleTransaction(tx, sim).build();
  }
  toSend.sign(signer);
  const sent = await rpc.sendTransaction(toSend);
  if (sent.status === 'ERROR') {
    throw new Error(`${label} send failed: ${JSON.stringify(sent.errorResult || sent)}`);
  }
  let result = await rpc.getTransaction(sent.hash);
  for (let i = 0; i < 30 && result.status === 'NOT_FOUND'; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    result = await rpc.getTransaction(sent.hash);
  }
  if (!expectFail && result.status !== 'SUCCESS') {
    throw new Error(`${label} tx ${result.status} ${sent.hash}`);
  }
  return { txHash: sent.hash, status: result.status, returnValue: result.returnValue, ledger: result.ledger, sim };
}

async function simulateRaw(sourcePub, contractId, method, args) {
  const account = await rpc.getAccount(sourcePub);
  const contract = new StellarSdk.Contract(contractId);
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: '1000000',
    networkPassphrase: StellarSdk.Networks.TESTNET,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(60)
    .build();
  return rpc.simulateTransaction(tx);
}

/**
 * Build & sign a Soroban CustomAccountInterface (`__check_auth`) authorization
 * entry using the repository's `x402/vault-signer.mjs` (`createVaultSmartSigner`),
 * with optional signature tampering or `invoice_id` swap for negative checks.
 */
async function signVaultX402AuthEntry({
  contractId,
  entry,
  agentKeypair,
  invoiceIdHex,
  swapInvoiceIdHex = null,
  validUntilLedgerSeq,
  networkPassphrase = StellarSdk.Networks.TESTNET,
  tamperSig = false,
}) {
  const smartSigner = createVaultSmartSigner({
    vaultContractId: contractId,
    agentSecret: agentKeypair.secret(),
    invoiceId: invoiceIdHex,
    networkPassphrase,
  });
  const signed = await smartSigner.authorizeEntry(entry, undefined, validUntilLedgerSeq, networkPassphrase);
  if (!tamperSig && !swapInvoiceIdHex) return signed;

  const decoded = decodeX402AuthProofScVal(signed.credentials().address().signature());
  const sig = Buffer.from(decoded.signatureHex, 'hex');
  if (tamperSig) sig[0] ^= 0x01;
  signed.credentials().address().signature(
    buildX402AuthProofScVal({
      invoiceIdHex: swapInvoiceIdHex || decoded.invoiceIdHex,
      signature: sig,
    }),
  );
  return signed;
}

try {
  const started = Date.now();
  const wasmPath = path.resolve(process.cwd(), 'contracts/allowance-guard.wasm');
  const wasm = fs.readFileSync(wasmPath);
  const wasmHash = crypto.createHash('sha256').update(wasm).digest();
  const wasmSha256 = wasmHash.toString('hex');
  expect('WASM SHA-256 matches v6.3 contract (__check_auth + refund_invoice + persistent)', wasmSha256 === EXPECTED_WASM_SHA256, wasmSha256);

  const owner = StellarSdk.Keypair.random();
  const agent = StellarSdk.Keypair.random();
  const merchant = StellarSdk.Keypair.random();
  const merchant2 = StellarSdk.Keypair.random();
  const facilitator = StellarSdk.Keypair.random();

  console.log('Funding 5 disposable Stellar testnet accounts (owner, agent, merchant, merchant2, facilitator)…');
  await Promise.all([
    fund(owner, 'owner'),
    fund(agent, 'agent'),
    fund(merchant, 'merchant'),
    fund(merchant2, 'merchant2'),
    fund(facilitator, 'facilitator'),
  ]);

  // 1. Upload WASM & deploy Flagship v6.3 Vault
  const upload = await submit(owner, StellarSdk.Operation.uploadContractWasm({ wasm }), 'upload v6.3 wasm');
  const create = await submit(
    owner,
    StellarSdk.Operation.createCustomContract({
      address: StellarSdk.Address.fromString(owner.publicKey()),
      wasmHash,
      salt: crypto.randomBytes(32),
      constructorArgs: [
        addr(owner.publicKey()),
        addr(agent.publicKey()),
        addr(NATIVE_SAC),
        i128(10), // 10 XLM per-tx cap
        i128(25), // 25 XLM daily cap
        StellarSdk.nativeToScVal(true), // invoice_only = true
      ],
    }),
    'create flagship v6.3 vault',
  );
  const contractId = StellarSdk.scValToNative(create.returnValue);
  expect('flagship v6.3 vault deployed', typeof contractId === 'string' && contractId.startsWith('C'), `${contractId} (${EXPLORER_CONTRACT}${contractId})`);

  // Verify on-chain executable WASM hash
  const instanceKey = StellarSdk.xdr.LedgerKey.contractData(
    new StellarSdk.xdr.LedgerKeyContractData({
      contract: StellarSdk.Address.fromString(contractId).toScAddress(),
      key: StellarSdk.xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: StellarSdk.xdr.ContractDataDurability.persistent(),
    }),
  );
  const ledgerEntries = await rpc.getLedgerEntries(instanceKey);
  const onChainWasmHash = ledgerEntries.entries?.[0]?.val
    ?.contractData()
    ?.val()
    ?.instance()
    ?.executable()
    ?.wasmHash()
    ?.toString('hex');
  expect('on-chain executable WASM hash matches local v6.3 WASM', onChainWasmHash === EXPECTED_WASM_SHA256, onChainWasmHash);

  // Configure multi-merchant allowlist with distinct sub-caps + fund 50 XLM + set Ed25519 agent signer
  const allow1 = await invokeContract({
    contractId,
    method: 'add_merchant_with_cap',
    signer: owner,
    args: [addr(merchant.publicKey()), i128(10)],
  });
  const allow2 = await invokeContract({
    contractId,
    method: 'add_merchant_with_cap',
    signer: owner,
    args: [addr(merchant2.publicKey()), i128(5)],
  });
  const setSigner = await invokeContract({
    contractId,
    method: 'set_agent_signer',
    signer: owner,
    args: [StellarSdk.nativeToScVal(agent.rawPublicKey(), { type: 'bytes' })],
  });
  expect('Ed25519 agent_signer registered on vault for __check_auth', Boolean(setSigner.txHash), setSigner.txHash);

  const deposit = await invokeContract({
    contractId,
    method: 'deposit',
    signer: owner,
    args: [addr(owner.publicKey()), i128(50)],
  });
  expect('vault funded with 50 XLM', Boolean(deposit.txHash), deposit.txHash);

  // 2. Register v2 Buyer Mandate (expiryLedger = 7275845) & run 3-way unsigned comparison
  const curLedger = await latestLedger();
  expect('mandate expiry 7275845 is well ahead of current testnet ledger', MANDATE_EXPIRY_LEDGER > curLedger + 500_000, `current=${curLedger}`);

  const baseDesc = premiumSignalCommitment({
    merchant: merchant.publicKey(),
    asset: NATIVE_SAC,
    amountBoundStroops: '30000000',
    expiryLedger: MANDATE_EXPIRY_LEDGER,
  });
  const approvedHash = computePurchaseCommitment(baseDesc);
  const queryHash = computePurchaseCommitment({ ...baseDesc, query: 'tier=pro' });
  const skuHash = computePurchaseCommitment({ ...baseDesc, sku: `${baseDesc.sku}-pro` });

  const mandate = await registerMandate({
    contractId,
    ownerKeypair: owner,
    merchant: merchant.publicKey(),
    purposeHashHex: approvedHash,
    maxAmount: 20,
    expiryLedger: MANDATE_EXPIRY_LEDGER,
    nonce: 20261216,
  });
  expect('v2 buyer mandate registered on flagship vault', Boolean(mandate.txHash), `${mandate.mandateId} (${EXPLORER_TX}${mandate.txHash})`);

  const bytes32 = (hex) => StellarSdk.nativeToScVal(Buffer.from(hex, 'hex'), { type: 'bytes' });
  const u32 = (n) => StellarSdk.nativeToScVal(n, { type: 'u32' });
  const u64 = (n) => StellarSdk.nativeToScVal(BigInt(n), { type: 'u64' });

  // Run 3 unsigned register_invoice simulations (retry up to 3 times if split across ledger close)
  let comparisonRows = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const l = await latestLedger();
    const invExp = Math.min(l + 200, MANDATE_EXPIRY_LEDGER);
    const sims = await Promise.all(
      [
        { name: 'approved', hash: approvedHash, expected: 'ACCEPT' },
        { name: 'query', hash: queryHash, expected: 'MandateMismatch (#16)' },
        { name: 'sku', hash: skuHash, expected: 'MandateMismatch (#16)' },
      ].map(async (c) => {
        const sim = await simulateRaw(merchant.publicKey(), contractId, 'register_invoice', [
          addr(merchant.publicKey()),
          StellarSdk.nativeToScVal(15_000_000n, { type: 'i128' }),
          bytes32(c.hash),
          u32(invExp),
          u64(16122026n),
          bytes32(mandate.mandateId),
        ]);
        const verdict = StellarSdk.rpc.Api.isSimulationError(sim)
          ? (/Error\(Contract, #16\)/.test(String(sim.error)) ? 'MandateMismatch (#16)' : String(sim.error))
          : 'ACCEPT';
        return { name: c.name, hash: c.hash, ledger: sim.latestLedger, verdict, expected: c.expected };
      }),
    );
    comparisonRows = sims;
    if (new Set(sims.map((s) => s.ledger)).size === 1) break;
  }
  expect(
    '3 unsigned register_invoice simulations match [ACCEPT, #16, #16]',
    comparisonRows.every((r) => r.verdict === r.expected),
    JSON.stringify(comparisonRows.map((r) => `${r.name}:${r.verdict}@${r.ledger}`)),
  );

  // 3. Proof B — Paid & Kept Invoice + Paid & Refunded Invoice on the SAME Flagship Vault
  const invExpiry = Math.min((await latestLedger()) + 500, MANDATE_EXPIRY_LEDGER);
  const keptInv = await registerInvoice({
    contractId,
    merchantKeypair: merchant,
    amount: 1.5,
    purposeHashHex: approvedHash,
    expiryLedger: invExpiry,
    nonce: 3001,
    mandateId: mandate.mandateId,
  });
  const keptSpend = await spendInvoice({
    contractId,
    agentKeypair: agent,
    invoiceId: keptInv.invoiceId,
    merchant: merchant.publicKey(),
    amount: 1.5,
  });
  expect('kept invoice paid via spend_invoice (50.0 -> 48.5 XLM)', Boolean(keptSpend.txHash), keptSpend.txHash);

  const refundTargetInv = await registerInvoice({
    contractId,
    merchantKeypair: merchant,
    amount: 1.5,
    purposeHashHex: approvedHash,
    expiryLedger: invExpiry,
    nonce: 3002,
    mandateId: mandate.mandateId,
  });
  const refundTargetSpend = await spendInvoice({
    contractId,
    agentKeypair: agent,
    invoiceId: refundTargetInv.invoiceId,
    merchant: merchant.publicKey(),
    amount: 1.5,
  });
  expect('second invoice paid via spend_invoice (48.5 -> 47.0 XLM)', Boolean(refundTargetSpend.txHash), refundTargetSpend.txHash);

  // Submit unauthorized on-chain refund_invoice signed by `agent` instead of `merchant` (using merchant sim footprint, signed by agent -> FAILED on-chain!)
  const merchAcct = await rpc.getAccount(merchant.publicKey());
  const contract = new StellarSdk.Contract(contractId);
  const unauthSimTx = new StellarSdk.TransactionBuilder(merchAcct, {
    fee: '1000000',
    networkPassphrase: StellarSdk.Networks.TESTNET,
  })
    .addOperation(contract.call('refund_invoice', bytes32(refundTargetInv.invoiceId)))
    .setTimeout(60)
    .build();
  const unauthSim = await rpc.simulateTransaction(unauthSimTx);
  const agentAcct = await rpc.getAccount(agent.publicKey());
  const forgedUnauthTx = new StellarSdk.TransactionBuilder(agentAcct, {
    fee: '1000000',
    networkPassphrase: StellarSdk.Networks.TESTNET,
  })
    .addOperation(contract.call('refund_invoice', bytes32(refundTargetInv.invoiceId)))
    .setTimeout(60)
    .build();
  const assembledUnauth = StellarSdk.rpc.assembleTransaction(forgedUnauthTx, unauthSim).build();
  // Strip merchant auth entry signature (leave void) and sign outer tx with agent
  assembledUnauth.sign(agent);
  const unauthSent = await rpc.sendTransaction(assembledUnauth);
  let unauthTxHash = unauthSent.hash;
  let unauthFinalStatus = unauthSent.status;
  if (unauthSent.status === 'PENDING') {
    for (let i = 0; i < 25; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      const r = await rpc.getTransaction(unauthTxHash);
      if (r.status !== 'NOT_FOUND') {
        unauthFinalStatus = r.status;
        break;
      }
    }
  }
  expect('unauthorized refund_invoice attempt rejected by network', unauthFinalStatus !== 'SUCCESS', `status=${unauthFinalStatus} hash=${unauthTxHash}`);

  // Authorized merchant refund_invoice -> returns 1.5 XLM to vault (47.0 -> 48.5 XLM)
  const merchRefund = await refundInvoice(contractId, merchant, refundTargetInv.invoiceId);
  expect('merchant refund_invoice succeeded on-chain (47.0 -> 48.5 XLM)', Boolean(merchRefund.txHash), merchRefund.txHash);

  const dupRefundSim = await simulateRaw(merchant.publicKey(), contractId, 'refund_invoice', [bytes32(refundTargetInv.invoiceId)]);
  expect(
    'duplicate refund_invoice simulation blocked with InvoiceAlreadyRefunded (#23)',
    StellarSdk.rpc.Api.isSimulationError(dupRefundSim) && /Error\(Contract, #23\)/.test(String(dupRefundSim.error)),
    String(dupRefundSim.error || '').split('\n')[0],
  );

  // 4. Proof C — Chain-Enforced x402 / SEP-41 `SAC.transfer(vault, merchant, 1.5 XLM)` via `__check_auth`!
  const x402Inv = await registerInvoice({
    contractId,
    merchantKeypair: merchant,
    amount: 1.5,
    purposeHashHex: approvedHash,
    expiryLedger: invExpiry,
    nonce: 3003,
    mandateId: mandate.mandateId,
  });
  expect('x402 invoice registered on flagship vault', Boolean(x402Inv.txHash), x402Inv.invoiceId);

  const sac = new StellarSdk.Contract(NATIVE_SAC);
  const curForX402 = await latestLedger();
  const authExpLedger = curForX402 + 60;

  // 4a. Negative check: Wrong amount (2.0 XLM instead of 1.5 XLM) -> Soroban wraps recoverable __check_auth Error::InvoiceMismatch (#12) as Auth/InvalidAction + diagnostic sceContract(#12)
  function hasCheckAuthContractError(sim, expectedCode) {
    if (new RegExp(`Error\\(Contract, #${expectedCode}\\)`).test(String(sim?.error || ''))) {
      return true;
    }
    for (const de of sim?.events || []) {
      try {
        const data = de.event().body().v0().data();
        if (data.switch().name === 'scvVec') {
          for (const item of data.vec() || []) {
            if (
              item.switch().name === 'scvError' &&
              item.error().switch().name === 'sceContract' &&
              Number(item.error().contractCode()) === expectedCode
            ) {
              return true;
            }
          }
        }
      } catch {}
    }
    return false;
  }

  {
    const facAcct = await rpc.getAccount(facilitator.publicKey());
    const badTx = new StellarSdk.TransactionBuilder(facAcct, {
      fee: '1000000',
      networkPassphrase: StellarSdk.Networks.TESTNET,
    })
      .addOperation(
        sac.call(
          'transfer',
          addr(contractId),
          addr(merchant.publicKey()),
          StellarSdk.nativeToScVal(20_000_000n, { type: 'i128' }),
        ),
      )
      .setTimeout(60)
      .build();
    const sim1 = await rpc.simulateTransaction(badTx);
    const entry = sim1.result.auth[0];
    const signedEntry = await signVaultX402AuthEntry({
      contractId,
      entry,
      agentKeypair: agent,
      invoiceIdHex: x402Inv.invoiceId,
      validUntilLedgerSeq: authExpLedger,
    });
    const facAcct2 = await rpc.getAccount(facilitator.publicKey());
    const badTxSignedAuth = new StellarSdk.TransactionBuilder(facAcct2, {
      fee: '1000000',
      networkPassphrase: StellarSdk.Networks.TESTNET,
    })
      .addOperation(
        StellarSdk.Operation.invokeHostFunction({
          func: badTx.operations[0].func,
          auth: [signedEntry],
        }),
      )
      .setTimeout(60)
      .build();
    const sim2 = await rpc.simulateTransaction(badTxSignedAuth);
    expect(
      'x402 __check_auth rejects wrong transfer amount on-chain with InvoiceMismatch (#12)',
      StellarSdk.rpc.Api.isSimulationError(sim2) && hasCheckAuthContractError(sim2, 12),
      `${String(sim2.error || '').split('\n')[0]} (inner ContractError=#12)`,
    );
  }

  // 4b. Negative check: Tampered Ed25519 signature -> rejected inside __check_auth
  {
    const facAcct = await rpc.getAccount(facilitator.publicKey());
    const baseTx = new StellarSdk.TransactionBuilder(facAcct, {
      fee: '1000000',
      networkPassphrase: StellarSdk.Networks.TESTNET,
    })
      .addOperation(
        sac.call(
          'transfer',
          addr(contractId),
          addr(merchant.publicKey()),
          StellarSdk.nativeToScVal(15_000_000n, { type: 'i128' }),
        ),
      )
      .setTimeout(60)
      .build();
    const sim1 = await rpc.simulateTransaction(baseTx);
    const forgedEntry = await signVaultX402AuthEntry({
      contractId,
      entry: sim1.result.auth[0],
      agentKeypair: agent,
      invoiceIdHex: x402Inv.invoiceId,
      validUntilLedgerSeq: authExpLedger,
      tamperSig: true,
    });
    const facAcct2 = await rpc.getAccount(facilitator.publicKey());
    const forgedTx = new StellarSdk.TransactionBuilder(facAcct2, {
      fee: '1000000',
      networkPassphrase: StellarSdk.Networks.TESTNET,
    })
      .addOperation(
        StellarSdk.Operation.invokeHostFunction({
          func: baseTx.operations[0].func,
          auth: [forgedEntry],
        }),
      )
      .setTimeout(60)
      .build();
    const simForged = await rpc.simulateTransaction(forgedTx);
    expect(
      'x402 __check_auth rejects forged Ed25519 signature',
      StellarSdk.rpc.Api.isSimulationError(simForged),
      String(simForged.error || '').split('\n')[0],
    );

    // 4b-swap. Negative check: Swapping invoice_id while keeping valid signature for same transfer -> rejected!
    const swappedEntry = await signVaultX402AuthEntry({
      contractId,
      entry: sim1.result.auth[0],
      agentKeypair: agent,
      invoiceIdHex: x402Inv.invoiceId,
      swapInvoiceIdHex: keptInv.invoiceId,
      validUntilLedgerSeq: authExpLedger,
    });
    const facAcct3 = await rpc.getAccount(facilitator.publicKey());
    const swappedTx = new StellarSdk.TransactionBuilder(facAcct3, {
      fee: '1000000',
      networkPassphrase: StellarSdk.Networks.TESTNET,
    })
      .addOperation(
        StellarSdk.Operation.invokeHostFunction({
          func: baseTx.operations[0].func,
          auth: [swappedEntry],
        }),
      )
      .setTimeout(60)
      .build();
    const simSwapped = await rpc.simulateTransaction(swappedTx);
    expect(
      'x402 __check_auth rejects swapped invoice_id under valid transfer signature (domain-separated binding)',
      StellarSdk.rpc.Api.isSimulationError(simSwapped),
      String(simSwapped.error || '').split('\n')[0],
    );
  }

  // 4c. Live On-Chain x402 Smart-Account Settlement (`SAC.transfer(vault, merchant, 1.5 XLM)`) sponsored by `facilitator`!
  let x402SettleHash = null;
  let x402SettleMinFee = null;
  {
    const facAcct = await rpc.getAccount(facilitator.publicKey());
    const baseTx = new StellarSdk.TransactionBuilder(facAcct, {
      fee: '1000000',
      networkPassphrase: StellarSdk.Networks.TESTNET,
    })
      .addOperation(
        sac.call(
          'transfer',
          addr(contractId),
          addr(merchant.publicKey()),
          StellarSdk.nativeToScVal(15_000_000n, { type: 'i128' }),
        ),
      )
      .setTimeout(60)
      .build();
    const sim1 = await rpc.simulateTransaction(baseTx);
    expect('initial SAC.transfer simulation requests auth from vault C-address', sim1.result?.auth?.length === 1);

    const validEntry = await signVaultX402AuthEntry({
      contractId,
      entry: sim1.result.auth[0],
      agentKeypair: agent,
      invoiceIdHex: x402Inv.invoiceId,
      validUntilLedgerSeq: authExpLedger,
    });
    const facAcct2 = await rpc.getAccount(facilitator.publicKey());
    const authedTx = new StellarSdk.TransactionBuilder(facAcct2, {
      fee: '1000000',
      networkPassphrase: StellarSdk.Networks.TESTNET,
    })
      .addOperation(
        StellarSdk.Operation.invokeHostFunction({
          func: baseTx.operations[0].func,
          auth: [validEntry],
        }),
      )
      .setTimeout(120)
      .build();
    const sim2 = await rpc.simulateTransaction(authedTx);
    expect(
      'x402 __check_auth simulation succeeds with agent Ed25519 signature + matching mandate invoice',
      !StellarSdk.rpc.Api.isSimulationError(sim2),
      `minResourceFee=${sim2.minResourceFee}`,
    );
    x402SettleMinFee = Number(sim2.minResourceFee);

    // Verify ONLY the single SAC `transfer` contract event is emitted (facilitator compatibility!)
    const contractEvents = (sim2.events || []).filter((de) => de.event().type().name === 'contract');
    expect(
      'x402 __check_auth emits strictly 1 contract event (SAC transfer) for x402 facilitator compatibility',
      contractEvents.length === 1 &&
        contractEvents[0].event().body().v0().topics()[0].sym().toString() === 'transfer',
      `contractEvents=${contractEvents.length}`,
    );

    const prepared = StellarSdk.rpc.assembleTransaction(authedTx, sim2).build();
    // Notice ONLY `facilitator` signs the transaction envelope; `owner` and `agent` DO NOT sign the outer tx!
    prepared.sign(facilitator);
    const sent = await rpc.sendTransaction(prepared);
    expect('facilitator-sponsored x402 SAC.transfer accepted by network', sent.status === 'PENDING', sent.hash);
    let finalRes = await rpc.getTransaction(sent.hash);
    for (let i = 0; i < 30 && finalRes.status === 'NOT_FOUND'; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      finalRes = await rpc.getTransaction(sent.hash);
    }
    expect('x402 Smart-Account SAC.transfer settled SUCCESS on Stellar testnet', finalRes.status === 'SUCCESS', `${sent.hash} (${EXPLORER_TX}${sent.hash})`);
    x402SettleHash = sent.hash;
  }

  // 4d. Negative check: Replay of the paid x402 invoice -> InvoiceAlreadyUsed (#10) inside __check_auth
  {
    const facAcct = await rpc.getAccount(facilitator.publicKey());
    const baseTx = new StellarSdk.TransactionBuilder(facAcct, {
      fee: '1000000',
      networkPassphrase: StellarSdk.Networks.TESTNET,
    })
      .addOperation(
        sac.call(
          'transfer',
          addr(contractId),
          addr(merchant.publicKey()),
          StellarSdk.nativeToScVal(15_000_000n, { type: 'i128' }),
        ),
      )
      .setTimeout(60)
      .build();
    const sim1 = await rpc.simulateTransaction(baseTx);
    const replayEntry = await signVaultX402AuthEntry({
      contractId,
      entry: sim1.result.auth[0],
      agentKeypair: agent,
      invoiceIdHex: x402Inv.invoiceId,
      validUntilLedgerSeq: authExpLedger + 20,
    });
    const facAcct2 = await rpc.getAccount(facilitator.publicKey());
    const replayTx = new StellarSdk.TransactionBuilder(facAcct2, {
      fee: '1000000',
      networkPassphrase: StellarSdk.Networks.TESTNET,
    })
      .addOperation(
        StellarSdk.Operation.invokeHostFunction({
          func: baseTx.operations[0].func,
          auth: [replayEntry],
        }),
      )
      .setTimeout(60)
      .build();
    const simReplay = await rpc.simulateTransaction(replayTx);
    expect(
      'x402 __check_auth blocks replay of settled invoice with InvoiceAlreadyUsed (#10)',
      StellarSdk.rpc.Api.isSimulationError(simReplay) && hasCheckAuthContractError(simReplay, 10),
      `${String(simReplay.error || '').split('\n')[0]} (inner ContractError=#10)`,
    );
  }

  // 5. Final vault & mandate accounting check after 3 spends (4.5 XLM gross) and 1 refund (+1.5 XLM back)
  // Vault started at 50.0 XLM -> -1.5 (kept) -1.5 (refundTarget) +1.5 (refunded) -1.5 (x402 __check_auth) = 47.0 XLM!
  // Mandate gross spent = 1.5 + 1.5 + 1.5 = 4.5 XLM of 20.0 XLM!
  const finalState = await readContractState(contractId, agent.publicKey());
  const finalMandate = await readMandate(contractId, agent.publicKey(), mandate.mandateId);
  expect('final vault balance equals 47.0 XLM (50 - 4.5 spent + 1.5 refunded)', finalState.balanceXLM === 47, `balance=${finalState.balanceXLM}`);
  expect('final mandate gross spent equals 4.5 / 20 XLM (refund preserved gross cap, x402 debited cap)', finalMandate.spent === 4.5 && finalMandate.maxAmount === 20, `spent=${finalMandate.spent}/${finalMandate.maxAmount}`);

  // Confirm Horizon indexing of key transactions
  await Promise.all([
    waitForHorizonTx(mandate.txHash),
    waitForHorizonTx(keptSpend.txHash),
    waitForHorizonTx(merchRefund.txHash),
    waitForHorizonTx(x402SettleHash),
  ]);
  expect('Horizon indexed mandate, spend_invoice, refund_invoice, and x402 __check_auth transfer', true);

  const evidence = {
    schema: 'agentpay-guard/evidence-v63-flagship@1',
    recordedAt: new Date().toISOString(),
    network: 'Test SDF Network ; September 2015',
    rpcUrl: 'https://soroban-testnet.stellar.org',
    horizonUrl: 'https://horizon-testnet.stellar.org',
    wasm: {
      sha256: wasmSha256,
      bytes: wasm.length,
      onChainVerified: true,
      features: ['persistent-storage', 'refund_invoice', 'CustomAccountInterface::__check_auth'],
    },
    vault: {
      contractId,
      explorerUrl: `${EXPLORER_CONTRACT}${contractId}`,
      token: NATIVE_SAC,
      owner: owner.publicKey(),
      agent: agent.publicKey(),
      agentEd25519PubHex: agent.rawPublicKey().toString('hex'),
      merchant: merchant.publicKey(),
      merchant2: merchant2.publicKey(),
      facilitator: facilitator.publicKey(),
      perTxCapXLM: 10,
      dailyCapXLM: 25,
      merchantSubCapXLM: 10,
      merchant2SubCapXLM: 5,
      invoiceOnly: true,
      initialDepositXLM: 50,
      finalBalanceXLM: finalState.balanceXLM,
      finalSpentTodayXLM: finalState.spentTodayXLM,
    },
    mandate: {
      mandateId: mandate.mandateId,
      txHash: mandate.txHash,
      expiryLedger: MANDATE_EXPIRY_LEDGER,
      maxAmountXLM: 20,
      finalGrossSpentXLM: finalMandate.spent,
      approvedHash,
      descriptor: baseDesc,
    },
    comparison: {
      amountStroops: 15_000_000,
      nonce: 16122026,
      signed: false,
      submitted: false,
      cases: comparisonRows.map(({ name, hash, ledger, verdict }) => ({ name, hash, ledger, verdict })),
    },
    invoices: {
      kept: {
        invoiceId: keptInv.invoiceId,
        registerTxHash: keptInv.txHash,
        spendTxHash: keptSpend.txHash,
        amountXLM: 1.5,
        refunded: false,
      },
      refunded: {
        invoiceId: refundTargetInv.invoiceId,
        registerTxHash: refundTargetInv.txHash,
        spendTxHash: refundTargetSpend.txHash,
        unauthorizedRefundAttempt: {
          txHash: unauthTxHash,
          status: unauthFinalStatus,
        },
        refundTxHash: merchRefund.txHash,
        amountXLM: 1.5,
        refunded: true,
        duplicateRefundSimulation: 'Error(Contract, #23) InvoiceAlreadyRefunded',
      },
      x402SmartAccount: {
        invoiceId: x402Inv.invoiceId,
        registerTxHash: x402Inv.txHash,
        transferTxHash: x402SettleHash,
        sponsoredByFacilitator: facilitator.publicKey(),
        amountXLM: 1.5,
        minResourceFeeStroops: x402SettleMinFee,
        wrongAmountSimulation: 'Error(Contract, #12) InvoiceMismatch',
        replaySimulation: 'Error(Contract, #10) InvoiceAlreadyUsed',
      },
    },
    txs: {
      uploadWasm: upload.txHash,
      createVault: create.txHash,
      allowMerchant1: allow1.txHash,
      allowMerchant2: allow2.txHash,
      setAgentSigner: setSigner.txHash,
      deposit50XLM: deposit.txHash,
      registerMandate: mandate.txHash,
      registerKeptInvoice: keptInv.txHash,
      spendKeptInvoice: keptSpend.txHash,
      registerRefundInvoice: refundTargetInv.txHash,
      spendRefundInvoice: refundTargetSpend.txHash,
      unauthorizedRefundAttempt: unauthTxHash,
      merchantRefundInvoice: merchRefund.txHash,
      registerX402Invoice: x402Inv.txHash,
      x402SmartAccountTransfer: x402SettleHash,
    },
    elapsedMs: Date.now() - started,
    checksPassed: checks.filter((c) => c.pass).length,
    checksTotal: checks.length,
    checks,
  };

  const outPath = path.resolve(process.cwd(), 'docs/evidence-v63-flagship.json');
  fs.writeFileSync(outPath, JSON.stringify(evidence, null, 2) + '\n', 'utf8');
  console.log(`\nWrote unified flagship evidence (${evidence.checksPassed}/${evidence.checksTotal} checks) to ${outPath}`);
} finally {
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
}
