import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const path = relative => fileURLToPath(new URL(relative, import.meta.url));
const read = relative => readFileSync(path(relative), 'utf8');
const cut = '../../video/cut65/';
const release = '../../../outputs/AgentPay-Guard-v6.5';
const mp4 = path(release + '.mp4');
const srt = path(release + '.en.srt');
const evidence = JSON.parse(read('../docs/evidence-v64-flagship.json'));
const doc = read('../docs/demo-v6.md');
const env = { ...process.env, AV_LOG_FORCE_NOCOLOR: '1' };

// A source checkout does not include the sibling video workspace or release media.
const sourceOnly = !existsSync(path(cut)) && !existsSync(mp4) && !existsSync(srt);
const media = { skip: sourceOnly && 'Release media lives outside the source checkout' };

function probe(target) {
  return JSON.parse(execFileSync('ffprobe', [
    '-v', 'error', '-show_streams', '-show_format', '-of', 'json', target,
  ], { encoding: 'utf8', env }));
}

function milliseconds(stamp) {
  assert.match(stamp, /^\d\d:\d\d:\d\d,\d\d\d$/);
  const [h, m, s, ms] = stamp.split(/[:,]/).map(Number);
  return ((h * 60 + m) * 60 + s) * 1000 + ms;
}

function cues(srtText) {
  return srtText.trim().split(/\r?\n\r?\n/).map(cue => {
    const [number, timing, ...lines] = cue.split(/\r?\n/);
    const [start, end] = timing.split(' --> ').map(milliseconds);
    return { number: Number(number), start, end, lines };
  });
}

test('release is exactly 80.000 seconds with 1080p30, English AAC and English subtitles', media, () => {
  const { streams, format } = probe(mp4);
  assert.equal(streams.length, 3);
  const [video, audio, subtitle] = streams;
  assert.deepEqual(
    [video.codec_type, video.codec_name, video.width, video.height, video.avg_frame_rate,
      video.nb_frames, video.pix_fmt, video.color_space, video.color_primaries, video.color_transfer],
    ['video', 'h264', 1920, 1080, '30/1', '2400', 'yuv420p', 'bt709', 'bt709', 'bt709'],
  );
  assert.deepEqual([audio.codec_type, audio.codec_name, audio.tags.language, audio.sample_rate],
    ['audio', 'aac', 'eng', '48000']);
  assert.deepEqual([subtitle.codec_type, subtitle.codec_name, subtitle.tags.language],
    ['subtitle', 'mov_text', 'eng']);
  for (const { duration } of [format, video, audio]) assert.equal(Number(duration), 80);
});

test('embedded and burned-in subtitles match the SRT for all 16 scenes', media, () => {
  const sidecar = read(release + '.en.srt');
  const embedded = execFileSync('ffmpeg', [
    '-v', 'error', '-i', mp4, '-map', '0:s:0', '-f', 'srt', 'pipe:1',
  ], { encoding: 'utf8', env });
  const entries = cues(sidecar);
  assert.deepEqual(cues(embedded), entries);
  const lines = read(cut + 'lines.txt').trim().split(/\r?\n/);
  assert.equal(entries.length, 16);
  assert.equal(lines.length, 16);
  for (const [index, entry] of entries.entries()) {
    const { number, start, end, lines: captionLines } = entry;
    assert.equal(number, index + 1);
    assert.ok(start >= index * 5000 && end <= (index + 1) * 5000);
    assert.ok(end - start >= 2000 && end - start >= lines[index].length * 50);
    assert.ok(captionLines.length >= 1 && captionLines.length <= 2);
    assert.ok(captionLines.every(line => line.length > 0 && line.length <= 42));
    assert.equal(captionLines.join(' '), lines[index]);
    assert.ok(doc.includes(lines[index]));
  }

  // Render the sidecar independently and check the actual caption band at every frame.
  const band = 'crop=1920:160:0:920,scale=240:20:flags=area,format=gray';
  const style = 'FontName=Segoe UI,FontSize=18,Bold=1,Outline=1.4,Shadow=0,MarginV=16';
  const captionBand = (input, filter) => execFileSync('ffmpeg', [
    '-v', 'error', ...input, '-an', '-sn', '-vf', filter, '-pix_fmt', 'gray',
    '-f', 'rawvideo', 'pipe:1',
  ], { cwd: path('../../../outputs/'), env, maxBuffer: 16 * 1024 * 1024 });
  const reference = captionBand(
    ['-f', 'lavfi', '-i', 'color=c=0x090f19:s=1920x1080:r=30:d=80'],
    "subtitles=AgentPay-Guard-v6.5.en.srt:force_style='" + style + "'," + band,
  );
  const burned = captionBand(['-i', mp4], band);
  const pixels = 240 * 20;
  assert.equal(burned.length, 2400 * pixels);
  assert.equal(reference.length, burned.length);
  let activeFrames = 0;
  for (let frame = 0; frame < 2400; frame++) {
    let error = 0;
    let signal = 0;
    for (let idx = frame * pixels; idx < (frame + 1) * pixels; idx++) {
      const expected = Math.max(0, reference[idx] - 36);
      const actual = Math.max(0, burned[idx] - 36);
      signal += expected;
      error += Math.abs(expected - actual);
    }
    if (signal > 0) activeFrames++;
    assert.ok(error <= Math.max(80, signal * 0.12), 'Burned-in caption mismatch at frame ' + frame);
  }
  assert.ok(activeFrames > 1200 && activeFrames < 2400);
});

test('recorded Soroban drills and the current Chaos model support the results shown', media, async () => {
  const run = JSON.parse(read(cut + 'drills.json'));
  assert.equal(run.ok, true);
  assert.equal(run.blockedCount, 10);
  assert.equal(run.totalCount, 10);
  assert.equal(run.drills.length, 10);
  assert.equal(new Set(run.drills.map(drill => drill.id)).size, 10);
  assert.ok(run.drills.every(drill => drill.blocked && drill.verdict === drill.expected));
  assert.ok(doc.includes(run.ledger.toLocaleString('en-US')));

  const { runChaosSuite } = await import('../live/chaos.mjs');
  const chaos = await runChaosSuite();
  assert.deepEqual(
    [chaos.ok, chaos.passedCount, chaos.totalCount, chaos.unrecoveredLossStroops, chaos.lostReceipts, chaos.capOverruns],
    [true, 12, 12, '0', 0, 0],
  );
  assert.equal(new Set(chaos.scenarios.map(scenario => scenario.id)).size, 12);
  assert.ok(chaos.scenarios.every(scenario => scenario.pass));
});

test('decoded release holds each illustrated scene for 150 frames', media, () => {
  const frames = execFileSync('ffmpeg', [
    '-v', 'error', '-i', mp4, '-map', '0:v:0',
    '-vf', "select='eq(mod(n,150),0)+eq(mod(n,150),149)',crop=1920:870:0:0,scale=64:32,format=gray",
    '-fps_mode', 'passthrough', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1',
  ], { env });
  const frameSize = 64 * 32;
  const frame = n => frames.subarray(n * frameSize, (n + 1) * frameSize);
  const difference = (a, b) =>
    a.reduce((sum, value, index) => sum + Math.abs(value - b[index]), 0) / frameSize;
  assert.equal(frames.length, 32 * frameSize);
  for (let index = 0; index < 16; index++) {
    assert.ok(difference(frame(index * 2), frame(index * 2 + 1)) < 1, 'Scene changed early');
    if (index > 0) {
      assert.ok(difference(frame(index * 2 - 1), frame(index * 2)) > 2, 'Missing visual cut');
    }
  }
  const [grid] = probe(path(cut + 'grid65.jpg')).streams;
  assert.deepEqual([grid.codec_name, grid.width, grid.height], ['mjpeg', 1950, 1110]);
});

test('decoded release audio meets the integrated loudness and true peak targets', media, () => {
  const result = spawnSync('ffmpeg', [
    '-hide_banner', '-nostats', '-i', mp4, '-map', '0:a:0',
    '-af', 'loudnorm=print_format=json', '-f', 'null', '-',
  ], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  const measured = JSON.parse(result.stderr.match(/\{\s*"input_i"[\s\S]+?\}/)?.[0] ?? '{}');
  const integrated = Number(measured.input_i);
  assert.ok(integrated >= -16 && integrated <= -14, 'Integrated LUFS ' + integrated);
  const truePeak = Number(measured.input_tp);
  assert.ok(Number.isFinite(truePeak) && truePeak <= -1, 'True peak dBTP ' + truePeak);
});

test('documentation distinguishes the flagship and USDC evidence and links the recorded transactions', () => {
  const { txs, vault, httpX402UsdcVault: usdc, invoices, comparison } = evidence;
  assert.equal(new Set(comparison.cases.map(entry => entry.ledger)).size, 1);
  assert.deepEqual(comparison.cases.map(entry => entry.verdict),
    ['ACCEPT', 'MandateMismatch (#16)', 'MandateMismatch (#16)']);
  assert.equal(usdc.settlePayer, usdc.contractId);
  assert.equal(usdc.zeroBalanceConfirmedBeforeAndAfter, true);
  for (const id of [vault.contractId, txs.registerMandate, txs.spendKeptInvoice, txs.ownerCancelInvoice,
    txs.merchantRefundInvoice, txs.x402SmartAccountTransfer, usdc.contractId, usdc.sdexSwapTxHash,
    txs.createUsdcVault, usdc.settleTxHash]) {
    assert.ok(doc.includes('/' + id + ')'), id);
  }
  assert.ok(doc.includes(comparison.cases[0].ledger.toLocaleString('en-US')));
  assert.ok(doc.includes(invoices.x402SmartAccount.minResourceFeeStroops.toLocaleString('en-US')));
  assert.match(doc, /HTTP 402 → 200 OK/);
  assert.match(doc, /0 XLM \/ 0 USDC/);
  assert.match(doc, /InvoiceCancelled \(#26\)/);
  assert.match(doc, /InvoiceAlreadyRefunded \(#23\)/);
  assert.match(doc, /50,000-stroop/);
  assert.match(doc, /CA7BE5CF…/);
  assert.match(doc, /0\.01 Circle Testnet USDC/);
  assert.match(doc, /cancel_invoice/);
  assert.match(doc, /saves `txHash` before submission/);
  assert.match(doc, /12 Full-Stack Chaos Simulations held with 0 stroops lost/);
  assert.match(doc, /Browser Test Wallet with no extension/);
  assert.match(doc, /180-step Rust contract invariant test/);
  assert.match(doc.replace(/\s+/g, ' '), /External human developer pilot participants are \*\*0\*\*/);
});
