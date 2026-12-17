import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runChaosSuite } from '../live/chaos.mjs';

const path = relative => fileURLToPath(new URL(relative, import.meta.url));
const cut = path('../../video/cut66/');
const outputDir = path('../../../outputs/');
const release = 'AgentPay-Guard-v6.6';
const mp4 = outputDir + release + '.mp4';
const srt = outputDir + release + '.en.srt';
const grid = cut + 'grid66.jpg';
const read = file => readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
const doc = read(path('../docs/demo-v6.md'));
const evidence = JSON.parse(read(path('../docs/evidence-v64-flagship.json')));
// The release media and sibling video project may be absent from a source ZIP.
const sourceOnly = !process.env.APG_REQUIRE_DEMO66 && ![cut, mp4, srt].some(existsSync);
const media = { skip: sourceOnly && 'Demo release artifacts live outside the source checkout' };
const env = { ...process.env, AV_LOG_FORCE_NOCOLOR: '1' };

function probe(target) {
  return JSON.parse(execFileSync('ffprobe', [
    '-v', 'error', '-show_streams', '-show_format', '-of', 'json', target,
  ], { encoding: 'utf8', env }));
}

function milliseconds(stamp) {
  assert.match(stamp, /^\d\d:\d\d:\d\d,\d\d\d$/);
  const [hours, minutes, seconds, millis] = stamp.split(/[:,]/).map(Number);
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + millis;
}

function cues(source) {
  return source.trim().split(/\r?\n\r?\n/).map(entry => {
    const [index, timing, ...lines] = entry.split(/\r?\n/);
    const stamps = timing.split(' --> ');
    assert.equal(stamps.length, 2);
    const [start, end] = stamps.map(milliseconds);
    return { index: Number(index), start, end, lines };
  });
}

test('MP4 runs for exactly 80.000 seconds at 1080p30 with English sound and subtitles', media, () => {
  for (const artifact of [mp4, srt, grid]) assert.ok(existsSync(artifact), artifact);
  const { streams, format } = probe(mp4);
  assert.equal(streams.length, 3);
  const [video, audio, subtitles] = streams;
  assert.deepEqual(
    [video.codec_name, video.width, video.height, video.avg_frame_rate, video.nb_frames, video.pix_fmt],
    ['h264', 1920, 1080, '30/1', '2400', 'yuv420p'],
  );
  assert.deepEqual(
    [video.color_space, video.color_primaries, video.color_transfer], ['bt709', 'bt709', 'bt709'],
  );
  assert.deepEqual([audio.codec_name, audio.tags.language, audio.sample_rate], ['aac', 'eng', '48000']);
  assert.deepEqual([subtitles.codec_name, subtitles.tags.language], ['mov_text', 'eng']);
  for (const item of [video, audio, format]) assert.equal(item.duration, '80.000000');
  const [sheet] = probe(grid).streams;
  assert.deepEqual([sheet.codec_name, sheet.width, sheet.height], ['mjpeg', 1950, 1110]);
});

test('decoded AAC meets integrated EBU R128 loudness and true peak targets', media, () => {
  const measurement = spawnSync('ffmpeg', [
    '-hide_banner', '-i', mp4, '-map', '0:a:0',
    '-af', 'loudnorm=print_format=json', '-f', 'null', '-',
  ], { encoding: 'utf8', env });
  assert.equal(measurement.status, 0, measurement.stderr || measurement.error?.message);
  const match = measurement.stderr.match(/\{\s*"input_i"[\s\S]+?\}/);
  assert.ok(match, 'Missing loudness report');
  const report = JSON.parse(match[0]);
  const integrated = Number(report.input_i);
  const peak = Number(report.input_tp);
  assert.ok(Number.isFinite(integrated) && Math.abs(integrated + 16) <= 1.5, integrated + ' LUFS');
  assert.ok(Number.isFinite(peak) && peak < -1, peak + ' dBTP');
});

test('English SRT matches the authoring script and the embedded track', media, () => {
  const source = read(srt);
  const entries = cues(source);
  const narration = read(cut + 'lines.txt').trim().split(/\r?\n/);
  const embedded = execFileSync('ffmpeg', [
    '-v', 'error', '-i', mp4, '-map', '0:s:0', '-f', 'srt', 'pipe:1',
  ], { encoding: 'utf8', env });
  assert.deepEqual(cues(embedded), entries);
  assert.equal(entries.length, 16);
  assert.equal(narration.length, entries.length);
  for (const [i, { index, start, end, lines }] of entries.entries()) {
    assert.equal(index, i + 1);
    assert.ok(start >= i * 5000 && end <= (i + 1) * 5000);
    assert.ok(end - start >= Math.max(2000, narration[i].length * 50));
    assert.ok(lines.length <= 2 && lines.every(line => line.length > 0 && line.length <= 42));
    assert.equal(lines.join(' '), narration[i]);
  }
});

test('all open captions are visible at cue midpoints', media, () => {
  const band = 'crop=1920:130:0:940,scale=240:16:flags=area,format=gray';
  const selection = "select='eq(mod(n,150),75)'";
  const style = 'FontName=Segoe UI,FontSize=18,Bold=1,Outline=1.4,Shadow=0,MarginV=7';
  const extract = (input, filter) => execFileSync('ffmpeg', [
    '-v', 'error', ...input, '-an', '-sn', '-vf', filter, '-fps_mode', 'passthrough',
    '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1',
  ], { cwd: outputDir, env });
  const expected = extract(
    ['-f', 'lavfi', '-i', 'color=c=0x0a1320:s=1920x1080:r=30:d=80'],
    selection + ',subtitles=' + release + ".en.srt:force_style='" + style + "'," + band,
  );
  const actual = extract(['-i', mp4], selection + ',' + band);
  const size = 240 * 16;
  assert.equal(expected.length, 16 * size);
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < 16; i++) {
    let error = 0;
    let signal = 0;
    for (let offset = i * size; offset < (i + 1) * size; offset++) {
      const target = Math.max(0, expected[offset] - 40);
      signal += target;
      error += Math.abs(target - Math.max(0, actual[offset] - 40));
    }
    assert.ok(signal > 1000 && error < signal * 0.18, 'Open caption mismatch in scene ' + (i + 1));
  }
});

test('documentation ties real Testnet records to the release and discloses zero external pilots', () => {
  for (const id of [evidence.vault.contractId, evidence.httpX402UsdcVault.contractId,
    evidence.httpX402UsdcVault.settleTxHash, evidence.txs.ownerCancelInvoice,
    evidence.txs.merchantRefundInvoice, evidence.txs.registerMandate]) {
    assert.ok(doc.includes('/' + id + ')'), id);
  }
  assert.match(doc, /0 external human pilot participants/);
  assert.match(doc, /12 local Chaos checks and reports that the other 19 require Testnet/);
  assert.deepEqual(evidence.comparison.cases.map(entry => entry.verdict),
    ['ACCEPT', 'MandateMismatch (#16)', 'MandateMismatch (#16)']);
});

test('demo receipt fault triggers the real local tripwire and restoring returns to 12/12', async () => {
  const fault = 'split-brain-stream-drop';
  const injected = await runChaosSuite({ injectFault: fault });
  assert.equal(injected.passedCount, 11);
  assert.equal(injected.lostReceipts, 1);
  assert.equal(injected.scenarios.find(scenario => scenario.id === fault)?.pass, false);
  const restored = await runChaosSuite();
  assert.deepEqual(
    [restored.ok, restored.passedCount, restored.totalCount, restored.unrecoveredLossStroops,
      restored.lostReceipts, restored.capOverruns], [true, 12, 12, '0', 0, 0],
  );
});
