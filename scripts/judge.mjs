import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
import * as sdk from '@stellar/stellar-sdk';
import {
  cases, comparisonStatus, contractId, flagshipProofs, mandateExpiry, mandateId, merchant,
  runComparison, runSecurityDrills, verifyFlagshipCapabilities,
} from '../live/compare.mjs';
import { runChaosSuite } from '../live/chaos.mjs';
import { computePurchaseCommitment, verifyPurchaseCommitment } from '../sdk/purchase-commitment.mjs';
import { computeX402SigningDigest, decodeX402AuthProofScVal } from '../x402/vault-signer.mjs';
import { buildPilotReport, runTechnicalChecks } from './pilot-session.mjs';
import { validateEvidenceStructure, verifyOnChain } from './verify-onchain-evidence.mjs';
import { verifyPqEvidenceLiveOnChain, verifyPqEvidenceOffline } from './verify-pq-owner-testnet.mjs';
import { checkMainnetReadiness } from './verify-mainnet-readiness.mjs';

const VERSION = '6.6.0';
const WASM_BYTES = 28_638;
const EXPECTED_WASM_SHA256 = '11843f097042ea78de56fba3d76a2b0386a3bdf4687e67fa37636184c0712aba';
const WASM_SHA256 = EXPECTED_WASM_SHA256;
const EVIDENCE_CHECKS = 17;
const WEB_COMMAND = 'npm run live';
const WEB_URL = 'http://127.0.0.1:4021';
const PILOT_DISCLOSURE = '1 external developer has self-reported a pilot run (not independently verified)';
const USAGE = `Usage: node scripts/judge.mjs [--offline] [--json]

Default: verify 31 Cockpit checks (19 live Testnet + 12 offline Chaos), 17 on-chain evidence checks,
         CAP-0087 ML-DSA-65 Post-Quantum Owner offline (4 FIPS 204 vectors) & live Testnet checks (14 txs + 5 RPC drills),
         plus 18 live Stellar Public Mainnet Protocol 30 checks (Mainnet Vault CC3PEUCL…EBD2, 14 Mainnet txs, 6 persistent entries & TTLs).
--offline  Verify local commitments, recorded x402 Ed25519 + PQ ML-DSA-65 signatures, Mainnet commitment, pilot fixture and 12 Chaos scenarios.
--json     Write a single JSON scorecard. With npm, use npm run --silent judge -- --json.
Web Judge Cockpit: ${WEB_COMMAND}, then open ${WEB_URL}
`;

const readJson = async (relativePath) => JSON.parse(await readFile(new URL(relativePath, import.meta.url), 'utf8'));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const hex = (bytes) => Buffer.from(bytes).toString('hex');
const isLedger = (value) => Number.isSafeInteger(value) && value > 0 && value <= 0xffffffff;
const stage = (passed, total, details) => ({ status: passed === total ? 'pass' : 'fail', passed, total, details });
const skipped = (total, reason) => ({ status: 'skipped', passed: 0, total, reason });

async function check(run) {
  try {
    return await run();
  } catch (error) {
    return { ok: false, detail: error.message };
  }
}

function verifyCommitments(evidence, wasm) {
  assert.equal(wasm.length, WASM_BYTES);
  assert.equal(sha256(wasm), WASM_SHA256);
  assert.equal(evidence.wasm.bytes, WASM_BYTES);
  const structure = validateEvidenceStructure(evidence, WASM_SHA256);
  assert.ok(structure.ok, structure.errors.join('\n'));
  assert.equal(evidence.vault.contractId, contractId);
  assert.equal(evidence.vault.merchant, merchant);
  assert.equal(evidence.mandate.mandateId, mandateId);
  assert.equal(evidence.mandate.expiryLedger, mandateExpiry);
  assert.equal(evidence.httpX402UsdcVault.contractId, flagshipProofs.httpX402UsdcVaultId);

  const { descriptor } = evidence.mandate;
  const inputs = [descriptor, { ...descriptor, query: 'tier=pro' }, { ...descriptor, sku: descriptor.sku + '-pro' }];
  const hashes = inputs.map(computePurchaseCommitment);
  for (const [index, hash] of hashes.entries()) {
    const recorded = evidence.comparison.cases[index];
    assert.deepEqual({ name: recorded.name, hash, expected: recorded.verdict }, cases[index]);
    assert.equal(hash, recorded.hash);
  }
  return { ok: true, hashes, wasm: { sha256: WASM_SHA256, bytes: WASM_BYTES } };
}

async function verifyPilotFixture(evidence) {
  const started = performance.now();
  const { descriptor, approvedHash } = evidence.mandate;
  const results = await runTechnicalChecks({
    offline: true,
    // Exercise the same SDK verifier as check-request.mjs in this process.
    requestCheck: ([query = '', sku = descriptor.sku]) => {
      const result = verifyPurchaseCommitment({ ...descriptor, query, sku }, approvedHash, {
        amountStroops: String(evidence.comparison.amountStroops),
      });
      return {
        exitCode: result.ok ? 0 : 1,
        matched: result.ok,
        rejected: result.reasons.length === 1
          && result.reasons[0] === 'commitment hash mismatch: purchase differs from the buyer-mandated purchase',
      };
    },
  });
  const pilot = buildPilotReport({ offline: true, results, elapsedMs: performance.now() - started });
  return {
    ...pilot,
    ok: pilot.technicalChecksPassed && pilot.eligibleAsExternalTraction === false,
    steps: pilot.steps.map(({ commandExitCodes, ...step }) =>
      step.id === 'request_check' ? { ...step, source: 'in_process_sdk' } : step),
  };
}

async function verifyRecordedSignature(evidence) {
  const { x402: fixture } = await readJson('../testdata/vectors-v64.json');
  const proof = evidence.httpX402UsdcVault;
  // Resolve the Protocol 30 XDR from the x402 package, including when npm
  // deduplicates the same SDK version into the root install.
  const modern = createRequire(new URL('../x402/package.json', import.meta.url))('@stellar/stellar-sdk');
  const { xdr } = modern;
  const networkId = modern.hash(Buffer.from(evidence.network));
  const transaction = new modern.FeeBumpTransaction(fixture.envelopeXdr, evidence.network);
  const envelopeHash = hex(transaction.hash());
  assert.equal(envelopeHash, proof.settleTxHash);

  const [operation] = transaction.innerTransaction.operations;
  const [entry] = operation.auth;
  assert.equal(operation.auth.length, 1);
  assert.equal(entry.credentials.type, 'sorobanCredentialsAddressV2');
  const credentials = entry.credentials.addressV2;
  assert.equal(modern.Address.fromScAddress(credentials.address).toString(), proof.contractId);

  const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorizationWithAddress(
    new xdr.HashIdPreimageSorobanAuthorizationWithAddress({
      networkId, nonce: credentials.nonce, invocation: entry.rootInvocation,
      address: credentials.address, signatureExpirationLedger: credentials.signatureExpirationLedger,
    }),
  ).toXDR();
  assert.equal(hex(preimage), fixture.authPreimageHex);
  const payloadHash = modern.hash(preimage);
  assert.equal(hex(payloadHash), fixture.authPayloadHash);
  const { invoiceIdHex, signatureHex } = decodeX402AuthProofScVal(credentials.signature);
  assert.equal(invoiceIdHex, proof.invoiceId);
  assert.equal(invoiceIdHex, fixture.invoiceId);
  const digest = computeX402SigningDigest(payloadHash, invoiceIdHex);
  assert.equal(hex(digest), fixture.signingDigest);

  const agent = modern.Keypair.fromPublicKey(proof.zeroBalanceAgentPublicKey);
  const signature = Buffer.from(signatureHex, 'hex');
  assert.equal(hex(agent.rawPublicKey()), proof.zeroBalanceAgentEd25519Hex);
  assert.ok(agent.verify(digest, signature), 'Recorded x402 Ed25519 signature is invalid');
  assert.ok(!agent.verify(computeX402SigningDigest(payloadHash, evidence.invoices.kept.invoiceId), signature),
    'Recorded x402 Ed25519 signature verified for a different invoice');
  return { ok: true, algorithm: 'Ed25519', txHash: envelopeHash, signingDigest: hex(digest) };
}

async function liveComparison() {
  const rows = await runComparison(sdk);
  const verdict = comparisonStatus(rows);
  // A split-ledger batch cannot demonstrate all three orders under the same state.
  const sameLedger = rows.length === cases.length && rows.every(({ ledger }) => isLedger(ledger) && ledger === rows[0].ledger);
  const passed = sameLedger ? rows.filter((row, index) =>
    row.hash === cases[index].hash && row.verdict === cases[index].expected).length : 0;
  return stage(passed, 3, { verdict, rows });
}

async function liveCapabilities() {
  const result = await verifyFlagshipCapabilities(sdk);
  const flags = [
    result.refundVerified, result.duplicateRefundVerdict === 'InvoiceAlreadyRefunded (#23)',
    result.cancelVerified, result.spendCancelledVerdict === 'InvoiceCancelled (#26)', result.x402SignerVerified,
  ];
  return stage(flags.filter((flag) => flag === true).length, 5, result);
}

async function liveDrills() {
  const result = await runSecurityDrills(sdk);
  const passed = result.drills.filter(({ blocked }) => blocked === true).length;
  assert.equal(result.drills.length, 10);
  return stage(passed, 10, result);
}

async function runStage(total, run) {
  const result = await check(run);
  return result.ok === false ? stage(0, total, result) : result;
}

// Live stages are unsigned reads, so one slow RPC reply is worth asking again. A real mismatch fails every attempt.
async function runLiveStage(total, run) {
  let result;
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, 2_000 * (attempt - 1)));
    result = await runStage(total, run);
    if (attempt > 1) result = { ...result, attempts: attempt };
    if (result.status === 'pass') break;
  }
  return result;
}

async function runJudge(offline) {
  const [evidence, wasm, pqEvidence, pqWasm, mainnetEvidence] = await Promise.all([
    readJson('../docs/evidence-v64-flagship.json'),
    readFile(new URL('../contracts/allowance-guard.wasm', import.meta.url)),
    readJson('../docs/evidence-v66-pq.json'),
    readFile(new URL('../contracts/pq-owner-account.wasm', import.meta.url)),
    readJson('../docs/evidence-v66-mainnet.json'),
  ]);
  const [commitments, signature, pilotFixture, pqOwnerFips204, mainnetCommitment, chaos] = await Promise.all([
    check(() => verifyCommitments(evidence, wasm)),
    check(() => verifyRecordedSignature(evidence)),
    check(() => verifyPilotFixture(evidence)),
    check(() => verifyPqEvidenceOffline(pqEvidence, {
      expectedVaultWasmSha: WASM_SHA256,
      expectedPqWasmSha: sha256(pqWasm),
    })),
    check(() => {
      assert.equal(mainnetEvidence.schema, 'agentpay-guard/evidence-v66-mainnet@1');
      assert.equal(mainnetEvidence.wasm?.sha256, WASM_SHA256);
      assert.equal(mainnetEvidence.wasm?.bytes, WASM_BYTES);
      assert.equal(computePurchaseCommitment(mainnetEvidence.mandate?.descriptor), mainnetEvidence.mandate?.approvedHash);
      assert.equal(Object.keys(mainnetEvidence.transactions ?? {}).length, 14);
      return {
        ok: true,
        vaultContractId: mainnetEvidence.vault?.contractId,
        approvedHash: mainnetEvidence.mandate?.approvedHash,
        txCount: Object.keys(mainnetEvidence.transactions).length,
      };
    }),
    runStage(12, async () => {
      const result = await runChaosSuite();
      assert.equal(result.totalCount, 12);
      return stage(result.scenarios.filter(({ pass }) => pass === true).length, 12, result);
    }),
  ]);
  const local = { commitments, signature, pilotFixture, pqOwnerFips204, mainnetCommitment };
  const localOk = Object.values(local).every(({ ok }) => ok === true);

  const reason = offline ? 'Requires Stellar Testnet network access.' : 'Local WASM or evidence validation failed.';
  const stages = {
    vault: skipped(1, reason), comparison: skipped(3, reason), capabilities: skipped(5, reason),
    drills: skipped(10, reason), chaos,
  };
  let onChainEvidence = skipped(EVIDENCE_CHECKS, reason);
  let postQuantumOwner = skipped(1, reason);
  let mainnetProof = skipped(18, offline ? 'Requires Stellar Public Mainnet network access.' : reason);
  let ledger = null;
  if (!offline && commitments.ok && pqOwnerFips204.ok && mainnetCommitment.ok) {
    stages.comparison = await runLiveStage(3, liveComparison);
    stages.capabilities = await runLiveStage(5, liveCapabilities);
    stages.drills = await runLiveStage(10, liveDrills);
    onChainEvidence = await runLiveStage(EVIDENCE_CHECKS, async () => {
      const checks = await verifyOnChain(evidence, wasm);
      assert.equal(checks.length, EVIDENCE_CHECKS);
      return stage(checks.filter(({ ok, skipped }) => ok === true && !skipped).length, EVIDENCE_CHECKS, checks);
    });
    postQuantumOwner = await runLiveStage(1, async () => {
      const livePq = await verifyPqEvidenceLiveOnChain(pqEvidence, {
        expectedVaultWasmSha: WASM_SHA256,
        expectedPqWasmSha: sha256(pqWasm),
        expectedPqWasmBytes: pqWasm.length,
      });
      return stage(livePq.liveVerified ? 1 : 0, 1, livePq);
    });
    mainnetProof = await runLiveStage(18, async () => {
      const liveMainnet = await checkMainnetReadiness({ offline: false, skipBurnerProbe: true });
      const verifiedCount = liveMainnet.verifiedMainnetProof?.verifiedChecksCount ?? 0;
      return stage(
        liveMainnet.ok && liveMainnet.mainnetDeploymentStatus === 'verified_on_mainnet' ? verifiedCount : 0,
        18,
        liveMainnet.verifiedMainnetProof ?? liveMainnet,
      );
    });
    const vaultChecks = Array.isArray(onChainEvidence.details)
      ? onChainEvidence.details.filter(({ name }) => name === 'get_state' || name === 'vault executable')
      : [];
    const state = vaultChecks.find(({ name }) => name === 'get_state');
    const vaultOk = vaultChecks.length === 2 && vaultChecks.every(({ ok, ledger }) => ok === true && isLedger(ledger));
    stages.vault = stage(Number(vaultOk), 1, { contractId, checks: vaultChecks });
    ledger = vaultOk ? state.ledger : null;
  }

  const totalChecks = Object.values(stages).reduce((total, group) => total + group.total, 0);
  const passedChecks = Object.values(stages).reduce((total, group) => total + group.passed, 0);
  const skippedChecks = Object.values(stages).reduce((total, group) =>
    total + (group.status === 'skipped' ? group.total : 0), 0);
  const mode = offline ? 'offline' : 'online';
  const ok = localOk && (offline ? stages.chaos.status === 'pass'
    : passedChecks === totalChecks && onChainEvidence.status === 'pass' && postQuantumOwner.status === 'pass' && mainnetProof.status === 'pass');
  const headline = offline
    ? `${passedChecks} / 12 Offline Chaos Checks Held · 19 Live Testnet Checks Skipped`
    : `${passedChecks} / ${totalChecks} Cockpit Checks · ${onChainEvidence.passed} / ${EVIDENCE_CHECKS} Evidence · ${postQuantumOwner.passed} / 1 PQ Owner · ${mainnetProof.passed} / 18 Mainnet ${ok ? 'Verified' : 'FAIL'}${ledger ? ` · Ledger #${ledger}` : ''}`;
  return {
    version: VERSION, ok, mode, totalChecks, passedChecks, skippedChecks, ledger,
    timestampIso: new Date().toISOString(), headline, stages, local, onChainEvidence,
    postQuantumOwner, mainnetProof, pilotDisclosure: PILOT_DISCLOSURE, web: { command: WEB_COMMAND, url: WEB_URL },
  };
}

function serialize(value, space) {
  return JSON.stringify(value, (_, item) => typeof item === 'bigint' ? String(item) : item, space)
    .replace(/S[A-Z2-7]{55}/g, '[redacted]');
}

function printHuman(report) {
  const labels = {
    vault: 'Live Vault', comparison: 'Same-Price 3 Orders', capabilities: 'Lifecycle Proofs',
    drills: 'Soroban Drills', chaos: 'Offline Chaos Simulator',
  };
  console.log(`AgentPay Guard v${VERSION} · ${report.mode}\n${report.headline}`);
  for (const [name, result] of Object.entries(report.stages)) {
    console.log(`  ${labels[name]} · ${result.status === 'skipped' ? 'SKIPPED' : `${result.passed} / ${result.total}`}${result.attempts ? ` (attempt ${result.attempts})` : ''}`);
    if (result.status === 'fail') console.log(`    ${serialize(result.details)}`);
  }
  for (const [name, result] of Object.entries(report.local)) {
    console.log(`  Local ${name} · ${result.ok ? 'PASS' : `FAIL · ${serialize(result)}`}`);
  }
  const audit = report.onChainEvidence;
  console.log(`  On-chain evidence · ${audit.status === 'skipped' ? 'SKIPPED' : `${audit.passed} / ${audit.total}`}`);
  if (audit.status === 'fail') {
    const failed = Array.isArray(audit.details) ? audit.details.filter(({ ok, skipped }) => !ok || skipped) : audit.details;
    console.log(`    ${serialize(failed)}`);
  }
  const pq = report.postQuantumOwner;
  if (pq) {
    console.log(`  Post-Quantum Owner (CAP-87 ML-DSA-65) · ${pq.status === 'skipped' ? 'SKIPPED' : `${pq.passed} / ${pq.total}`}`);
    if (pq.status === 'fail') console.log(`    ${serialize(pq.details)}`);
  }
  const mn = report.mainnetProof;
  if (mn) {
    console.log(`  Stellar Public Mainnet Proof (Protocol 30) · ${mn.status === 'skipped' ? 'SKIPPED' : `${mn.passed} / ${mn.total}`}`);
    if (mn.status === 'fail') console.log(`    ${serialize(mn.details)}`);
  }
  console.log(`\n${report.ok ? 'PASS' : 'FAIL'} · ${PILOT_DISCLOSURE}`);
  console.log(`Web Judge Cockpit · ${WEB_COMMAND} → ${WEB_URL}`);
}

async function main() {
  const { values } = parseArgs({ options: {
    offline: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }
  const report = await runJudge(Boolean(values.offline));
  if (values.json) console.log(serialize(report, 2));
  else printHuman(report);
  if (!report.ok) process.exitCode = 1;
}

main().catch((error) => {
  const failure = { version: VERSION, ok: false, detail: error.message };
  if (process.argv.includes('--json')) console.log(serialize(failure, 2));
  else console.error(`Judge verification failed · ${serialize(failure)}\n${USAGE}`);
  process.exitCode = 1;
});
