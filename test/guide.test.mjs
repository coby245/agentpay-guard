import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const reference = read('docs/REFERENCE.md');
const draft = read('docs/submission-draft.md');

test('the reference links the model trials and the Testnet pilot up front', () => {
  const intro = reference.split('## How the payment works')[0];
  for (const file of ['live-agent.md', 'shop-pilot.md']) assert.ok(intro.includes('](' + file + ')'));
  assert.ok(reference.split('**Market fit (25)**')[1].split('\n')[0].includes('shop-pilot.md'));
});

test('the query demo names the blocked order button shown by the page', () => {
  const label = 'Simulate blocked order (unsigned)';
  assert.ok(read('live/index.html').includes("textContent = '" + label + "'"));
  assert.ok(reference.split('**Query ?tier=pro**')[1].split('MandateMismatch')[0].includes(label));
});

test('the recovery drill changes the agent key and pauses the vault', () => {
  assert.ok(/recovery drill.*agent key.*paused the vault/i.test(reference));
  assert.ok(!reference.includes('compromised agent'));
});

test('the recorded run does not claim an unmeasured session duration', () => {
  assert.ok(!/Recorded v2 commitment run.*50 seconds/.test(reference));
});

test('switching items starts with a cancelled order', () => {
  assert.ok(/cancelled order.*withdraws.*approves the new item/i.test(draft));
});

test('the shop pilot keeps its limit and JUDGE.md shows the later same-invoice test', () => {
  const pilot = read('docs/shop-pilot.md');
  assert.ok(pilot.includes('The shop reported one invoice request.'));
  assert.ok(pilot.includes('This did not test simultaneous requests at the shop.'));
  const evidence = JSON.parse(read('docs/evidence-same-invoice.json'));
  const section = read('JUDGE.md').split('## What happens when two payments arrive at once?')[1].split('\n## ')[0];
  for (const text of [evidence.paid.hash, evidence.refused.hash, String(evidence.ledger), 'Our team ran both buyers on one computer.']) {
    assert.ok(section.includes(text));
  }
});

for (const [file, limits] of [['README.md', '## Limits'], ['docs/submission-draft.md', '## Pilot and limits']]) {
  test(file + ' mentions the Testnet pilot up front and discloses its limits', () => {
    const [text, section] = read(file).split(limits);
    const intro = text.split(/\n## .*AI models/)[0];
    assert.ok(/two outside sellers/i.test(intro) && /outside buyer/i.test(intro));
    assert.ok(/Testnet/.test(intro) && intro.includes('shop-pilot.md'));
    assert.ok(/no one has paid/i.test(section) && /project owner confirmed/i.test(section));
    assert.match(section, /our team placed (three|orders 1 to 3)/i);
  });
}
