import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { readQuote } from '../cli/lib/quote.mjs';
import { INVOICE_PATH } from '../sdk/merchant-invoices.mjs';
import { deserializeMppChallenge } from '../sdk/mpp-wire.mjs';
import { NATIVE_SAC } from '../src/contract.mjs';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const guide = read('docs/stellar-cli.md');
const invoiceId = 'ab'.repeat(32);

test('the custom API quotes and invoices the same product on its public URL', async t => {
  const { startApiShop } = await import('../examples/api-shop.mjs');
  const merchantKeypair = Keypair.random();
  const calls = [];
  const shop = await startApiShop({ merchantKeypair, feePayerSecret: Keypair.random().secret(), port: 0 }, {
    latestLedger: async () => 1000,
    isGuardVault: async () => true,
    registerInvoice: async call => { calls.push(call); return { ok: true, invoiceId }; },
  });
  t.after(shop.close);
  const { url } = shop;
  const { origin, pathname, host } = new URL(url);
  assert.equal(pathname, '/api/forecast');
  const { protocol, offers: [offer] } = await readQuote(url);
  assert.equal(protocol, 'mpp');
  assert.equal(offer.vaultPayable, true);
  assert.equal(offer.payTo, merchantKeypair.publicKey());
  assert.equal(offer.asset, NATIVE_SAC);
  assert.equal(offer.amount, '3700000');
  assert.equal(deserializeMppChallenge(offer.headers['WWW-Authenticate']).realm, host);
  assert.equal((await fetch(url, { headers: { Authorization: 'Payment invalid' } })).status, 400);
  assert.equal((await fetch(origin + '/mpp/signal')).status, 404);
  assert.equal((await fetch(url + '?other=1')).status, 404);

  const request = { url, vault: StrKey.encodeContract(Buffer.alloc(32, 1)), mandateId: 'cd'.repeat(32),
    amountBoundStroops: offer.amount, expiryLedger: '3000' };
  const issue = change => fetch(origin + INVOICE_PATH, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...request, ...change }),
  });
  const refused = await issue({ amountBoundStroops: '3699999' });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).code, 'QuoteAmountExceeded');
  const accepted = await issue({ sku: 'other', price: '0.01' });
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), { ok: true, invoiceId, sku: 'forecast-v1', amountStroops: offer.amount, expiryLedger: 1720 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].amount, '0.37');
});

test('the README links to the matching shop, order and payment commands', () => {
  assert.match(read('README.md'), /\(docs\/stellar-cli\.md#sell-your-own-api\)/);
  const section = guide.split('## Sell your own API')[1]?.split('\n## ')[0] ?? '';
  assert.match(section, /node examples\/api-shop\.mjs shop/);
  assert.match(section, /http:\/\/127\.0\.0\.1:4023\/api\/forecast/);
  assert.match(section, /vault create [^\n]*--merchant shop/);
  assert.match(section, /approve [^\n]*--sku forecast-v1 [^\n]*--max-price 0\.37/);
  assert.match(section, /\$LASTEXITCODE -eq 0[\s\S]*check [^\n]*--order[\s\S]*\$LASTEXITCODE -eq 0[\s\S]*pay [^\n]*--source agent [^\n]*--json/);
});

test('the Bash buyer checks the forecast order before paying and can read the invoice', () => {
  const section = guide.split('## Sell your own API')[1].split('\n## ')[0];
  const bash = [...section.matchAll(/```bash\r?\n([\s\S]+?)\r?\n```/g)].map(m => m[1]).join('\n');
  assert.match(bash, /quote [\s\S]*vault create .*--merchant shop[\s\S]*approve .*--sku forecast-v1 .*--max-price 0\.37/);
  assert.match(bash, /--dry-run[\s\S]*--out [\s\S]*check .*--order[\s\S]*pay .*--source agent .*--json/);
  const lookup = guide.split('### Check an invoice')[1].split('```bash')[1]?.split('```')[0] ?? '';
  assert.match(lookup, /--send=no .*get_invoice --invoice_id INVOICE_ID/);
});

test('recovery uses an unsigned Testnet invoice read and explains the limits of verify_receipt', () => {
  assert.match(guide, /stellar contract invoke --id \S+ --network testnet --send=no --source \S+ -- get_invoice --invoice_id \S+/);
  assert.match(guide, /used[\s\S]*verify_receipt/);
  assert.match(read('mcp/README.md'), /stellar-cli\.md#check-an-invoice/);
});

function runExample(path, mode = '') {
  const code = read(path).match(/```js\r?\n([\s\S]+?)\r?\n```/)?.[1];
  assert.ok(code, 'Expected a JavaScript example in ' + path);
  const args = ['--import', '../test/api-shop-offline.mjs', '--input-type=module', '-', 'order.json', invoiceId, mode];
  const result = spawnSync(process.execPath, args, {
    cwd: new URL('../examples/', import.meta.url), input: code, encoding: 'utf8', timeout: 30_000,
  });
  assert.ifError(result.error);
  assert.doesNotMatch(result.stderr, /AssertionError/);
  return result;
}

for (const [name, path] of [['SDK', 'skills/agentpay-guard/SKILL.md'], ['MCP', 'mcp/README.md']]) {
  test(name + ' buyer command accepts a pasted invoice ID in any shell', () => {
    const command = read(path).match(/`(node examples\/buy(?:-mcp)?\.mjs examples\/order\.json [^`]+)`/)?.[1];
    const script = name === 'SDK' ? 'buy.mjs' : 'buy-mcp.mjs';
    assert.equal(command?.replace('INVOICE_ID', invoiceId), `node examples/${script} examples/order.json ${invoiceId}`);
  });

  test(name + ' example sends one signed GET with the checked invoice and a fresh challenge', () => {
    const result = runExample(path);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /forecast-v1/);
    assert.match(result.stdout, new RegExp('ef'.repeat(32)));
    assert.match(result.stdout, new RegExp(invoiceId));
    assert.doesNotMatch(result.stdout, /Authorization|Payment /);
  });
}

test('the SDK example stops before reading the agent key when the invoice was used', () => {
  const result = runExample('skills/agentpay-guard/SKILL.md', 'used');
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.match(result.stdout, /PaymentRejected/);
});

test('HTTP 200 without a Payment-Receipt does not confirm the example purchase', () => {
  const result = runExample('mcp/README.md', 'no-receipt');
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.match(result.stderr, /check the invoice/i);
});
