// End-to-end live Stellar Testnet verification for Dual-Protocol MPP (`draft-stellar-charge-00`)
// Smart-Account Vault settlement (`WWW-Authenticate: Payment` -> `Authorization: Payment` -> `HTTP 200` + `Payment-Receipt`)
// with a **0 XLM** AI agent Ed25519 signer (never funded on Horizon!).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as sdk from '@stellar/stellar-sdk';
import { computePurchaseCommitment } from '../sdk/purchase-commitment.mjs';
import {
  createVaultMppCredential,
  payMppFromVault,
  startLocalMppChargeServer,
} from '../x402/vault-mpp.mjs';
import { deserializeMppChallenge } from '../sdk/mpp-wire.mjs';

const EXPECTED_WASM_SHA256 = '11843f097042ea78de56fba3d76a2b0386a3bdf4687e67fa37636184c0712aba';
const TESTNET_RPC = 'https://soroban-testnet.stellar.org';
const TESTNET_HORIZON = 'https://horizon-testnet.stellar.org';
const TESTNET_NATIVE_SAC = sdk.Asset.native().contractId(sdk.Networks.TESTNET);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const val = (v, type) => sdk.nativeToScVal(v, { type });
const addr = (a) => val(a, 'address');
const i128 = (n) => val(BigInt(n), 'i128');
const u32 = (n) => val(Number(n), 'u32');
const u64 = (n) => val(BigInt(n), 'u64');
const bytes = (hex) => val(Buffer.from(hex, 'hex'), 'bytes');

async function fundFriendbot(publicKey) {
  const res = await fetch(`https://friendbot.stellar.org/?addr=${publicKey}`, {
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Friendbot HTTP ${res.status} for ${publicKey}`);
}

async function submitSoroban(server, kp, op) {
  const acc = await server.getAccount(kp.publicKey());
  const tx = new sdk.TransactionBuilder(acc, {
    fee: '100000',
    networkPassphrase: sdk.Networks.TESTNET,
  }).addOperation(op).setTimeout(120).build();
  const sim = await server.simulateTransaction(tx);
  if (sdk.rpc.Api.isSimulationError(sim)) {
    throw new Error(`Simulation failed: ${String(sim.error).split('\n', 1)[0]}`);
  }
  const assembled = sdk.rpc.assembleTransaction(tx, sim).build();
  assembled.sign(kp);
  const hash = Buffer.from(assembled.hash()).toString('hex');
  const sent = await server.sendTransaction(assembled);
  if (sent.status === 'ERROR') throw new Error(`sendTransaction ERROR for ${hash}`);
  let status = await server.getTransaction(hash);
  for (let i = 0; i < 30 && status.status === 'NOT_FOUND'; i++) {
    await sleep(1500);
    status = await server.getTransaction(hash);
  }
  if (status.status !== 'SUCCESS') throw new Error(`Tx ${hash} ended with ${status.status}`);
  return { hash, returnValue: status.returnValue, ledger: status.ledger };
}

export async function runLiveMppTestnetProof() {
  const server = new sdk.rpc.Server(TESTNET_RPC);
  const owner = sdk.Keypair.random();
  const merchant = sdk.Keypair.random();
  const feeSponsor = sdk.Keypair.random();
  // CRITICAL: `zeroBalanceAgent` is NEVER funded via Friendbot -> 404 on Horizon before AND after!
  const zeroBalanceAgent = sdk.Keypair.random();

  await Promise.all([
    fundFriendbot(owner.publicKey()),
    fundFriendbot(merchant.publicKey()),
    fundFriendbot(feeSponsor.publicKey()),
  ]);

  const agentBefore = await fetch(`${TESTNET_HORIZON}/accounts/${zeroBalanceAgent.publicKey()}`);
  if (agentBefore.status !== 404) throw new Error('Expected zero-balance agent to be 404 on Horizon');

  // Deploy Vault from pinned 28,638-byte WASM hash already on Testnet
  const deployRes = await submitSoroban(server, owner, sdk.Operation.createCustomContract({
    address: sdk.Address.fromString(owner.publicKey()),
    wasmHash: Buffer.from(EXPECTED_WASM_SHA256, 'hex'),
    salt: crypto.randomBytes(32),
    constructorArgs: [
      addr(owner.publicKey()),
      addr(zeroBalanceAgent.publicKey()),
      addr(TESTNET_NATIVE_SAC),
      i128(30_000_000n),
      i128(100_000_000n),
      val(true, 'bool'),
    ],
  }));
  const vaultId = sdk.scValToNative(deployRes.returnValue);
  const vault = new sdk.Contract(vaultId);

  const allowTx = await submitSoroban(server, owner, vault.call('add_merchant_with_cap', addr(merchant.publicKey()), i128(50_000_000n)));
  const signerTx = await submitSoroban(server, owner, vault.call('set_agent_signer', val(zeroBalanceAgent.rawPublicKey(), 'bytes')));
  const depositTx = await submitSoroban(server, owner, vault.call('deposit', addr(owner.publicKey()), i128(50_000_000n)));

  const latest = await server.getLatestLedger();
  // ~58 days ahead (~February 2027) so judges can inspect live on-chain mandate well past January 2027 judging!
  const expiryLedger = latest.sequence + 1_000_000;

  const mppServer = await startLocalMppChargeServer({
    feePayerSecret: feeSponsor.secret(),
    recipient: merchant.publicKey(),
    currency: TESTNET_NATIVE_SAC,
    amountStroops: '15000000', // 1.5 XLM
    network: 'stellar:testnet',
    rpcUrl: TESTNET_RPC,
  });

  try {
    const parsedUrl = new URL(mppServer.url);
    const descriptor = {
      version: 2,
      network: 'stellar:testnet',
      asset: TESTNET_NATIVE_SAC,
      merchant: merchant.publicKey(),
      method: 'GET',
      origin: parsedUrl.origin,
      path: parsedUrl.pathname,
      query: '',
      sku: 'mpp-dual-protocol-signal',
      bodyHash: '',
      amountBoundStroops: '30000000',
      expiryLedger: String(expiryLedger),
    };
    const commitmentHash = computePurchaseCommitment(descriptor);

    const mandateRes = await submitSoroban(
      server,
      owner,
      vault.call('register_mandate', addr(merchant.publicKey()), bytes(commitmentHash), i128(50_000_000n), u32(expiryLedger), u64(20261217)),
    );
    const mandateId = Buffer.from(sdk.scValToNative(mandateRes.returnValue)).toString('hex');

    const invoiceRes = await submitSoroban(
      server,
      merchant,
      vault.call('register_invoice', addr(merchant.publicKey()), i128(15_000_000n), bytes(commitmentHash), u32(expiryLedger), u64(1), bytes(mandateId)),
    );
    const invoiceId = Buffer.from(sdk.scValToNative(invoiceRes.returnValue)).toString('hex');

    // 1. Pre-sign MandateMismatch check: actual URL `?tier=pro` against approved commitment must block BEFORE signing!
    let tamperBlocked = false;
    try {
      await payMppFromVault({
        url: `${mppServer.url}?tier=pro`,
        vaultContractId: vaultId,
        agentSecret: zeroBalanceAgent.secret(),
        invoiceId,
        rpcUrl: TESTNET_RPC,
        commitment: descriptor,
        approvedCommitmentHash: commitmentHash,
      });
    } catch (err) {
      tamperBlocked = /MandateMismatch/i.test(err.message);
    }
    if (!tamperBlocked) throw new Error('Expected tampered ?tier=pro URL MPP call to be blocked before signing');

    // 2. Capture exact challenge header so we can also test exact challenge-ID replay after settlement!
    const challengeRes = await fetch(mppServer.url);
    const firstChallenge = deserializeMppChallenge(challengeRes.headers.get('www-authenticate'));
    const { authorizationHeader: firstAuthHeader } = await createVaultMppCredential({
      challenge: firstChallenge,
      vaultContractId: vaultId,
      agentSecret: zeroBalanceAgent.secret(),
      invoiceId,
      rpcUrl: TESTNET_RPC,
    });

    // 3. Real on-chain MPP HTTP 402 -> WWW-Authenticate: Payment -> Authorization: Payment -> 200 OK + Payment-Receipt!
    const settled = await payMppFromVault({
      url: mppServer.url,
      vaultContractId: vaultId,
      agentSecret: zeroBalanceAgent.secret(),
      invoiceId,
      rpcUrl: TESTNET_RPC,
      maxAmountAtomic: '30000000',
      expectedPayTo: merchant.publicKey(),
      expectedAsset: TESTNET_NATIVE_SAC,
      expectedNetwork: 'stellar:testnet',
      commitment: descriptor,
      approvedCommitmentHash: commitmentHash,
    });
    if (settled.status !== 200 || !/^[0-9a-f]{64}$/.test(settled.txHash ?? '')) {
      throw new Error(`MPP settlement failed: HTTP ${settled.status} ${JSON.stringify(settled.body)}`);
    }

    // 4. Verify Horizon settlement metadata directly
    const horizonSettlementRes = await fetch(`${TESTNET_HORIZON}/transactions/${settled.txHash}`);
    if (!horizonSettlementRes.ok) throw new Error(`Horizon HTTP ${horizonSettlementRes.status} for ${settled.txHash}`);
    const horizonSettlement = await horizonSettlementRes.json();
    if (horizonSettlement.successful !== true) throw new Error('Horizon reported MPP settlement unsuccessful');

    // 5. Verify zero-balance agent STILL has 0 XLM (404 on Horizon) after settlement!
    const agentAfter = await fetch(`${TESTNET_HORIZON}/accounts/${zeroBalanceAgent.publicKey()}`);
    if (agentAfter.status !== 404) throw new Error('Zero-balance agent unexpectedly funded after MPP settlement');

    // 6. Verify replay of consumed invoice under a FRESH challenge fails on-chain enforce simulation (`verification_failed` / `#10` InvoiceAlreadyUsed)
    const replayInvoice = await payMppFromVault({
      url: mppServer.url,
      vaultContractId: vaultId,
      agentSecret: zeroBalanceAgent.secret(),
      invoiceId,
      rpcUrl: TESTNET_RPC,
      commitment: descriptor,
      approvedCommitmentHash: commitmentHash,
    });
    if (replayInvoice.status !== 402 || replayInvoice.body?.reasonCode !== 'verification_failed') {
      throw new Error(`Expected HTTP 402 verification_failed on consumed-invoice MPP replay, got ${replayInvoice.status} ${JSON.stringify(replayInvoice.body)}`);
    }

    // 7. Verify replay of an unused pre-signed credential on the now-consumed invoice also returns HTTP 402 with fresh WWW-Authenticate
    const dupCredRes = await fetch(mppServer.url, { headers: { Authorization: firstAuthHeader } });
    const dupCredBody = await dupCredRes.json();
    if (dupCredRes.status !== 402 || !dupCredRes.headers.get('www-authenticate')) {
      throw new Error(`Expected HTTP 402 + fresh WWW-Authenticate on replayed credential, got ${dupCredRes.status}`);
    }

    const evidence = {
      schema: 'agentpay-guard/evidence-v66-mpp@1',
      protocol: 'MPP (draft-httpauth-payment / draft-stellar-charge-00)',
      recordedAt: new Date().toISOString(),
      network: 'stellar:testnet',
      wasmSha256: EXPECTED_WASM_SHA256,
      vaultContractId: vaultId,
      tokenSac: TESTNET_NATIVE_SAC,
      amountStroops: '15000000',
      zeroBalanceAgentPublicKey: zeroBalanceAgent.publicKey(),
      agentHorizonStatusBefore: 404,
      agentHorizonStatusAfter: 404,
      merchantPublicKey: merchant.publicKey(),
      feeSponsorPublicKey: feeSponsor.publicKey(),
      mandateId,
      mandateExpiryLedger: expiryLedger,
      commitmentHash,
      invoiceId,
      settlementLedger: horizonSettlement.ledger ?? null,
      settlementHorizonClosedAt: horizonSettlement.created_at ?? null,
      tamperedQueryPreSignBlocked: true,
      replayedInvoiceStatus: replayInvoice.status,
      replayedInvoiceReasonCode: replayInvoice.body?.reasonCode ?? null,
      replayedCredentialFreshChallengeIssued: Boolean(dupCredRes.headers.get('www-authenticate') && dupCredBody?.status === 402),
      mppReceipt: settled.receipt,
      transactions: {
        deployVault: deployRes.hash,
        allowMerchant: allowTx.hash,
        registerAgentSigner: signerTx.hash,
        depositVault: depositTx.hash,
        registerMandate: mandateRes.hash,
        registerInvoice: invoiceRes.hash,
        mppSponsoredSettlement: settled.txHash,
      },
      explorerUrls: {
        vault: `https://stellar.expert/explorer/testnet/contract/${vaultId}`,
        mppSettlementTx: `https://stellar.expert/explorer/testnet/tx/${settled.txHash}`,
      },
    };

    const outPath = path.resolve(process.cwd(), 'docs/evidence-v66-mpp.json');
    fs.writeFileSync(outPath, JSON.stringify(evidence, null, 2) + '\n');
    return evidence;
  } finally {
    await mppServer.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runLiveMppTestnetProof()
    .then((ev) => console.log(JSON.stringify(ev, null, 2)))
    .catch((err) => {
      console.error(err.stack || err);
      process.exitCode = 1;
    });
}
