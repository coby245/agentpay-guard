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

for (const file of ['JUDGE.md', 'docs/shop-pilot.md']) {
  test(file + ' distinguishes the shop report from proof of concurrent requests', () => {
    const text = read(file);
    assert.ok(/shop reported one invoice request/i.test(text));
    assert.ok(/did not test simultaneous requests/i.test(text));
    assert.ok(!/lock stopped.*before signing/i.test(text));
  });
}

for (const [file, table] of [['README.md', '| Model |'], ['docs/submission-draft.md', '| Recorded AI trial |']]) {
  test(file + ' attributes the Testnet pilot and discloses its limits before the comparison', () => {
    const intro = read(file).split(table)[0];
    assert.ok(/project owner/i.test(intro) && intro.includes('shop-pilot.md'));
    assert.ok(/two outside sellers/i.test(intro) && /outside buyer/i.test(intro));
    assert.ok(/Testnet/.test(intro) && /no paying customers|no one has paid/i.test(intro));
  });
}
