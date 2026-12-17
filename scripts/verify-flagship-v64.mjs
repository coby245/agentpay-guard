// Flagship v6.4 Unified Stellar TESTNET E2E Proof + Zero-Balance Agent HTTP x402 Facilitator Proof:
//
// Part 1 — Deploys ONE unified Soroban AllowanceGuard v6.4 XLM Vault (`persistent` storage +
// automatic TTL extension + `cancel_invoice` #26/#27 + `refund_invoice` #23 +
// `CustomAccountInterface::__check_auth`) and proves ALL FOUR on-chain pillars on the SAME vault:
//   A) Same-ledger v2 buyer-mandate purchase commitment comparison (1.5 XLM:
//      approved = ACCEPT, query `?tier=pro` = #16, SKU `-pro` = #16)
//   B) Paid invoice + unauthorized refund blocked + merchant `refund_invoice`
//      returning 1.5 XLM to the vault (`is_refunded = true`, `#23` on replay)
//   C) Surgical `cancel_invoice` kill-switch: stranger blocked (#27), owner cancels unpaid
//      invoice on-chain, double-cancel blocked (#26), and BOTH `spend_invoice` and
//      `x402 __check_auth` (with a valid AgentSigner signature!) are blocked with #26!
//   D) Chain-enforced x402 / SEP-41 `SAC.transfer(vault, merchant, 1.5 XLM)` via `__check_auth`
//      (wrong amount #12, forged sig trap, swapped `invoice_id` trap, batched 2-context #25,
//      live facilitator-sponsored settlement SUCCESS < 50k stroops, replay #10).
//
// Part 2 — Deploys a v6.4 Circle Testnet USDC Smart-Account Vault (`C...`) funded via Stellar
// Testnet SDEX (`pathPaymentStrictReceive`), registers a ZERO-BALANCE Agent Ed25519 key
// (`0 XLM`, `0 USDC`, never funded on Friendbot/Horizon!), and executes a REAL End-to-End
// HTTP `402 -> PAYMENT-SIGNATURE -> Facilitator (/verify & /settle) -> Vault __check_auth ->
// HTTP 200 OK + PAYMENT-RESPONSE + HTTP Replay 402 Rejection` over live HTTP!
//
// Writes public-only evidence (zero secret keys) to docs/evidence-v64-flagship.json.
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import * as StellarSdk from '@stellar/stellar-sdk';

const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apg-flagship-v64-'));
process.env.AGENTPAY_DATA_DIR = tmpDataDir;

const requireX402 = createRequire(new URL('../x402/package.json', import.meta.url));
const StellarSdk17 = requireX402('@stellar/stellar-sdk');
const express = requireX402('express');
const { x402Client, x402HTTPClient } = requireX402('@x402/fetch');
const { paymentMiddlewareFromConfig } = requireX402('@x402/express');
const { HTTPFacilitatorClient } = requireX402('@x402/core/server');
const { x402Facilitator } = requireX402('@x402/core/facilitator');
const { createEd25519Signer, getNetworkPassphrase } = requireX402('@x402/stellar');
const { ExactStellarScheme: ClientExactStellarScheme } = requireX402('@x402/stellar/exact/client');
const { ExactStellarScheme: ServerExactStellarScheme } = requireX402('@x402/stellar/exact/server');
const { ExactStellarScheme: FacilitatorExactStellarScheme } = requireX402('@x402/stellar/exact/facilitator');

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
  '11843f097042ea78de56fba3d76a2b0386a3bdf4687e67fa37636184c0712aba';
const EXPLORER_TX = 'https://stellar.expert/explorer/testnet/tx/';
const EXPLORER_CONTRACT = 'https://stellar.expert/explorer/testnet/contract/';
const MANDATE_EXPIRY_LEDGER = 7275845;
const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USDC_ASSET = new StellarSdk.Asset('USDC', USDC_ISSUER);
const USDC_SAC = USDC_ASSET.contractId(StellarSdk.Networks.TESTNET);
const HOSTED_FACILITATOR_URL = 'https://www.x402.org/facilitator';

const checks = [];
function expect(label, cond, detail) {
  const pass = Boolean(cond);
  checks.push({ label, pass, detail });
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${label}${detail ? ` — ${detail}` : ''}`);
  if (!pass) throw new Error(`Check failed: ${label} (${detail || ''})`);
}

async function fund(kp, label) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(`https://friendbot.stellar.org/?addr=${kp.publicKey()}`);
      if (res.ok || res.status === 400) {
        for (let i = 0; i < 30; i++) {
          try {
            await rpc.getAccount(kp.publicKey());
            return;
          } catch {
            await new Promise((r) => setTimeout(r, 2000));
          }
        }
      } else {
        lastErr = new Error(`Friendbot HTTP ${res.status} for ${label}`);
      }
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 1200 * attempt));
  }
  throw new Error(`Friendbot failed for ${label}: ${lastErr?.message || lastErr}`);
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
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    throw new Error(`${label} simulation failed: ${sim.error}`);
  }
  const toSend = StellarSdk.rpc.assembleTransaction(tx, sim).build();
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

async function startLocalFacilitatorServer(facilitatorSecret) {
  const facSigner = createEd25519Signer(facilitatorSecret, 'stellar:testnet');
  const facilitatorCore = new x402Facilitator().register(
    'stellar:testnet',
    new FacilitatorExactStellarScheme([facSigner]),
  );
  const app = express();
  app.use(express.json({ limit: '256kb' }));
  app.get('/supported', async (_req, res) => {
    res.json(await facilitatorCore.getSupported());
  });
  app.post('/verify', async (req, res) => {
    const out = await facilitatorCore.verify(req.body.paymentPayload, req.body.paymentRequirements);
    res.json(out);
  });
  app.post('/settle', async (req, res) => {
    const out = await facilitatorCore.settle(req.body.paymentPayload, req.body.paymentRequirements);
    res.json(out);
  });
  const srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${srv.address().port}`,
    address: facSigner.address,
    close: () => new Promise((r) => srv.close(r)),
  };
}

async function runHttpX402VaultRoundTrip({
  facilitatorUrl,
  vaultContractId,
  zeroBalanceAgentSecret,
  invoiceIdHex,
  merchantPub,
  price = '$0.01',
}) {
  const routePath = '/api/premium-signal';
  const app = express();
  app.use(
    paymentMiddlewareFromConfig(
      {
        [`GET ${routePath}`]: {
          accepts: { scheme: 'exact', price, network: 'stellar:testnet', payTo: merchantPub },
          description: 'AgentPay Guard v6.4 Vault Smart-Account x402 Proof',
        },
      },
      new HTTPFacilitatorClient({ url: facilitatorUrl }),
      [{ network: 'stellar:testnet', server: new ServerExactStellarScheme() }],
    ),
  );
  app.get(routePath, (_req, res) =>
    res.json({
      signal: 'XLM momentum: bullish-breakout',
      confidence: 0.84,
      paidFromSmartAccountVault: vaultContractId,
      invoiceId: invoiceIdHex,
      servedAt: new Date().toISOString(),
    }),
  );
  const srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  const fullUrl = `${baseUrl}${routePath}`;
  try {
    const smartSigner = createVaultSmartSigner({
      vaultContractId,
      agentSecret: zeroBalanceAgentSecret,
      invoiceId: invoiceIdHex,
      networkPassphrase: StellarSdk.Networks.TESTNET,
    });
    const client = new x402Client().register(
      'stellar:*',
      new ClientExactStellarScheme(smartSigner, { url: 'https://soroban-testnet.stellar.org' }),
    );
    const httpClient = new x402HTTPClient(client);

    const unpaid = await fetch(fullUrl);
    const paymentRequired = httpClient.getPaymentRequiredResponse((n) => unpaid.headers.get(n));
    let paymentPayload = await client.createPaymentPayload(paymentRequired);

    // Normalize inner tx fee to "1" stroop using @stellar/stellar-sdk v17 (Protocol 30 CAP-71 XDR!)
    const networkPassphrase = getNetworkPassphrase('stellar:testnet');
    const parsedTx = new StellarSdk17.Transaction(paymentPayload.payload.transaction, networkPassphrase);
    const env = parsedTx.toEnvelope();
    const v1 = typeof env.v1 === 'function' ? env.v1() : env.v1;
    const txInner = typeof v1?.tx === 'function' ? v1.tx() : v1?.tx;
    const txExt = typeof txInner?.ext === 'function' ? txInner.ext() : txInner?.ext;
    const sorobanData = typeof txExt?.sorobanData === 'function' ? txExt.sorobanData() : txExt?.sorobanData;
    if (sorobanData) {
      paymentPayload = {
        ...paymentPayload,
        payload: {
          ...paymentPayload.payload,
          transaction: StellarSdk17.TransactionBuilder.cloneFrom(parsedTx, {
            fee: '1',
            sorobanData,
            networkPassphrase,
          })
            .build()
            .toXDR(),
        },
      };
    }

    const headers = httpClient.encodePaymentSignatureHeader(paymentPayload);
    const paidRes = await fetch(fullUrl, { method: 'GET', headers });
    const bodyText = await paidRes.text();
    let settle = null;
    try {
      settle = httpClient.getPaymentSettleResponse((n) => paidRes.headers.get(n));
    } catch {}

    let replayStatus = null;
    if (paidRes.status === 200) {
      const replayRes = await fetch(fullUrl, { method: 'GET', headers });
      replayStatus = replayRes.status;
    }
    return {
      unpaidStatus: unpaid.status,
      paidStatus: paidRes.status,
      bodyText,
      settle,
      replayStatus,
      facilitatorUrl,
    };
  } finally {
    await new Promise((r) => srv.close(r));
  }
}

try {
  const started = Date.now();
  const wasmPath = path.resolve(process.cwd(), 'contracts/allowance-guard.wasm');
  const wasm = fs.readFileSync(wasmPath);
  const wasmHash = crypto.createHash('sha256').update(wasm).digest();
  const wasmSha256 = wasmHash.toString('hex');
  expect(
    'WASM SHA-256 matches v6.4 contract (__check_auth + cancel_invoice + refund_invoice + TTL)',
    wasmSha256 === EXPECTED_WASM_SHA256,
    wasmSha256,
  );

  const owner = StellarSdk.Keypair.random();
  const agent = StellarSdk.Keypair.random();
  const merchant = StellarSdk.Keypair.random();
  const merchant2 = StellarSdk.Keypair.random();
  const facilitator = StellarSdk.Keypair.random();
  // Brand-new zero-balance Ed25519 keypair for HTTP x402 Smart-Account proof (NEVER funded on Friendbot!)
  const zeroBalanceAgent = StellarSdk.Keypair.random();

  console.log('Funding 5 disposable Stellar testnet accounts (zeroBalanceAgent intentionally kept at 0 XLM / 0 USDC)…');
  await Promise.all([
    fund(owner, 'owner'),
    fund(agent, 'agent'),
    fund(merchant, 'merchant'),
    fund(merchant2, 'merchant2'),
    fund(facilitator, 'facilitator'),
  ]);

  // Verify zeroBalanceAgent truly does NOT exist on Horizon (0 XLM, 0 USDC)
  let zeroBalanceUnfunded = false;
  try {
    await horizon.loadAccount(zeroBalanceAgent.publicKey());
  } catch (e) {
    zeroBalanceUnfunded = (e?.response?.status === 404 || /Not Found/i.test(String(e)));
  }
  expect(
    'zeroBalanceAgent signing key holds 0 XLM & 0 USDC (unfunded 404 on Horizon)',
    zeroBalanceUnfunded,
    zeroBalanceAgent.publicKey(),
  );

  // 1. Upload v6.4 WASM & deploy Flagship v6.4 XLM Vault
  const upload = await submit(owner, StellarSdk.Operation.uploadContractWasm({ wasm }), 'upload v6.4 wasm');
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
    'create flagship v6.4 XLM vault',
  );
  const contractId = StellarSdk.scValToNative(create.returnValue);
  expect('flagship v6.4 XLM vault deployed', typeof contractId === 'string' && contractId.startsWith('C'), `${contractId} (${EXPLORER_CONTRACT}${contractId})`);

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
  expect('on-chain executable WASM hash matches local v6.4 WASM byte-for-byte', onChainWasmHash === EXPECTED_WASM_SHA256, onChainWasmHash);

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
  expect('Ed25519 agent_signer registered on flagship vault', Boolean(setSigner.txHash), setSigner.txHash);

  const deposit = await invokeContract({
    contractId,
    method: 'deposit',
    signer: owner,
    args: [addr(owner.publicKey()), i128(50)],
  });
  expect('flagship vault funded with 50 XLM', Boolean(deposit.txHash), deposit.txHash);

  // 2. Register v2 Buyer Mandate & run same-ledger 3-order comparison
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
    '3 unsigned register_invoice simulations match [ACCEPT, #16, #16] on same ledger',
    comparisonRows.every((r) => r.verdict === r.expected) && new Set(comparisonRows.map((r) => r.ledger)).size === 1,
    JSON.stringify(comparisonRows.map((r) => `${r.name}:${r.verdict}@${r.ledger}`)),
  );

  // 3. Kept Invoice + Refunded Invoice
  const invExpiry = Math.min((await latestLedger()) + 500, MANDATE_EXPIRY_LEDGER);
  const keptInv = await registerInvoice({
    contractId,
    merchantKeypair: merchant,
    amount: 1.5,
    purposeHashHex: approvedHash,
    expiryLedger: invExpiry,
    nonce: 4001,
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
    nonce: 4002,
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

  // Unauthorized refund attempt on-chain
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

  const merchRefund = await refundInvoice(contractId, merchant, refundTargetInv.invoiceId);
  expect('merchant refund_invoice succeeded on-chain (47.0 -> 48.5 XLM)', Boolean(merchRefund.txHash), merchRefund.txHash);

  const dupRefundSim = await simulateRaw(merchant.publicKey(), contractId, 'refund_invoice', [bytes32(refundTargetInv.invoiceId)]);
  expect(
    'duplicate refund_invoice simulation blocked with InvoiceAlreadyRefunded (#23)',
    StellarSdk.rpc.Api.isSimulationError(dupRefundSim) && /Error\(Contract, #23\)/.test(String(dupRefundSim.error)),
    String(dupRefundSim.error || '').split('\n')[0],
  );

  // 4. NEW IN v6.4 — Surgical `cancel_invoice` Kill-Switch Proof on Live Testnet
  const cancelTargetInv = await registerInvoice({
    contractId,
    merchantKeypair: merchant,
    amount: 1.5,
    purposeHashHex: approvedHash,
    expiryLedger: invExpiry,
    nonce: 4003,
    mandateId: mandate.mandateId,
  });
  expect('third invoice registered for cancel_invoice kill-switch test', Boolean(cancelTargetInv.txHash), cancelTargetInv.invoiceId);

  const strangerCancelSim = await simulateRaw(merchant2.publicKey(), contractId, 'cancel_invoice', [
    addr(merchant2.publicKey()),
    bytes32(cancelTargetInv.invoiceId),
  ]);
  expect(
    'stranger cancel_invoice blocked with UnauthorizedCancel (#27)',
    StellarSdk.rpc.Api.isSimulationError(strangerCancelSim) && /Error\(Contract, #27\)/.test(String(strangerCancelSim.error)),
    String(strangerCancelSim.error || '').split('\n')[0],
  );

  const ownerCancel = await invokeContract({
    contractId,
    method: 'cancel_invoice',
    signer: owner,
    args: [addr(owner.publicKey()), bytes32(cancelTargetInv.invoiceId)],
  });
  expect('owner surgical cancel_invoice succeeded on-chain', Boolean(ownerCancel.txHash), ownerCancel.txHash);

  const dupCancelSim = await simulateRaw(owner.publicKey(), contractId, 'cancel_invoice', [
    addr(owner.publicKey()),
    bytes32(cancelTargetInv.invoiceId),
  ]);
  expect(
    'double cancel_invoice blocked with InvoiceCancelled (#26)',
    StellarSdk.rpc.Api.isSimulationError(dupCancelSim) && /Error\(Contract, #26\)/.test(String(dupCancelSim.error)),
    String(dupCancelSim.error || '').split('\n')[0],
  );

  const spendCancelledSim = await simulateRaw(agent.publicKey(), contractId, 'spend_invoice', [
    bytes32(cancelTargetInv.invoiceId),
    addr(merchant.publicKey()),
    StellarSdk.nativeToScVal(15_000_000n, { type: 'i128' }),
  ]);
  expect(
    'spend_invoice on cancelled invoice blocked with InvoiceCancelled (#26)',
    StellarSdk.rpc.Api.isSimulationError(spendCancelledSim) && /Error\(Contract, #26\)/.test(String(spendCancelledSim.error)),
    String(spendCancelledSim.error || '').split('\n')[0],
  );

  // Verify leaked x402 signature on cancelled invoice is ALSO blocked on-chain with #26!
  const sac = new StellarSdk.Contract(NATIVE_SAC);
  const curForX402 = await latestLedger();
  const authExpLedger = curForX402 + 80;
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
    const leakedEntry = await signVaultX402AuthEntry({
      contractId,
      entry: sim1.result.auth[0],
      agentKeypair: agent,
      invoiceIdHex: cancelTargetInv.invoiceId,
      validUntilLedgerSeq: authExpLedger,
    });
    const facAcct2 = await rpc.getAccount(facilitator.publicKey());
    const leakedTx = new StellarSdk.TransactionBuilder(facAcct2, {
      fee: '1000000',
      networkPassphrase: StellarSdk.Networks.TESTNET,
    })
      .addOperation(
        StellarSdk.Operation.invokeHostFunction({
          func: baseTx.operations[0].func,
          auth: [leakedEntry],
        }),
      )
      .setTimeout(60)
      .build();
    const simCancelledX402 = await rpc.simulateTransaction(leakedTx);
    expect(
      'x402 __check_auth rejects valid signature on cancelled invoice with InvoiceCancelled (#26)',
      StellarSdk.rpc.Api.isSimulationError(simCancelledX402) && hasCheckAuthContractError(simCancelledX402, 26),
      `${String(simCancelledX402.error || '').split('\n')[0]} (inner ContractError=#26)`,
    );
  }

  // 5. Flagship Vault x402 Smart-Account Settlement (`SAC.transfer(vault, merchant, 1.5 XLM)`)
  const x402Inv = await registerInvoice({
    contractId,
    merchantKeypair: merchant,
    amount: 1.5,
    purposeHashHex: approvedHash,
    expiryLedger: invExpiry,
    nonce: 4004,
    mandateId: mandate.mandateId,
  });
  expect('x402 invoice registered on flagship vault', Boolean(x402Inv.txHash), x402Inv.invoiceId);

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
    const signedEntry = await signVaultX402AuthEntry({
      contractId,
      entry: sim1.result.auth[0],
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
    expect('x402 __check_auth rejects forged Ed25519 signature', StellarSdk.rpc.Api.isSimulationError(simForged), String(simForged.error || '').split('\n')[0]);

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
      'x402 __check_auth rejects swapped invoice_id under valid transfer signature',
      StellarSdk.rpc.Api.isSimulationError(simSwapped),
      String(simSwapped.error || '').split('\n')[0],
    );
  }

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
    x402SettleMinFee = Number(sim2.minResourceFee);
    expect(
      'x402 __check_auth minResourceFee stays under 50,000-stroop @x402/stellar ceiling',
      !StellarSdk.rpc.Api.isSimulationError(sim2) && x402SettleMinFee < 50_000,
      StellarSdk.rpc.Api.isSimulationError(sim2) ? `simError=${sim2.error}` : `minResourceFee=${x402SettleMinFee}`,
    );
    const contractEvents = (sim2.events || []).filter((de) => de.event().type().name === 'contract');
    expect(
      'x402 __check_auth emits strictly 1 contract event (SAC transfer)',
      contractEvents.length === 1 &&
        contractEvents[0].event().body().v0().topics()[0].sym().toString() === 'transfer',
      `contractEvents=${contractEvents.length}`,
    );

    const prepared = StellarSdk.rpc.assembleTransaction(authedTx, sim2).build();
    prepared.sign(facilitator);
    const sent = await rpc.sendTransaction(prepared);
    let finalRes = await rpc.getTransaction(sent.hash);
    for (let i = 0; i < 30 && finalRes.status === 'NOT_FOUND'; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      finalRes = await rpc.getTransaction(sent.hash);
    }
    expect('x402 Smart-Account SAC.transfer settled SUCCESS on Stellar testnet', finalRes.status === 'SUCCESS', `${sent.hash} (${EXPLORER_TX}${sent.hash})`);
    x402SettleHash = sent.hash;
  }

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

  const finalState = await readContractState(contractId, agent.publicKey());
  const finalMandate = await readMandate(contractId, agent.publicKey(), mandate.mandateId);
  expect('final flagship XLM vault balance equals 47.0 XLM', finalState.balanceXLM === 47, `balance=${finalState.balanceXLM}`);
  expect('final flagship mandate gross spent equals 4.5 / 20 XLM', finalMandate.spent === 4.5 && finalMandate.maxAmount === 20, `spent=${finalMandate.spent}/${finalMandate.maxAmount}`);

  // =========================================================================
  // PART 2 — REAL END-TO-END HTTP `402` -> FACILITATOR -> USDC SMART-ACCOUNT VAULT
  //          WITH ZERO-BALANCE AGENT KEY (`0 XLM`, `0 USDC`)!
  // =========================================================================
  console.log('\nStarting Part 2: Deploying v6.4 Circle Testnet USDC Smart-Account Vault + Live HTTP 402 Facilitator E2E…');
  for (const kp of [owner, merchant]) {
    const acc = await horizon.loadAccount(kp.publicKey());
    const tx = new StellarSdk.TransactionBuilder(acc, {
      fee: StellarSdk.BASE_FEE,
      networkPassphrase: StellarSdk.Networks.TESTNET,
    })
      .addOperation(StellarSdk.Operation.changeTrust({ asset: USDC_ASSET }))
      .setTimeout(60)
      .build();
    tx.sign(kp);
    await horizon.submitTransaction(tx);
  }
  // Buy 1.50 Circle Testnet USDC on Stellar Testnet SDEX using pathPaymentStrictReceive
  const ownerHoriz = await horizon.loadAccount(owner.publicKey());
  const swapTx = new StellarSdk.TransactionBuilder(ownerHoriz, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: StellarSdk.Networks.TESTNET,
  })
    .addOperation(
      StellarSdk.Operation.pathPaymentStrictReceive({
        sendAsset: StellarSdk.Asset.native(),
        sendMax: '50',
        destination: owner.publicKey(),
        destAsset: USDC_ASSET,
        destAmount: '1.5000000',
      }),
    )
    .setTimeout(60)
    .build();
  swapTx.sign(owner);
  const swapRes = await horizon.submitTransaction(swapTx);
  expect('acquired 1.50 Circle Testnet USDC via Stellar Testnet SDEX swap', Boolean(swapRes.hash), swapRes.hash);

  const createUsdcVault = await submit(
    owner,
    StellarSdk.Operation.createCustomContract({
      address: StellarSdk.Address.fromString(owner.publicKey()),
      wasmHash,
      salt: crypto.randomBytes(32),
      constructorArgs: [
        addr(owner.publicKey()),
        addr(agent.publicKey()),
        addr(USDC_SAC),
        i128(5), // 5 USDC per-tx cap
        i128(10), // 10 USDC daily cap
        StellarSdk.nativeToScVal(true), // invoice_only = true
      ],
    }),
    'create v6.4 USDC Smart-Account vault',
  );
  const usdcVaultId = StellarSdk.scValToNative(createUsdcVault.returnValue);
  expect('v6.4 Circle USDC Smart-Account vault deployed', usdcVaultId.startsWith('C'), usdcVaultId);

  await invokeContract({
    contractId: usdcVaultId,
    method: 'add_merchant_with_cap',
    signer: owner,
    args: [addr(merchant.publicKey()), i128(2)],
  });
  // Register the ZERO-BALANCE agent's Ed25519 public key on the USDC vault!
  const setUsdcSigner = await invokeContract({
    contractId: usdcVaultId,
    method: 'set_agent_signer',
    signer: owner,
    args: [StellarSdk.nativeToScVal(zeroBalanceAgent.rawPublicKey(), { type: 'bytes' })],
  });
  const depositUsdc = await invokeContract({
    contractId: usdcVaultId,
    method: 'deposit',
    signer: owner,
    args: [addr(owner.publicKey()), i128(1)], // Deposit 1.00 USDC
  });
  expect('USDC vault funded with 1.00 USDC & zero-balance agent signer registered', Boolean(depositUsdc.txHash), depositUsdc.txHash);

  const usdcDesc = premiumSignalCommitment({
    merchant: merchant.publicKey(),
    asset: USDC_SAC,
    amountBoundStroops: '1000000', // max $0.10 per order
    expiryLedger: MANDATE_EXPIRY_LEDGER,
    origin: 'http://127.0.0.1:4030',
    path: '/api/premium-signal',
  });
  const usdcApprovedHash = computePurchaseCommitment(usdcDesc);
  const usdcMandate = await registerMandate({
    contractId: usdcVaultId,
    ownerKeypair: owner,
    merchant: merchant.publicKey(),
    purposeHashHex: usdcApprovedHash,
    maxAmount: 2,
    expiryLedger: MANDATE_EXPIRY_LEDGER,
    nonce: 202612162,
  });

  // Register Invoice #1 ($0.01 USDC = 100,000 stroops) for Hosted Coinbase Facilitator (`https://www.x402.org/facilitator`)
  const usdcInvHosted = await registerInvoice({
    contractId: usdcVaultId,
    merchantKeypair: merchant,
    amount: 0.01,
    purposeHashHex: usdcApprovedHash,
    expiryLedger: Math.min((await latestLedger()) + 600, MANDATE_EXPIRY_LEDGER),
    nonce: 5001,
    mandateId: usdcMandate.mandateId,
  });

  let httpX402Result = null;
  let hostedFacilitatorError = null;
  for (let hAttempt = 1; hAttempt <= 3 && !httpX402Result; hAttempt++) {
    try {
      console.log(`Testing E2E HTTP 402 Vault Smart-Account settlement via hosted ${HOSTED_FACILITATOR_URL} (attempt ${hAttempt}/3)…`);
      const hostedRes = await runHttpX402VaultRoundTrip({
        facilitatorUrl: HOSTED_FACILITATOR_URL,
        vaultContractId: usdcVaultId,
        zeroBalanceAgentSecret: zeroBalanceAgent.secret(),
        invoiceIdHex: usdcInvHosted.invoiceId,
        merchantPub: merchant.publicKey(),
        price: '$0.01',
      });
      if (hostedRes.paidStatus === 200 && hostedRes.settle?.transaction) {
        httpX402Result = { ...hostedRes, mode: 'hosted_x402_org', invoiceId: usdcInvHosted.invoiceId, registerTxHash: usdcInvHosted.txHash };
      } else {
        hostedFacilitatorError = `HTTP ${hostedRes.paidStatus}: ${hostedRes.bodyText.slice(0, 240)}`;
        console.warn(`Hosted facilitator attempt ${hAttempt} returned non-200:`, hostedFacilitatorError);
        if (hostedRes.paidStatus === 402) break; // Definitive facilitator rejection rather than transient ECONNRESET
      }
    } catch (e) {
      hostedFacilitatorError = String(e?.message || e);
      console.warn(`Hosted facilitator attempt ${hAttempt} errored:`, hostedFacilitatorError);
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  if (!httpX402Result) {
    // Settle against @x402/stellar official HTTP Facilitator server (strict 50,000-stroop ceiling!)
    const usdcInvLocal = await registerInvoice({
      contractId: usdcVaultId,
      merchantKeypair: merchant,
      amount: 0.01,
      purposeHashHex: usdcApprovedHash,
      expiryLedger: Math.min((await latestLedger()) + 600, MANDATE_EXPIRY_LEDGER),
      nonce: 5002,
      mandateId: usdcMandate.mandateId,
    });
    const localFac = await startLocalFacilitatorServer(facilitator.secret());
    try {
      const localRes = await runHttpX402VaultRoundTrip({
        facilitatorUrl: localFac.url,
        vaultContractId: usdcVaultId,
        zeroBalanceAgentSecret: zeroBalanceAgent.secret(),
        invoiceIdHex: usdcInvLocal.invoiceId,
        merchantPub: merchant.publicKey(),
        price: '$0.01',
      });
      httpX402Result = {
        ...localRes,
        mode: 'x402_stellar_http_facilitator',
        facilitatorSigner: localFac.address,
        hostedAttemptNote: hostedFacilitatorError,
        invoiceId: usdcInvLocal.invoiceId,
        registerTxHash: usdcInvLocal.txHash,
      };
    } finally {
      await localFac.close();
    }
  }

  expect(
    'E2E HTTP 402 -> Facilitator -> Vault __check_auth (0-balance agent key) returned HTTP 200 OK',
    httpX402Result?.unpaidStatus === 402 &&
      httpX402Result?.paidStatus === 200 &&
      Boolean(httpX402Result?.settle?.transaction),
    `mode=${httpX402Result?.mode} tx=${httpX402Result?.settle?.transaction}`,
  );
  expect(
    'HTTP replay of settled PAYMENT-SIGNATURE header rejected by facilitator/vault',
    httpX402Result?.replayStatus !== 200,
    `replayStatus=${httpX402Result?.replayStatus}`,
  );

  // Re-confirm zeroBalanceAgent STILL does not exist on Horizon (0 XLM, 0 USDC spent from hot key!)
  let stillZeroAfterPay = false;
  try {
    await horizon.loadAccount(zeroBalanceAgent.publicKey());
  } catch (e) {
    stillZeroAfterPay = (e?.response?.status === 404 || /Not Found/i.test(String(e)));
  }
  expect('zeroBalanceAgent hot key STILL has 0 XLM / 0 USDC after live HTTP x402 settlement', stillZeroAfterPay);

  const finalUsdcState = await readContractState(usdcVaultId, agent.publicKey());
  expect('USDC vault balance debited cleanly from 1.00 to 0.99 USDC', finalUsdcState.balanceXLM === 0.99, `usdcBalance=${finalUsdcState.balanceXLM}`);

  // Confirm Horizon indexing of all landmark transactions
  await Promise.all([
    waitForHorizonTx(mandate.txHash),
    waitForHorizonTx(keptSpend.txHash),
    waitForHorizonTx(merchRefund.txHash),
    waitForHorizonTx(ownerCancel.txHash),
    waitForHorizonTx(x402SettleHash),
    waitForHorizonTx(httpX402Result.settle.transaction),
  ]);
  expect('Horizon indexed all 6 landmark XLM & HTTP-USDC transactions', true);

  const evidence = {
    schema: 'agentpay-guard/evidence-v64-flagship@1',
    recordedAt: new Date().toISOString(),
    network: 'Test SDF Network ; September 2015',
    rpcUrl: 'https://soroban-testnet.stellar.org',
    horizonUrl: 'https://horizon-testnet.stellar.org',
    wasm: {
      sha256: wasmSha256,
      bytes: wasm.length,
      onChainVerified: true,
      features: [
        'persistent-storage',
        'automatic-ttl-extension',
        'cancel_invoice',
        'refund_invoice',
        'CustomAccountInterface::__check_auth',
        'saturating-remaining-today',
      ],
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
        cancelled: false,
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
      cancelled: {
        invoiceId: cancelTargetInv.invoiceId,
        registerTxHash: cancelTargetInv.txHash,
        cancelTxHash: ownerCancel.txHash,
        cancelledBy: owner.publicKey(),
        amountXLM: 1.5,
        cancelled: true,
        strangerCancelSimulation: 'Error(Contract, #27) UnauthorizedCancel',
        doubleCancelSimulation: 'Error(Contract, #26) InvoiceCancelled',
        spendAfterCancelSimulation: 'Error(Contract, #26) InvoiceCancelled',
        x402AfterCancelSimulation: 'Error(Contract, #26) InvoiceCancelled',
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
    httpX402UsdcVault: {
      contractId: usdcVaultId,
      explorerUrl: `${EXPLORER_CONTRACT}${usdcVaultId}`,
      tokenSac: USDC_SAC,
      issuer: USDC_ISSUER,
      sdexSwapTxHash: swapRes.hash,
      setAgentSignerTxHash: setUsdcSigner.txHash,
      depositTxHash: depositUsdc.txHash,
      mandateId: usdcMandate.mandateId,
      mandateTxHash: usdcMandate.txHash,
      zeroBalanceAgentPublicKey: zeroBalanceAgent.publicKey(),
      zeroBalanceAgentEd25519Hex: zeroBalanceAgent.rawPublicKey().toString('hex'),
      zeroBalanceConfirmedBeforeAndAfter: true,
      invoiceId: httpX402Result.invoiceId,
      registerInvoiceTxHash: httpX402Result.registerTxHash,
      facilitatorMode: httpX402Result.mode,
      facilitatorUrl: httpX402Result.mode === 'hosted_x402_org' ? HOSTED_FACILITATOR_URL : 'local-@x402/stellar-exact-facilitator',
      ...(httpX402Result.hostedAttemptNote ? { hostedAttemptNote: httpX402Result.hostedAttemptNote } : {}),
      unpaidHttpStatus: httpX402Result.unpaidStatus,
      paidHttpStatus: httpX402Result.paidStatus,
      replayHttpStatus: httpX402Result.replayStatus,
      settleTxHash: httpX402Result.settle.transaction,
      settlePayer: httpX402Result.settle.payer || usdcVaultId,
      amountUSDC: 0.01,
      initialBalanceUSDC: 1.0,
      finalBalanceUSDC: finalUsdcState.balanceXLM,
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
      registerCancelInvoice: cancelTargetInv.txHash,
      ownerCancelInvoice: ownerCancel.txHash,
      registerX402Invoice: x402Inv.txHash,
      x402SmartAccountTransfer: x402SettleHash,
      usdcSdexSwap: swapRes.hash,
      createUsdcVault: createUsdcVault.txHash,
      deposit1USDC: depositUsdc.txHash,
      registerUsdcMandate: usdcMandate.txHash,
      registerUsdcInvoice: httpX402Result.registerTxHash,
      httpX402UsdcSmartAccountSettle: httpX402Result.settle.transaction,
    },
    elapsedMs: Date.now() - started,
    checksPassed: checks.filter((c) => c.pass).length,
    checksTotal: checks.length,
    checks,
  };

  const outPath = path.resolve(process.cwd(), 'docs/evidence-v64-flagship.json');
  fs.writeFileSync(outPath, JSON.stringify(evidence, null, 2) + '\n', 'utf8');
  console.log(`\nWrote unified v6.4 flagship + HTTP x402 USDC evidence (${evidence.checksPassed}/${evidence.checksTotal} checks) to ${outPath}`);
} finally {
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
}
