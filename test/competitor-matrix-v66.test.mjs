import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import test from 'node:test';

const documentUrl = new URL('../docs/competition.md', import.meta.url);
const document = await readFile(documentUrl, 'utf8');
const links = [...document.matchAll(/\[([^\]\n]+)\]\(([^)\s]+)\)/g)]
  .map(([, label, target]) => ({ label, target }));

const projects = new Map([
  ['AgentPay Guard v6.6', []],
  ['Bridle', ['Mofifoluwa-ade/bridle-stellar@e2bbd059f5ee', 'Mofifoluwa-ade/bridle-stellar@b7f6a991e951']],
  ['OrbitGuard (wangmin-muse)', ['wangmin-muse/orbitguard@b24eda0455e1']],
  ['OrbitGuard-402 (YUELHE)', ['YUELHE/orbitguard-x402@de3744e8baa8']],
  ['Stellar OrbitGuard (boowenchen)', ['boowenchen/stellar-orbitguard@460215240e20']],
  ['Stellar-Policy-Pay', ['Stellar-Policy-Pay/contracts@35d8c663cf02', 'Stellar-Policy-Pay/frontend@34adbf2e5a18']],
  ['Pactwright', ['Pactwright/Pactwright-contracts@de415fa36fb3', 'Pactwright/Pactwright-studio@794959e9ff81']],
  ['Beaver402', ['emirykl/beaver402@f5159c2120b1']],
  ['Rein', ['gongback-lab/rein@f976100a5ad9']],
  ['Keygate for Agents', ['TeethakingBuilds/keygate-for-agents@04dc02f74d58']],
  ['Ancla', ['Psybre/Ancla@e7e19d3ce66d']],
  ['BellVault', ['Y1chenovo/bellvault-stellar@9f816b6c27e4']],
  ['Aegis402 Stellar', ['vizarreta/aegis402-stellar@3bf8cd38981e']],
  ['agentpay (romudille-bit)', ['romudille-bit/agentpay@c3bca7649f6c']],
  ['Leash Orbit Mou', ['ALFA117/leash-orbit-mou@5890db0ff503']],
  ['Nirium', ['nirium-protocol/nirium@095b9e930855', 'nirium-protocol/nirium-core@3c53afcf67ba']],
  ['Orbit402', ['yhchang1990-afk/orbit402@ea502addd838']],
  ['Inlet', ['nurettebayosa/inlet@95f432efe7eb']],
]);

test('the Full Orbit matrix has five complete axes and a pinned source path per reviewed revision', () => {
  assert.match(document, /^# AgentPay Guard v6\.6 · Stellar Hacks Full Orbit comparison\b/);
  const matrix = document.split(/^## Five-axis matrix\s*$/m)[1]?.split(/^## /m)[0];
  assert.ok(matrix, 'missing matrix section');
  const [header, divider, ...rows] = matrix.split(/\r?\n/).filter(line => line.startsWith('|'));
  const cells = line => line.split('|').slice(1, -1).map(cell => cell.trim());
  assert.match(header, /^\|.*\|$/);
  assert.deepEqual(cells(header), [
    'Project', 'Authorization and funding', 'Purchase binding',
    'Settlement and lifecycle', 'Services and integration', 'Judge experience',
  ]);
  assert.deepEqual(cells(divider), Array(6).fill('---'));
  const seen = new Set();

  for (const row of rows) {
    const entries = cells(row);
    assert.equal(entries.length, 6, row);
    assert.ok(entries.every(Boolean), row);
    const project = entries[0].match(/^\*\*(.+)\*\*$/)?.[1];
    assert.ok(projects.has(project), `unexpected project: ${entries[0]}`);
    assert.ok(!seen.has(project), `duplicate project: ${project}`);
    seen.add(project);
    const sources = [...row.matchAll(/https:\/\/github\.com\/([^/]+\/[^/]+)\/blob\/([a-f0-9]{40})\/[^)#\s]+/g)];

    for (const revision of projects.get(project)) {
      const [repo, prefix] = revision.split('@');
      assert.ok(sources.some(([, ownerRepo, sha]) => ownerRepo === repo && sha.startsWith(prefix)),
        `${project} is missing a source file at ${revision}`);
    }
    assert.equal((row.match(/https:\/\/github\.com\//g) ?? []).length, sources.length,
      `${project} has a GitHub link without a full SHA or file path`);
  }
  assert.deepEqual(seen, new Set(projects.keys()));
});

test('relative links resolve to files and Markdown fragments resolve to headings', async () => {
  const localLinks = links.filter(({ target }) => !/^[a-z][a-z\d+.-]*:/i.test(target));
  assert.ok(localLinks.length > 0, 'no internal links were found');
  await Promise.all(localLinks.map(async ({ target }) => {
    const url = new URL(target, documentUrl);
    const fragment = decodeURIComponent(url.hash.slice(1));
    url.hash = '';
    assert.ok((await stat(url)).isFile(), `missing file: ${target}`);
    if (!fragment) return;

    const body = await readFile(url, 'utf8');
    const headings = [...body.matchAll(/^#{1,6}\s+(.+)$/gm)]
      .map(([, heading]) => heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-'));
    assert.ok(headings.includes(fragment), `missing heading: ${target}`);
  }));
});

test('pilot disclosure states zero participants and zero external results', () => {
  const pilot = document.split(/^## Pilot\s*$/m)[1];
  assert.ok(pilot, 'missing pilot section');
  assert.match(pilot, /\*\*0 external human developers\*\* have participated in the AgentPay Guard pilot/);
  assert.match(pilot, /\*\*0 external pilot results\*\*/);
  assert.match(pilot, /\[Pilot protocol\]\(pilot\.md\)/);
});

test('recorded proof links and offline check counts match the stated scope', async () => {
  const evidenceUrl = new URL('evidence-v64-flagship.json', documentUrl);
  const evidence = JSON.parse(await readFile(evidenceUrl, 'utf8'));
  assert.ok(document.includes(evidence.wasm.sha256), 'WASM hash has drifted');
  for (const hash of [
    evidence.invoices.cancelled.cancelTxHash,
    evidence.invoices.refunded.refundTxHash,
    evidence.invoices.x402SmartAccount.transferTxHash,
    evidence.httpX402UsdcVault.settleTxHash,
  ]) {
    assert.ok(links.some(({ target }) => target === `https://stellar.expert/explorer/testnet/tx/${hash}`),
      `missing explorer link for ${hash}`);
  }
  assert.match(document, /\*\*31 checks\*\* when Testnet RPC is available/);
  assert.match(document, /Offline mode can run the \*\*12 local Chaos checks\*\*/);
  assert.match(document, /\*\*19 checks require Testnet RPC\*\*/);
});
