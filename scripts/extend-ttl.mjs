// Extend the Soroban state TTL of all deployed AgentPay Guard Testnet vaults AND their
// persistent Mandate / Invoice / Refunded records and any live token balances.
//
// Why a script in addition to contract TTL bumps: Soroban TTL extension is
// permissionless — ANY funded Testnet account (including a disposable Friendbot key
// if `.env` is absent) may pay rent to extend entries via `Operation.extendFootprintTtl`,
// without needing the Vault owner's secret key or redeploying anything.
//
// Compatible with `@stellar/stellar-sdk@17.5.0` (`ContractDataDurability.persistent` enum value).
// Preview: `npm run extend-ttl -- --dry-run [<contractId> ...]`
// Submit: `npm run extend-ttl [-- <contractId> ...]`

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as StellarSdk from '@stellar/stellar-sdk';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TESTNET_RPC = process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org';
// ~72 days at ~5s/ledger (within maxEntryTtl = 3,110,400)
const EXTEND_TO_LEDGERS = Number(process.env.APG_EXTEND_TO_LEDGERS || 1_250_000);

const xdrField = (obj, k) => (typeof obj?.[k] === 'function' ? obj[k]() : obj?.[k]);
const persistentDurability = () => (
  typeof StellarSdk.xdr.ContractDataDurability.persistent === 'function'
    ? StellarSdk.xdr.ContractDataDurability.persistent()
    : StellarSdk.xdr.ContractDataDurability.persistent
);

function buildTupleDataKey(contractId, variantSymbol, id) {
  return StellarSdk.xdr.LedgerKey.contractData(
    new StellarSdk.xdr.LedgerKeyContractData({
      contract: StellarSdk.Address.fromString(contractId).toScAddress(),
      key: StellarSdk.xdr.ScVal.scvVec([
        StellarSdk.xdr.ScVal.scvSymbol(variantSymbol),
        variantSymbol === 'Balance'
          ? StellarSdk.Address.fromString(id).toScVal()
          : StellarSdk.xdr.ScVal.scvBytes(Buffer.from(id, 'hex')),
      ]),
      durability: persistentDurability(),
    }),
  );
}

function buildInstanceAndCodeKeys(contractId, wasmHash) {
  const instanceKey = new StellarSdk.Contract(contractId).getFootprint();
  const codeKey = StellarSdk.xdr.LedgerKey.contractCode(
    new StellarSdk.xdr.LedgerKeyContractCode({ hash: Buffer.from(wasmHash, 'hex') }),
  );
  return [instanceKey, codeKey];
}

function readJsonIfExists(relPath) {
  const full = path.resolve(REPO_ROOT, relPath);
  if (!fs.existsSync(full)) return null;
  try {
    return JSON.parse(fs.readFileSync(full, 'utf8'));
  } catch {
    return null;
  }
}

export function discoverEvidenceTargets() {
  const byId = new Map();
  const addTarget = (label, contractId, wasmHash, extraKeys = [], tokenSac) => {
    if (!contractId || !wasmHash) return;
    if (tokenSac) {
      extraKeys.push({ label: 'Balance(vault)', key: buildTupleDataKey(tokenSac, 'Balance', contractId), optional: true });
    }
    const existing = byId.get(contractId);
    if (existing) {
      existing.extraKeys.push(...extraKeys);
      return;
    }
    byId.set(contractId, { label, contractId, wasmHash, extraKeys: [...extraKeys] });
  };

  for (const depFile of ['deployment.json', 'deployment-usdc.json']) {
    const d = readJsonIfExists(depFile);
    if (d?.contractId && d?.wasmHash) {
      const extras = [];
      // Legacy v5 deployments stored `DataKey::Mandate` inside `ContractInstance` storage
      // (covered by `instanceKey`); v6+ vaults store mandates in persistent tuple keys.
      const usesPersistentMandates = d.version == null || Number(d.version) >= 6;
      if (usesPersistentMandates && /^[0-9a-f]{64}$/i.test(d.demoMandate?.mandateId ?? '')) {
        extras.push({ label: 'Mandate(demo)', key: buildTupleDataKey(d.contractId, 'Mandate', d.demoMandate.mandateId) });
      }
      addTarget(depFile, d.contractId, d.wasmHash, extras, d.tokenSac || d.nativeSac);
    }
  }

  const flagship = readJsonIfExists('docs/evidence-v64-flagship.json');
  if (flagship?.wasm?.sha256) {
    const wasmHash = flagship.wasm.sha256;
    if (flagship.vault?.contractId) {
      const cid = flagship.vault.contractId;
      const extras = [];
      if (flagship.mandate?.mandateId) {
        extras.push({ label: 'Mandate(flagship)', key: buildTupleDataKey(cid, 'Mandate', flagship.mandate.mandateId) });
      }
      for (const [name, inv] of Object.entries(flagship.invoices || {})) {
        if (inv?.invoiceId) {
          extras.push({ label: `Invoice(${name})`, key: buildTupleDataKey(cid, 'Invoice', inv.invoiceId) });
        }
        if (inv?.refunded && inv?.invoiceId) {
          extras.push({ label: `Refunded(${name})`, key: buildTupleDataKey(cid, 'Refunded', inv.invoiceId) });
        }
      }
      addTarget('evidence-v64-xlm', cid, wasmHash, extras, flagship.vault.token);
    }
    if (flagship.httpX402UsdcVault?.contractId) {
      const cid = flagship.httpX402UsdcVault.contractId;
      const extras = [];
      if (flagship.httpX402UsdcVault.mandateId) {
        extras.push({ label: 'Mandate(usdc)', key: buildTupleDataKey(cid, 'Mandate', flagship.httpX402UsdcVault.mandateId) });
      }
      if (flagship.httpX402UsdcVault.invoiceId) {
        extras.push({ label: 'Invoice(usdc)', key: buildTupleDataKey(cid, 'Invoice', flagship.httpX402UsdcVault.invoiceId) });
      }
      addTarget('evidence-v64-usdc', cid, wasmHash, extras, flagship.httpX402UsdcVault.tokenSac);
    }
  }

  const mpp = readJsonIfExists('docs/evidence-v66-mpp.json');
  if (mpp?.vaultContractId && mpp?.wasmSha256) {
    const cid = mpp.vaultContractId;
    const extras = [];
    if (mpp.mandateId) {
      extras.push({ label: 'Mandate(mpp)', key: buildTupleDataKey(cid, 'Mandate', mpp.mandateId) });
    }
    if (mpp.invoiceId) {
      extras.push({ label: 'Invoice(mpp)', key: buildTupleDataKey(cid, 'Invoice', mpp.invoiceId) });
    }
    addTarget('evidence-v66-mpp', cid, mpp.wasmSha256, extras, mpp.tokenSac);
  }

  const pq = readJsonIfExists('docs/evidence-v66-pq.json');
  if (pq?.contracts?.pqOwnerContractId && pq?.wasm?.pqOwnerAccount?.sha256) {
    addTarget('evidence-v66-pq-owner', pq.contracts.pqOwnerContractId, pq.wasm.pqOwnerAccount.sha256, []);
  }
  if (pq?.contracts?.vaultContractId && pq?.wasm?.allowanceGuard?.sha256) {
    const cid = pq.contracts.vaultContractId;
    const extras = [];
    if (pq.mandateAndSpend?.mandateId) {
      extras.push({ label: 'Mandate(pq)', key: buildTupleDataKey(cid, 'Mandate', pq.mandateAndSpend.mandateId) });
    }
    if (pq.mandateAndSpend?.invoiceId) {
      extras.push({ label: 'Invoice(pq)', key: buildTupleDataKey(cid, 'Invoice', pq.mandateAndSpend.invoiceId) });
    }
    addTarget('evidence-v66-pq-vault', cid, pq.wasm.allowanceGuard.sha256, extras, pq.contracts.tokenSac);
  }

  return [...byId.values()];
}

async function resolveCliTarget(rpc, contractId) {
  const known = discoverEvidenceTargets().find((t) => t.contractId === contractId);
  if (known) return known;
  const instanceKey = new StellarSdk.Contract(contractId).getFootprint();
  const res = await rpc.getLedgerEntries(instanceKey);
  const entryVal = res.entries?.[0]?.val;
  const data = xdrField(entryVal, 'contractData');
  const scVal = xdrField(data, 'val');
  const instance = xdrField(scVal, 'instance');
  const executable = xdrField(instance, 'executable');
  const wasmRaw = xdrField(executable, 'wasmHash');
  const wasmBytes = wasmRaw instanceof Uint8Array ? wasmRaw : (wasmRaw?.value instanceof Uint8Array ? wasmRaw.value : (typeof wasmRaw?.toXDR === 'function' ? wasmRaw.toXDR() : wasmRaw));
  const wasmHash = wasmBytes ? Buffer.from(wasmBytes).toString('hex') : null;
  if (!wasmHash) {
    throw new Error(`Contract ${contractId} not found on RPC (or archived — run stellar contract restore first)`);
  }
  return { label: 'cli', contractId, wasmHash, extraKeys: [] };
}

async function resolveRentPayer(rpc) {
  const envPath = path.resolve(REPO_ROOT, '.env');
  if (fs.existsSync(envPath)) {
    const text = fs.readFileSync(envPath, 'utf8');
    const sec = text.match(/^(?:AGENT_SECRET|FACILITATOR_SECRET|OWNER_SECRET)=(S[A-Z2-7]{55})\s*$/m)?.[1];
    if (sec) {
      const kp = StellarSdk.Keypair.fromSecret(sec);
      try {
        await rpc.getAccount(kp.publicKey());
        return kp;
      } catch { /* fall through to Friendbot rent payer */ }
    }
  }
  const ephemeral = StellarSdk.Keypair.random();
  const res = await fetch(`https://friendbot.stellar.org/?addr=${ephemeral.publicKey()}`, {
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Friendbot HTTP ${res.status} funding TTL rent payer`);
  return ephemeral;
}

function dedupeNamedKeys(namedKeys) {
  const seen = new Set();
  const out = [];
  for (const item of namedKeys) {
    const b64 = item.key.toXDR('base64');
    if (seen.has(b64)) continue;
    seen.add(b64);
    out.push({ ...item, b64 });
  }
  return out;
}

async function inspectTtls(rpc, namedKeys) {
  const res = await rpc.getLedgerEntries(...namedKeys.map((k) => k.key));
  const latest = res.latestLedger;
  const byB64 = new Map((res.entries || []).map((e) => [e.key.toXDR('base64'), e]));
  return namedKeys.map((item) => {
    const entry = byB64.get(item.b64);
    const liveUntil = entry?.liveUntilLedgerSeq ?? null;
    return {
      label: item.label,
      present: Boolean(entry),
      liveUntilLedgerSeq: liveUntil,
      ledgersLeft: liveUntil ? liveUntil - latest : null,
    };
  });
}

async function extendTarget(rpc, signer, target) {
  const [instanceKey, codeKey] = buildInstanceAndCodeKeys(target.contractId, target.wasmHash);
  const allNamed = dedupeNamedKeys([
    { label: 'instance', key: instanceKey },
    { label: 'wasmCode', key: codeKey },
    ...target.extraKeys,
  ]);
  const before = await inspectTtls(rpc, allNamed);
  const missingBefore = before.filter((item, i) => !item.present && !allNamed[i].optional).map((item) => item.label);
  if (missingBefore.length > 0) {
    throw new Error(
      `extend-ttl aborted for ${target.label} (${target.contractId}): missing expected ledger entries [${missingBefore.join(', ')}]`,
    );
  }
  const liveNamed = allNamed.filter((_, i) => before[i].present);
  console.log(`\n${target.label}: ${target.contractId}`);
  console.log(`  before (${liveNamed.length}/${allNamed.length} live): ${JSON.stringify(before)}`);
  if (!signer) {
    const wouldExtend = liveNamed.map((item) => item.label);
    console.log(`  Would extend to ${EXTEND_TO_LEDGERS} ledgers: ${wouldExtend.join(', ')}`);
    return { contractId: target.contractId, before, wouldExtend };
  }

  const account = await rpc.getAccount(signer.publicKey());
  const sorobanData = new StellarSdk.SorobanDataBuilder().setReadOnly(liveNamed.map((k) => k.key)).build();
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
  const txHash = Buffer.from(prepared.hash()).toString('hex');
  const sent = await rpc.sendTransaction(prepared);
  if (sent.status === 'ERROR') {
    throw new Error(`extend-ttl send failed for ${target.contractId}: ${txHash}`);
  }
  let result = await rpc.getTransaction(txHash);
  for (let i = 0; i < 30 && result.status === 'NOT_FOUND'; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    result = await rpc.getTransaction(txHash);
  }
  if (result.status !== 'SUCCESS') throw new Error(`extend-ttl tx ${result.status} (${txHash})`);

  const after = await inspectTtls(rpc, liveNamed);
  const latestRes = await rpc.getLatestLedger();
  const minRequiredLiveUntil = latestRes.sequence + EXTEND_TO_LEDGERS - 200;
  const underThreshold = after.filter(
    (item) => !item.present || (item.liveUntilLedgerSeq ?? 0) < minRequiredLiveUntil,
  );
  if (underThreshold.length > 0) {
    throw new Error(
      `extend-ttl post-verification failed for ${target.label} (${target.contractId}): entries below target liveUntilLedgerSeq>=${minRequiredLiveUntil}: ${JSON.stringify(underThreshold)}`,
    );
  }
  console.log(`  extended (+${EXTEND_TO_LEDGERS} ledgers): tx ${txHash}`);
  console.log(`  after:  ${JSON.stringify(after)}`);
  return { contractId: target.contractId, txHash, after };
}

export async function runExtendTtl(args = [], rpc = new StellarSdk.rpc.Server(TESTNET_RPC)) {
  const dryRun = args.includes('--dry-run');
  const cliIds = args.filter((arg) => arg !== '--dry-run');
  const targets = cliIds.length
    ? await Promise.all(cliIds.map((id) => resolveCliTarget(rpc, id)))
    : discoverEvidenceTargets();
  if (!targets.length) {
    throw new Error('No deployment or evidence targets found to extend.');
  }
  const signer = dryRun ? null : await resolveRentPayer(rpc);
  const out = [];
  for (const target of targets) {
    out.push(await extendTarget(rpc, signer, target));
  }
  console.log(dryRun ? '\nDry run complete. No transactions sent.' : '\nTTL extension complete.');
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runExtendTtl(process.argv.slice(2)).catch((err) => {
    console.error(err.stack || err);
    process.exitCode = 1;
  });
}
