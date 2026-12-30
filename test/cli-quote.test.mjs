import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createMppStellarChargeChallenge, serializeMppChallenge, serializeMppRequest } from '../sdk/mpp-wire.mjs';
import { CliError } from '../cli/lib/errors.mjs';
import { selectOffer } from '../cli/lib/order.mjs';
import { formatUnits, readQuote } from '../cli/lib/quote.mjs';
import { run } from '../cli/commands/quote.mjs';

const offer = {
  scheme: 'exact', network: 'stellar:testnet', amount: '100000',
  asset: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA', payTo: 'GSHOP',
};
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64');
const required = { 'Payment-Required': encode({ x402Version: 2, accepts: [offer] }) };

async function shop(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

test('quote makes one unauthenticated GET and displays every x402 offer in order', async t => {
  const calls = [];
  const description = 'Access to protected content';
  const second = { ...offer, amount: '9007199254740993123', description: 'More\n\x1b[2J', payTo: 'GOTHER' };
  const doc = { x402Version: 2, resource: { description }, accepts: [{ ...offer, maxTimeoutSeconds: 300 }, second] };
  const url = await shop(t, (req, res) => {
    calls.push(req);
    res.writeHead(402, { 'Payment-Required': encode(doc) }).end('Payment required');
  }) + '/item?b=1&a=2';
  let fetches = 0;
  const io = {
    get stellar() { throw new Error('Unexpected wallet access'); },
    fetchImpl(...args) { fetches++; return fetch(...args); },
  };
  const { data, text } = await run({ positionals: [url], values: {}, io });
  assert.equal(fetches, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].url, '/item?b=1&a=2');
  for (const name of ['authorization', 'cookie', 'payment-signature', 'x-payment']) {
    assert.equal(calls[0].headers[name], undefined);
  }
  assert.deepEqual(data, {
    url, status: 402, protocol: 'x402',
    offers: [
      { ...offer, description, expires: null, vaultPayable: false, vaultReason: 'A vault can only pay when the shop sponsors the network fee.' },
      { ...second, expires: null, vaultPayable: false, vaultReason: 'Quote maxTimeoutSeconds must be a positive finite number.' },
    ],
  });
  assert.match(text.join('\n'), /0\.01 USDC.*100000/);
  assert.match(text.join('\n'), /900719925474\.0993123/);
  assert.ok(text.every(line => !/[\r\n\x1b]/.test(line)));
});

test('MPP uses the SDK stellar/charge challenge, description and expiry', async t => {
  const expires = '2099-01-01T00:00:00.000Z';
  const charge = createMppStellarChargeChallenge({
    id: 'q1', currency: offer.asset, recipient: offer.payTo, amountStroops: '1',
    description: 'Signal, "daily"', expires,
  });
  const other = { ...charge, id: 'q2', intent: 'subscription', request: { amount: '99' } };
  const auth = [other, charge].map(serializeMppChallenge).join(', ');
  const url = await shop(t, (req, res) => {
    res.writeHead(402, { 'WWW-Authenticate': auth }).end('{"status":402}');
  }) + '/mpp';
  assert.deepEqual(await readQuote(url), {
    url, status: 402, protocol: 'mpp',
    offers: [{ ...offer, scheme: 'stellar/charge', amount: '1', description: charge.description, expires, vaultPayable: true }],
  });
});

test('legacy x402 header, JSON offers and direct requirements keep atomic units', async t => {
  const v1 = { ...offer, amount: undefined, maxAmountRequired: '15000000' };
  const doc = { x402Version: 1, accepts: [v1] };
  const url = await shop(t, (req, res) => {
    if (req.url === '/header') res.setHeader('X-Payment-Required', encode(doc));
    res.writeHead(402).end(JSON.stringify(req.url === '/direct' ? v1 : doc));
  });
  for (const path of ['/header', '/body', '/direct']) {
    const { offers } = await readQuote(url + path);
    assert.deepEqual(offers, [{ ...offer, amount: '15000000', description: null, expires: null,
      vaultPayable: false, vaultReason: 'A vault needs an x402 v2 offer in the accepts list.' }]);
  }
});

test('HTTP errors report their status and redirects stop at the original URL', async t => {
  const hits = [];
  const url = await shop(t, (req, res) => {
    hits.push(req.url);
    res.writeHead(req.url === '/next' ? 402 : Number(req.url.slice(1)), { Location: '/next' }).end();
  });
  for (const status of [200, 302, 307, 503]) {
    await assert.rejects(readQuote(url + '/' + status), err =>
      err instanceof CliError && err.details.status === status && err.message.includes(String(status)));
  }
  assert.deepEqual(hits, ['/200', '/302', '/307', '/503']);
});

test('the 1 MiB limit applies to streamed bytes even with a valid header', async t => {
  const url = await shop(t, (req, res) => {
    res.writeHead(402, required);
    res.write('é'.repeat(524288));
    res.end(req.url === '/large' ? '!' : '');
  });
  assert.equal((await readQuote(url + '/limit')).offers[0].amount, offer.amount);
  await assert.rejects(readQuote(url + '/large'), /1 MiB/);
});

test('timeout covers both waiting for headers and a stalled response body', async t => {
  const url = await shop(t, (req, res) => {
    if (req.url === '/body') res.writeHead(402, required).write('{');
  });
  for (const path of ['/headers', '/body']) {
    await assert.rejects(readQuote(url + path, { timeoutMs: 100 }), { code: 'ETIMEDOUT' });
  }
});

test('reject malformed offers and never substitute the body for a broken header', async t => {
  const amounts = ['0', '-1', '1.1', '1e7', true, 2 ** 53];
  const bad = [null, {}, { accepts: [] }, { ...offer, payTo: '' }, ...amounts.map(amount => ({ ...offer, amount }))];
  const url = await shop(t, (req, res) => {
    if (req.url === '/mpp') res.setHeader('WWW-Authenticate', 'Payment id="invalid"');
    if (req.url === '/x402') res.setHeader('Payment-Required', '%%%');
    const index = Number(req.url.slice(1));
    res.writeHead(402).end(JSON.stringify(Number.isInteger(index) ? bad[index] : offer));
  });
  for (const index of bad.keys()) await assert.rejects(readQuote(url + '/' + index), CliError);
  for (const path of ['/x402', '/mpp']) await assert.rejects(readQuote(url + path), CliError);
});

test('an unreadable offer does not hide the others', async () => {
  const xrpl = { ...offer, network: 'xrpl:0', asset: 'XRP', amount: '0.002' };
  const read = (accepts) => run({ positionals: ['http://127.0.0.1/'], io: {
    fetchImpl: async () => new Response(null, { status: 402, headers: { 'Payment-Required': encode({ x402Version: 2, accepts }) } }),
  } });
  const good = { ...offer, maxTimeoutSeconds: 60, extra: { areFeesSponsored: true } };
  const { data, text } = await read([xrpl, null, good]);
  assert.deepEqual(data.offers, [{ ...offer, description: null, expires: null, vaultPayable: true }]);
  assert.equal(data.skipped, 2);
  assert.match(text.join('\n'), /skipped because they could not be read: 2/);
  // The payment client is handed the readable offer alone.
  const sent = JSON.parse(Buffer.from(data.offers[0].headers['PAYMENT-REQUIRED'], 'base64'));
  assert.deepEqual(sent.accepts, [good]);
  await assert.rejects(read([xrpl]), /integer amount/);

  const [bad, fine] = ['1', '2'].map(amountStroops => createMppStellarChargeChallenge({
    currency: offer.asset, recipient: offer.payTo, amountStroops,
  }));
  bad.request = { ...bad.request, amount: '0.5' };
  const quote = await readQuote('http://127.0.0.1/', { fetchImpl: async () => new Response(null, {
    status: 402, headers: { 'WWW-Authenticate': [bad, fine].map(serializeMppChallenge).join(', ') },
  }) });
  assert.deepEqual([quote.skipped, ...quote.offers.map(o => o.amount)], [1, '2']);

  // A challenge that cannot even be decoded is skipped too, and rejected when it is the only one.
  const garbled = serializeMppChallenge(fine).replace(/request="[^"]+"/, 'request="bm90IEpTT04"');
  const readMpp = (auth) => readQuote('http://127.0.0.1/', { fetchImpl: async () => new Response(null, { status: 402, headers: { 'WWW-Authenticate': auth } }) });
  for (const auth of [[garbled, serializeMppChallenge(fine)], [serializeMppChallenge(fine), garbled]]) {
    const { skipped, offers } = await readMpp(auth.join(', '));
    assert.deepEqual([skipped, ...offers.map(o => o.amount)], [1, '2']);
  }
  await assert.rejects(readMpp(garbled), CliError);
  // The list must accept a signed transaction. A shop may leave it out.
  for (const credentialTypes of [['hash'], 'transaction', 'transaction-hash']) {
    fine.request.methodDetails.credentialTypes = credentialTypes;
    assert.equal((await readMpp(serializeMppChallenge(fine))).offers[0].vaultPayable, false);
  }
  delete fine.request.methodDetails.credentialTypes;
  assert.equal((await readMpp(serializeMppChallenge(fine))).offers[0].vaultPayable, true);
});

test('MPP JSON maps a short Testnet network name and falls back to the request description', async t => {
  const challenge = createMppStellarChargeChallenge({
    id: 'q3', network: 'testnet', amountStroops: '22', currency: 'CTOKEN', recipient: 'GSHOP',
  });
  challenge.request.description = 'Weather forecast';
  const url = await shop(t, (req, res) => res.writeHead(402).end(JSON.stringify(challenge)));
  const { data, text } = await run({ positionals: [url], io: {} });
  assert.deepEqual(data.offers, [{
    scheme: 'stellar/charge', network: 'stellar:testnet', asset: 'CTOKEN', payTo: 'GSHOP',
    amount: '22', description: 'Weather forecast', expires: null, vaultPayable: true,
  }]);
  assert.match(text.join('\n'), /Weather forecast/);
});

test('network errors do not echo adapter diagnostics or URL parameters', async () => {
  const fetchImpl = async url => { throw new Error('diagnostics ' + url); };
  await assert.rejects(readQuote('http://127.0.0.1/?private=value', { fetchImpl }), err =>
    err instanceof CliError && !/diagnostics|private/.test(err.message) && !err.cause);
});

test('quote keeps the connection refusal and explains how to reach the shop', async () => {
  const refused = Object.assign(new Error('private diagnostics'), { code: 'ECONNREFUSED' });
  for (const error of [refused, new TypeError('fetch failed', { cause: refused })]) {
    const io = { fetchImpl: async () => { throw error; } };
    await assert.rejects(run({ positionals: ['http://127.0.0.1/?private=value'], io }), {
      exitCode: 1, code: 'ECONNREFUSED', hint: /address.*port.*shop is running/i,
    });
  }
});

test('quote shows unsupported schemes but never offers their headers for payment', async () => {
  const payTo = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
  const x402 = scheme => ({ x402Version: 2, accepts: [{ ...offer, payTo, scheme, maxTimeoutSeconds: 60,
    extra: { areFeesSponsored: true } }] });
  const mpp = intent => ({ ...createMppStellarChargeChallenge({
    currency: offer.asset, recipient: payTo, amountStroops: offer.amount,
  }), intent });
  for (const [body, scheme] of [[x402('upto'), 'exact'], [mpp('subscription'), 'stellar/charge'],
    [x402('exact'), null], [mpp('charge'), null]]) {
    const io = { fetchImpl: async () => Response.json(body, { status: 402 }) };
    const { data, text } = await run({ positionals: ['https://shop.example/'], io });
    const [shown] = data.offers;
    assert.equal(shown.vaultPayable, scheme === null);
    const choice = selectOffer(data, { asset: offer.asset, merchant: payTo });
    if (scheme === null) {
      assert.equal(choice.offer, shown);
      assert.ok(shown.headers);
    } else {
      const reason = `Expected the ${scheme} scheme.`;
      assert.equal(JSON.parse(JSON.stringify(shown)).vaultReason, reason);
      assert.ok(text.some(line => line.includes(reason)));
      assert.equal(shown.headers, null);
      assert.deepEqual(choice, { offer: null, reasons: [reason] });
    }
  }
});

test('bad arguments and embedded credentials fail before fetching, with no input in errors', async () => {
  let calls = 0;
  const io = { fetchImpl() { calls++; } };
  for (const positionals of [[], ['a', 'b'], ['bad'], ['file:///foo'], ['http://user:private@127.0.0.1/']]) {
    await assert.rejects(run({ positionals, io }), err =>
      err instanceof CliError && err.exitCode === 2 && !err.message.includes('private'));
  }
  assert.equal(calls, 0);
});

test('formatUnits preserves integer precision and removes trailing fractional zeros', () => {
  assert.equal(formatUnits('0000'), '0');
  assert.equal(formatUnits(1), '0.0000001');
  assert.equal(formatUnits(15000000n), '1.5');
  assert.equal(formatUnits('10000000'), '1');
  assert.equal(formatUnits('12', 0), '12');
  assert.equal(formatUnits('9007199254740993123', 6), '9007199254740.993123');
  assert.throws(() => formatUnits(2 ** 53), CliError);
  assert.throws(() => formatUnits('1.2'), CliError);
});

test('a shop can offer both protocols and several MPP prices', async () => {
  const challenge = (amountStroops) => serializeMppChallenge(createMppStellarChargeChallenge({
    currency: offer.asset, recipient: offer.payTo, amountStroops,
  }));
  const both = { ...required, 'WWW-Authenticate': challenge('2') + ', ' + challenge('1') };
  const read = (headers, protocol) => readQuote('http://127.0.0.1/', {
    protocol, fetchImpl: async () => new Response(null, { status: 402, headers }),
  });
  assert.equal((await read(both)).protocol, 'x402');
  const { protocol, offers } = await read(both, 'mpp');
  assert.deepEqual([protocol, ...offers.map(o => o.amount)], ['mpp', '2', '1']);
  assert.ok(offers.every(o => o.vaultPayable && !JSON.stringify(o).includes('Payment')));
});

test('offers the payment clients cannot read are shown but not payable', async () => {
  const read = async (body) => (await readQuote('http://127.0.0.1/', { fetchImpl: async () => Response.json(body, { status: 402 }) })).offers[0];
  const direct = { x402Version: 2, ...offer, scheme: 'exact', extra: { areFeesSponsored: true } };
  assert.equal((await read(direct)).vaultPayable, false);
  const charge = createMppStellarChargeChallenge({ currency: offer.asset, recipient: offer.payTo, amountStroops: '1' });
  assert.equal((await read(charge)).vaultPayable, true);
  assert.equal((await read({ ...charge, request: serializeMppRequest(charge.request) })).amount, '1');
  const named = { ...charge.request, methodDetails: { ...charge.request.methodDetails, network: 'Test SDF Network ; September 2015' } };
  assert.equal((await read({ ...charge, request: named })).network, 'stellar:testnet');
  assert.equal((await read({ ...direct, expiresAt: 1577836800.5 })).expires, '1577836800.5');
  for (const change of [{ id: undefined }, { realm: undefined }, { expires: 4070908800 }, { description: 'Tín hiệu' }]) {
    assert.equal((await read({ ...charge, ...change })).vaultPayable, false);
  }
});
