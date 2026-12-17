// Extend the Soroban state TTL of the deployed allowance-guard vaults so
// an idle vault is not archived (archived instance storage makes
// spend/withdraw fail until restored).
//
// Why a script in addition to contract TTL bumps: Soroban TTL extension is
// permissionless — anyone may pay rent to extend entries via the
// ExtendFootprintTtl host operation, no owner key or redeploy needed.
// Extending ContractInstance + ContractCode keeps vault configuration, caps,
// allowlists, and bytecode live; individual Mandate, Invoice, and Refunded
// records live in separate Persistent entries that are extended automatically
// on contract writes or via AllowanceGuard::bump_ttl(mandate_id, invoice_id).
//
// Run: npm run extend-ttl [-- <contractId> ...]
// Defaults to the XLM vault (deployment.json) and USDC vault
// (deployment-usdc.json). Signs with the agent wallet (any funded testnet
// account may pay the rent); the owner secret is not needed.
import fs from 'node:fs';
import path from 'node:path';
import * as StellarSdk from '@stellar/stellar-sdk';
import { loadWallets } from '../src/stellar.mjs';
import { rpc } from '../src/contract.mjs';

const EXTEND_TO_LEDGERS = 518_400; // ~30 days at ~5s/ledger

function defaultTargets() {
  const targets = [];
  for (const f of ['deployment.json', 'deployment-usdc.json']) {
    try {
      const d = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), f), 'utf8'));
      if (d.contractId && d.wasmHash) targets.push({ label: f, contractId: d.contractId, wasmHash: d.wasmHash });
    } catch { /* file absent: skip */ }
  }
  return targets;
}

function ledgerKeys({ contractId, wasmHash }) {
  const instanceKey = StellarSdk.xdr.LedgerKey.contractData(
    new StellarSdk.xdr.LedgerKeyContractData({
      contract: StellarSdk.Address.fromString(contractId).toScAddress(),
      key: StellarSdk.xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: StellarSdk.xdr.ContractDataDurability.persistent(),
    }),
  );
  const codeKey = StellarSdk.xdr.LedgerKey.contractCode(
    new StellarSdk.xdr.LedgerKeyContractCode({ hash: Buffer.from(wasmHash, 'hex') }),
  );
  return [instanceKey, codeKey];
}

async function liveUntil(keys) {
  const res = await rpc.getLedgerEntries(...keys);
  const latest = res.latestLedger;
  return res.entries.map((e) => ({
    liveUntilLedgerSeq: e.liveUntilLedgerSeq ?? null,
    ledgersLeft: e.liveUntilLedgerSeq ? e.liveUntilLedgerSeq - latest : null,
  }));
}

async function extendOne(signer, target) {
  const keys = ledgerKeys(target);
  const before = await liveUntil(keys);
  console.log(`${target.label}: ${target.contractId}`);
  console.log(`  before: instance ${JSON.stringify(before[0])}, code ${JSON.stringify(before[1])}`);

  const account = await rpc.getAccount(signer.publicKey());
  const sorobanData = new StellarSdk.SorobanDataBuilder().setReadOnly(keys).build();
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: '1000000',
    networkPassphrase: StellarSdk.Networks.TESTNET,
  })
    .addOperation(StellarSdk.Operation.extendFootprintTtl({ extendTo: EXTEND_TO_LEDGERS }))
    .setSorobanData(sorobanData)
    .setTimeout(120)
    .build();
  const sim = await rpc.simulateTransaction(tx);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    throw new Error(`extend-ttl simulation failed for ${target.contractId}: ${sim.error}`);
  }
  const prepared = StellarSdk.rpc.assembleTransaction(tx, sim).build();
  prepared.sign(signer);
  const sent = await rpc.sendTransaction(prepared);
  if (sent.status === 'ERROR') {
    throw new Error(`extend-ttl send failed: ${JSON.stringify(sent.errorResult || sent)}`);
  }
  let result = await rpc.getTransaction(sent.hash);
  for (let i = 0; i < 30 && result.status === 'NOT_FOUND'; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    result = await rpc.getTransaction(sent.hash);
  }
  if (result.status !== 'SUCCESS') throw new Error(`extend-ttl tx ${result.status} ${sent.hash}`);
  const after = await liveUntil(keys);
  console.log(`  extended: tx ${sent.hash}`);
  console.log(`  after:  instance ${JSON.stringify(after[0])}, code ${JSON.stringify(after[1])}`);
  return sent.hash;
}

async function resolveTarget(contractId) {
  const known = defaultTargets().find((t) => t.contractId === contractId);
  if (known) return known;
  // Look up the executable wasm hash directly from the contract instance on Soroban RPC
  const instanceKey = StellarSdk.xdr.LedgerKey.contractData(
    new StellarSdk.xdr.LedgerKeyContractData({
      contract: StellarSdk.Address.fromString(contractId).toScAddress(),
      key: StellarSdk.xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: StellarSdk.xdr.ContractDataDurability.persistent(),
    }),
  );
  const res = await rpc.getLedgerEntries(instanceKey);
  const wasmHash = res.entries?.[0]?.val
    ?.contractData()
    ?.val()
    ?.instance()
    ?.executable()
    ?.wasmHash()
    ?.toString('hex');
  if (!wasmHash) {
    throw new Error(`contract ${contractId} not found on RPC (or already archived — use stellar contract restore first)`);
  }
  return { label: 'cli', contractId, wasmHash };
}

const cliIds = process.argv.slice(2);
const targets = cliIds.length
  ? await Promise.all(cliIds.map(resolveTarget))
  : defaultTargets();
if (!targets.length) {
  console.error('No deployment files found; nothing to extend.');
  process.exit(1);
}

const { agent } = await loadWallets(); // agent pays rent; owner secret not loaded
for (const target of targets) await extendOne(agent, target);
console.log('TTL extension done. Re-run monthly (or before a demo after long idle).');
