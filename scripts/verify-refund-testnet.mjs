// Isolated Stellar TESTNET end-to-end verification of `refund_invoice`,
// `is_refunded`, Horizon balance/fee accounting, and automatic checkout refund.
//
// Uses disposable testnet wallets and a temporary AGENTPAY_DATA_DIR so neither
// `.env` nor `deployment.json` nor existing public reference vaults are modified.
// Writes public-only proof (no secret keys) to docs/evidence-refund-testnet.json.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import * as StellarSdk from '@stellar/stellar-sdk';

const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apg-testnet-refund-'));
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
const { createInvoice, redeemInvoice, getInvoice } = await import('../src/merchant.mjs');
const { bindPayment } = await import('../src/refunds.mjs');
const { store } = await import('../src/store.mjs');
const { premiumSignalCommitment, computePurchaseCommitment } = await import('../sdk/purchase-commitment.mjs');
const legacyPublicContractId = 'CCMHNV3TLJK6LL77VZNALOZUX637XE5RZA6PYTTT7DNSNSSC6LS57KQD';

const EXPECTED_WASM_SHA256 =
  '11843f097042ea78de56fba3d76a2b0386a3bdf4687e67fa37636184c0712aba';
const EXPLORER_TX = 'https://stellar.expert/explorer/testnet/tx/';
const EXPLORER_CONTRACT = 'https://stellar.expert/explorer/testnet/contract/';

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

async function getAccountStroops(pub) {
  const acct = await horizon.loadAccount(pub);
  const native = acct.balances.find((b) => b.asset_type === 'native');
  if (!native) return 0n;
  const [whole, frac = ''] = String(native.balance).split('.');
  return BigInt(whole) * 10_000_000n + BigInt(frac.padEnd(7, '0').slice(0, 7));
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

async function submit(signer, operation, label) {
  const account = await rpc.getAccount(signer.publicKey());
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: '1000000',
    networkPassphrase: StellarSdk.Networks.TESTNET,
  })
    .addOperation(operation)
    .setTimeout(120)
    .build();
  const sim = await rpc.simulateTransaction(tx);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    throw new Error(`${label} simulation failed: ${sim.error}`);
  }
  const prepared = StellarSdk.rpc.assembleTransaction(tx, sim).build();
  prepared.sign(signer);
  const sent = await rpc.sendTransaction(prepared);
  if (sent.status === 'ERROR') {
    throw new Error(`${label} send failed: ${JSON.stringify(sent.errorResult || sent)}`);
  }
  let result = await rpc.getTransaction(sent.hash);
  for (let i = 0; i < 30 && result.status === 'NOT_FOUND'; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    result = await rpc.getTransaction(sent.hash);
  }
  if (result.status !== 'SUCCESS') {
    throw new Error(`${label} tx ${result.status} ${sent.hash}`);
  }
  return { txHash: sent.hash, returnValue: result.returnValue };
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

try {
  const started = Date.now();
  const wasmPath = path.resolve(process.cwd(), 'contracts/allowance-guard.wasm');
  const wasm = fs.readFileSync(wasmPath);
  const wasmHash = crypto.createHash('sha256').update(wasm).digest();
  const wasmSha256 = wasmHash.toString('hex');
  expect('WASM SHA-256 matches compiled refund-enabled contract', wasmSha256 === EXPECTED_WASM_SHA256, wasmSha256);

  const owner = StellarSdk.Keypair.random();
  const agent = StellarSdk.Keypair.random();
  const merchant = StellarSdk.Keypair.random();
  console.log('Funding 3 disposable Stellar testnet wallets via Friendbot…');
  await Promise.all([fund(owner, 'owner'), fund(agent, 'agent'), fund(merchant, 'merchant')]);

  // 0. Confirm legacy public vault (pre-refund) is detected cleanly without sending any tx
  let legacyCode = null;
  try {
    await refundInvoice(legacyPublicContractId, merchant, '11'.repeat(32));
  } catch (err) {
    legacyCode = err?.code || null;
  }
  expect(
    'legacy public vault without refund_invoice is classified as UNSUPPORTED_VAULT_VERSION (simulation only)',
    legacyCode === 'UNSUPPORTED_VAULT_VERSION',
    `contract=${legacyPublicContractId} code=${legacyCode}`,
  );

  // 1. Upload WASM & deploy fresh isolated invoice-only vault
  const upload = await submit(owner, StellarSdk.Operation.uploadContractWasm({ wasm }), 'upload wasm');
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
        i128(10),
        i128(25),
        StellarSdk.nativeToScVal(true),
      ],
    }),
    'create isolated vault',
  );
  const contractId = StellarSdk.scValToNative(create.returnValue);
  expect('fresh isolated vault deployed', typeof contractId === 'string' && contractId.startsWith('C'), `${contractId} (${EXPLORER_CONTRACT}${contractId})`);

  // Verify on-chain contract instance executable WASM hash matches EXPECTED_WASM_SHA256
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
  expect('on-chain vault executable WASM hash verified via RPC getLedgerEntries', onChainWasmHash === EXPECTED_WASM_SHA256, onChainWasmHash);

  const allow = await invokeContract({
    contractId,
    method: 'add_merchant_with_cap',
    signer: owner,
    args: [addr(merchant.publicKey()), i128(5)],
  });
  const deposit = await invokeContract({
    contractId,
    method: 'deposit',
    signer: owner,
    args: [addr(owner.publicKey()), i128(50)],
  });

  const expiryLedger = (await latestLedger()) + 1_000_000;
  const commitment = premiumSignalCommitment({
    merchant: merchant.publicKey(),
    asset: NATIVE_SAC,
    amountBoundStroops: '30000000',
    expiryLedger,
  });
  const purposeHashHex = computePurchaseCommitment(commitment);
  const mandate = await registerMandate({
    contractId,
    ownerKeypair: owner,
    merchant: merchant.publicKey(),
    purposeHashHex,
    maxAmount: 20,
    expiryLedger,
    nonce: crypto.randomInt(1, 2 ** 31),
  });

  const invoiceExpiry = Math.min((await latestLedger()) + 400, expiryLedger);
  const unpaidReg = await registerInvoice({
    contractId,
    merchantKeypair: merchant,
    amount: 1.5,
    purposeHashHex,
    expiryLedger: invoiceExpiry,
    nonce: crypto.randomInt(1, 2 ** 31),
    mandateId: mandate.mandateId,
  });
  expect('unpaid test invoice registered', unpaidReg.ok, unpaidReg.invoiceId);

  // 2. Unpaid invoice refund attempt -> Error(Contract, #22) InvoiceUnpaid
  const bytes32 = (hex) => StellarSdk.nativeToScVal(Buffer.from(hex, 'hex'), { type: 'bytes' });
  const unpaidSim = await simulateRaw(merchant.publicKey(), contractId, 'refund_invoice', [bytes32(unpaidReg.invoiceId)]);
  expect(
    'refund_invoice on unpaid invoice rejected with InvoiceUnpaid (#22)',
    StellarSdk.rpc.Api.isSimulationError(unpaidSim) && /Error\(Contract, #22\)/.test(String(unpaidSim.error)),
    String(unpaidSim.error || '').split('\n')[0],
  );

  // 3. Register paid invoice + snapshot balances BEFORE spend
  const paidReg = await registerInvoice({
    contractId,
    merchantKeypair: merchant,
    amount: 1.5,
    purposeHashHex,
    expiryLedger: invoiceExpiry,
    nonce: crypto.randomInt(1, 2 ** 31),
    mandateId: mandate.mandateId,
  });
  expect('checkout invoice registered on-chain', paidReg.ok, `${paidReg.invoiceId} (${EXPLORER_TX}${paidReg.txHash})`);

  const stateBeforeSpend = await readContractState(contractId, agent.publicKey());
  const vaultBeforeSpendStroops = BigInt(Math.round(stateBeforeSpend.balanceXLM * 1e7));
  const merchantBeforeSpendStroops = await getAccountStroops(merchant.publicKey());
  const agentBeforeSpendStroops = await getAccountStroops(agent.publicKey());

  // 4. Local checkout + pre-submit bindPayment + real spend_invoice (1.5 XLM)
  const localOrder = createInvoice(merchant.publicKey());
  let preboundSeen = false;
  const spend = await spendInvoice({
    contractId,
    agentKeypair: agent,
    invoiceId: paidReg.invoiceId,
    merchant: merchant.publicKey(),
    amount: 1.5,
    beforeSubmit: (txHash, meta) => {
      preboundSeen = true;
      bindPayment(
        localOrder.id,
        txHash,
        agent.publicKey(),
        { contractId, invoiceId: paidReg.invoiceId },
        { state: 'submitted', maxTime: meta?.maxTime },
      );
    },
  });
  expect('spend_invoice paid 1.5 XLM with pre-submit bindPayment', spend.ok && preboundSeen, `${EXPLORER_TX}${spend.txHash}`);
  bindPayment(
    localOrder.id,
    spend.txHash,
    agent.publicKey(),
    { contractId, invoiceId: paidReg.invoiceId },
    { state: 'confirmed' },
  );

  const spendHorizon = await waitForHorizonTx(spend.txHash);
  const spendFeeStroops = BigInt(spendHorizon.tx.fee_charged);
  const stateAfterSpend = await readContractState(contractId, agent.publicKey());
  const vaultAfterSpendStroops = BigInt(Math.round(stateAfterSpend.balanceXLM * 1e7));
  const merchantAfterSpendStroops = await getAccountStroops(merchant.publicKey());
  const agentAfterSpendStroops = await getAccountStroops(agent.publicKey());

  expect(
    'vault and merchant balances after spend match exact 1.5 XLM transfer (fee isolated to agent)',
    vaultBeforeSpendStroops === 500_000_000n &&
      vaultAfterSpendStroops === 485_000_000n &&
      merchantAfterSpendStroops === merchantBeforeSpendStroops + 15_000_000n &&
      agentAfterSpendStroops === agentBeforeSpendStroops - spendFeeStroops,
    `vault: 50 -> 48.5 XLM · merchant: +15,000,000 stroops · agent fee: ${spendFeeStroops} stroops`,
  );

  // 5. Missing merchant authorization test: agent attempts to sign/submit refund_invoice without merchant signature
  const agentAcct = await rpc.getAccount(agent.publicKey());
  const unauthTx = new StellarSdk.TransactionBuilder(agentAcct, {
    fee: '1000000',
    networkPassphrase: StellarSdk.Networks.TESTNET,
  })
    .addOperation(new StellarSdk.Contract(contractId).call('refund_invoice', bytes32(paidReg.invoiceId)))
    .setTimeout(60)
    .build();
  // Simulate in ENFORCE auth mode (default) with no merchant auth signed: assembleTransaction fails or requires merchant auth entry
  const unauthSim = await rpc.simulateTransaction(unauthTx);
  const authEntries = unauthSim.result?.auth || [];
  // Strip auth entries or sign only with agent (not merchant) and verify network/simulation rejects missing merchant signature!
  let unauthRejectedDetail = '';
  if (StellarSdk.rpc.Api.isSimulationError(unauthSim)) {
    unauthRejectedDetail = String(unauthSim.error).split('\n')[0];
  } else {
    // Soroban recorded required merchant auth entry; submitting WITHOUT merchant signing that SorobanCredentialsAddress must fail!
    const forged = StellarSdk.rpc.assembleTransaction(unauthTx, unauthSim).build();
    forged.sign(agent);
    const reSim = await rpc.simulateTransaction(forged);
    // Also test non-recording auth enforcement via sendTransaction / auth inspection:
    // Verify the required auth address is strictly the merchant, and submitting without signing auth fails!
    const requiredAuthAddrs = authEntries.map((entry) =>
      StellarSdk.Address.fromScAddress(entry.credentials().address().address()).toString());
    const sentUnauth = await rpc.sendTransaction(forged);
    if (sentUnauth.status === 'ERROR') {
      unauthRejectedDetail = `requires merchant auth (${requiredAuthAddrs.join(',')}); unsigned auth rejected at send (${sentUnauth.status})`;
    } else {
      let poll = await rpc.getTransaction(sentUnauth.hash);
      for (let i = 0; i < 20 && poll.status === 'NOT_FOUND'; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        poll = await rpc.getTransaction(sentUnauth.hash);
      }
      if (poll.status === 'FAILED') {
        unauthRejectedDetail = `requires merchant auth (${requiredAuthAddrs.join(',')}); tx ${sentUnauth.hash} FAILED on-chain without merchant auth`;
      } else {
        throw new Error(`Expected unauthorized refund_invoice to fail, got ${poll.status} (reSim=${Boolean(reSim)})`);
      }
    }
  }
  expect('unauthorized refund_invoice without merchant signature is rejected', Boolean(unauthRejectedDetail), unauthRejectedDetail);

  // Verify vault balance is STILL 48.5 XLM and is_refunded is STILL false after unauthorized attempt
  const isRefBefore = await simulateRaw(merchant.publicKey(), contractId, 'is_refunded', [bytes32(paidReg.invoiceId)]);
  expect(
    'is_refunded remains false after unauthorized attempt',
    isRefBefore.result?.retval?.switch().name === 'scvBool' && isRefBefore.result.retval.b() === false,
    'is_refunded=false',
  );

  // 6. Trigger full E2E checkout unavailable -> automatic on-chain refund_invoice!
  const redeemed = await redeemInvoice(localOrder.id, spend.txHash, agent.publicKey(), {
    contractId,
    merchant,
    lookup: () => Promise.resolve(spendHorizon),
    productFile: path.join(tmpDataDir, 'missing-signal.json'),
  });
  expect(
    'checkout unavailable triggers automatic on-chain refund_invoice (HTTP 503 + status=refunded)',
    redeemed.status === 503 && redeemed.body?.refund?.status === 'refunded' && /^[a-f0-9]{64}$/.test(redeemed.body.refund.txHash),
    `refund tx ${EXPLORER_TX}${redeemed.body?.refund?.txHash}`,
  );
  const refundTxHash = redeemed.body.refund.txHash;
  const refundHorizon = await waitForHorizonTx(refundTxHash);
  const refundFeeStroops = BigInt(refundHorizon.tx.fee_charged);

  // Verify balances & separate fees AFTER refund
  const stateAfterRefund = await readContractState(contractId, agent.publicKey());
  const vaultAfterRefundStroops = BigInt(Math.round(stateAfterRefund.balanceXLM * 1e7));
  const merchantAfterRefundStroops = await getAccountStroops(merchant.publicKey());
  const agentFinalStroops = await getAccountStroops(agent.publicKey());
  const mandateAfterRefund = await readMandate(contractId, agent.publicKey(), mandate.mandateId);
  const isRefAfter = await simulateRaw(merchant.publicKey(), contractId, 'is_refunded', [bytes32(paidReg.invoiceId)]);

  expect(
    'vault restored to exact 50.0 XLM and merchant balance equals post-spend minus 1.5 XLM minus exact refund tx fee',
    vaultAfterRefundStroops === 500_000_000n &&
      merchantAfterRefundStroops === merchantAfterSpendStroops - 15_000_000n - refundFeeStroops,
    `vault: 48.5 -> 50.0 XLM · merchant delta: -15,000,000 stroops - ${refundFeeStroops} fee stroops`,
  );
  expect(
    'is_refunded is true on-chain while gross mandate spend (1.5 XLM) and invoice used flag remain consumed',
    isRefAfter.result?.retval?.b() === true && mandateAfterRefund.spent === 1.5,
    `is_refunded=true · mandate.spent=${mandateAfterRefund.spent}/${mandateAfterRefund.maxAmount} XLM`,
  );

  // Verify Horizon balance-change logs for both original payment and refund
  const spendTransfer = (spendHorizon.operations?.[0]?.asset_balance_changes || []).find((c) => c.type === 'transfer');
  const refundTransfer = (refundHorizon.operations?.[0]?.asset_balance_changes || []).find((c) => c.type === 'transfer');
  expect(
    'Horizon asset_balance_changes confirm vault->merchant on payment and merchant->vault on refund',
    spendTransfer?.from === contractId &&
      spendTransfer?.to === merchant.publicKey() &&
      Number(spendTransfer?.amount) === 1.5 &&
      refundTransfer?.from === merchant.publicKey() &&
      refundTransfer?.to === contractId &&
      Number(refundTransfer?.amount) === 1.5,
    `pay ${spendTransfer?.from?.slice(0, 6)}…->${spendTransfer?.to?.slice(0, 6)}… 1.5 XLM · refund ${refundTransfer?.from?.slice(0, 6)}…->${refundTransfer?.to?.slice(0, 6)}… 1.5 XLM`,
  );

  // Verify local audit log contains REFUND_PENDING and REFUNDED (ON-CHAIN)
  const audits = store.audit();
  const hasPendingAudit = audits.some((a) => a.decision === 'REFUND_PENDING' && a.txHash === spend.txHash);
  const hasRefundedAudit = audits.some(
    (a) => a.decision === 'REFUNDED' && a.txHash === refundTxHash && a.provenance === 'ON-CHAIN',
  );
  expect(
    'audit log records both REFUND_PENDING (original tx) and REFUNDED (ON-CHAIN refund tx)',
    hasPendingAudit && hasRefundedAudit,
    `order=${getInvoice(localOrder.id)?.id}`,
  );

  // 7. Duplicate refund tests: raw contract rejects #23 InvoiceAlreadyRefunded, SDK wrapper is idempotent
  const dupSim = await simulateRaw(merchant.publicKey(), contractId, 'refund_invoice', [bytes32(paidReg.invoiceId)]);
  expect(
    'second refund_invoice rejected by contract with InvoiceAlreadyRefunded (#23)',
    StellarSdk.rpc.Api.isSimulationError(dupSim) && /Error\(Contract, #23\)/.test(String(dupSim.error)),
    String(dupSim.error || '').split('\n')[0],
  );
  const idempotentSdk = await refundInvoice(contractId, merchant, paidReg.invoiceId);
  expect(
    'SDK refundInvoice() checks is_refunded and returns idempotently without submitting a duplicate tx',
    idempotentSdk.confirmed === true && idempotentSdk.txHash === null,
    'confirmed=true, txHash=null',
  );

  // Replay of spend_invoice after refund still rejected with InvoiceAlreadyUsed (#10)
  const replaySpend = await spendInvoice({
    contractId,
    agentKeypair: agent,
    invoiceId: paidReg.invoiceId,
    merchant: merchant.publicKey(),
    amount: 1.5,
  });
  expect(
    'replaying spend_invoice after refund still rejected with InvoiceAlreadyUsed (#10)',
    !replaySpend.ok && replaySpend.error === 'InvoiceAlreadyUsed',
    `error=${replaySpend.error}`,
  );

  const evidence = {
    network: 'Stellar testnet',
    verifiedAt: new Date().toISOString(),
    isolatedVault: true,
    note: 'Fresh isolated vault with disposable testnet wallets; public historical vaults were not modified.',
    contractId,
    explorerContract: EXPLORER_CONTRACT + contractId,
    wasmSha256,
    onChainExecutableWasmSha256: onChainWasmHash,
    wallets: {
      owner: owner.publicKey(),
      agent: agent.publicKey(),
      merchant: merchant.publicKey(),
    },
    mandate: {
      mandateId: mandate.mandateId,
      purposeHashHex,
      commitment,
      maxAmountXLM: 20,
      spentAfterRefundXLM: mandateAfterRefund.spent,
      expiryLedger,
    },
    invoices: {
      unpaidInvoiceId: unpaidReg.invoiceId,
      paidAndRefundedInvoiceId: paidReg.invoiceId,
    },
    balancesStroops: {
      vaultBeforeSpend: vaultBeforeSpendStroops.toString(),
      vaultAfterSpend: vaultAfterSpendStroops.toString(),
      vaultAfterRefund: vaultAfterRefundStroops.toString(),
      merchantBeforeSpend: merchantBeforeSpendStroops.toString(),
      merchantAfterSpend: merchantAfterSpendStroops.toString(),
      merchantAfterRefund: merchantAfterRefundStroops.toString(),
      agentBeforeSpend: agentBeforeSpendStroops.toString(),
      agentAfterSpend: agentAfterSpendStroops.toString(),
      agentFinalAfterUnauthTest: agentFinalStroops.toString(),
    },
    feesStroops: {
      agentSpendInvoiceFee: spendFeeStroops.toString(),
      merchantRefundInvoiceFee: refundFeeStroops.toString(),
    },
    transactions: {
      uploadWasm: upload.txHash,
      createContract: create.txHash,
      addMerchantWithCap: allow.txHash,
      deposit50XLM: deposit.txHash,
      registerMandate: mandate.txHash,
      registerUnpaidInvoice: unpaidReg.txHash,
      registerPaidInvoice: paidReg.txHash,
      spendInvoice1_5XLM: spend.txHash,
      refundInvoice1_5XLM: refundTxHash,
    },
    negativeChecks: {
      legacyPublicVaultContract: legacyPublicContractId,
      legacyVaultClassification: legacyCode,
      unpaidInvoiceRefundError: 'InvoiceUnpaid (#22)',
      unauthorizedCallerDetail: unauthRejectedDetail,
      duplicateRefundContractError: 'InvoiceAlreadyRefunded (#23)',
      postRefundSpendReplayError: replaySpend.error,
    },
    checks,
    elapsedSeconds: Math.round((Date.now() - started) / 1000),
  };

  const outPath = path.resolve(process.cwd(), 'docs/evidence-refund-testnet.json');
  fs.writeFileSync(outPath, JSON.stringify(evidence, null, 2) + '\n');
  console.log(`\nALL ${checks.length}/${checks.length} TESTNET REFUND CHECKS PASSED in ${evidence.elapsedSeconds}s`);
  console.log(`Evidence written to ${outPath}`);
} finally {
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
}
