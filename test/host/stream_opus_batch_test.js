'use strict';
// node test/host/stream_opus_batch_test.js: Opus batches after the sound ffmpeg ended (src/ts/decode/stream/batch.ts,
// SeekHistoryBuffer.takeAudio). Every Opus item resends ~80 ms of decoder warm-up, so a picture that trails the sound
// must not pull it out a frame at a time: only the true final remainder may be shorter than half a second. No ffmpeg runs.
const { finish } = require('../lib/finish');
const assert = require('assert');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { EncodedStream, OPUS_KBPS } = require('../../src/stream');
const { AUDIO_RATE } = require('../../src/stream-buffer');

const FPS = 30;
const PRE_SKIP = 312;
const PACKET_BYTES = 240; // 20 ms at 96 kb/s, the sound ffmpeg's -b:a 96k
const HEAD_BYTES = 19; // each Opus item carries its OpusHead, as the remote stream test counts it

const idr = Buffer.from([0, 0, 1, 9, 0xf0, 0, 0, 1, 0x67, 0x11, 0, 0, 1, 0x68, 0x11, 0, 0, 1, 0x65, 0x11]);
const inter = Buffer.from([0, 0, 1, 9, 0xf0, 0, 0, 1, 0x41, 0x22]);

/** One Ogg page with lacing for `packets`; `last` marks the end of the stream with granule `granule`. */
function oggPage(packets, { flags = 0, granule = 0n } = {}) {
  const lacing = [];
  for (const p of packets) {
    let n = p.length;
    while (n >= 255) { lacing.push(255); n -= 255; }
    lacing.push(n);
  }
  assert.ok(lacing.length <= 255);
  const header = Buffer.alloc(27);
  header.write('OggS', 0, 'ascii');
  header[5] = flags;
  header.writeBigUInt64LE(granule, 6);
  header[26] = lacing.length;
  return Buffer.concat([header, Buffer.from(lacing), ...packets]);
}

/** `count` 20 ms CELT packets of PACKET_BYTES as libopus writes them to Ogg, ending the stream. */
function opusStream(count) {
  const head = Buffer.alloc(19);
  head.write('OpusHead', 0, 'ascii');
  head[8] = 1;
  head[9] = 2;
  head.writeUInt16LE(PRE_SKIP, 10);
  head.writeUInt32LE(48000, 12);
  const pages = [oggPage([head], { flags: 2 }), oggPage([Buffer.from('OpusTags\0\0\0\0\0\0\0\0', 'ascii')])];
  const packets = Array.from({ length: count }, (_, i) => Buffer.alloc(PACKET_BYTES, i & 0xff).fill(31 << 3, 0, 1));
  for (let i = 0; i < count; i += 100) {
    const end = Math.min(count, i + 100);
    const last = end === count;
    pages.push(oggPage(packets.slice(i, end), last ? { flags: 4, granule: BigInt(end * 960) } : { granule: BigInt(end * 960) }));
  }
  return Buffer.concat(pages);
}

function make() {
  const posted = [];
  const launches = [];
  const s = new EncodedStream({
    tools: {}, file: 'x.mkv', post: (m) => posted.push(m), log: () => {}, remote: true, maxHeight: 1080, warm: false,
    encoder: 'libx264', cpuEncoder: 'libx264', audioEncoder: 'libopus', allowOverlap: false,
    probed: { duration: 60, video: { index: 0, codec: 'hevc', width: 1920, height: 1080, fps: FPS }, audio: { index: 1 } },
  });
  s.launch = (t, audio = false) => {
    const proc = new EventEmitter();
    Object.assign(proc, { t, audio, stdout: new PassThrough(), exitCode: null, signalCode: null, err: { text: '' }, kills: [] });
    proc.kill = (signal) => { proc.kills.push(signal); proc.signalCode = signal; };
    launches.push(proc);
    return proc;
  };
  const batches = () => posted.filter((m) => m.type === 'batch');
  return { s, launches, batches };
}

/** What the page receives in Opus items: their spans, their bytes on the wire, and the payload rate. */
function opusItems(batches) {
  const items = batches.flatMap((b) => b.audio);
  for (const a of items) assert.strictEqual(a.kind, 'opus');
  const bytes = items.reduce((n, a) => n + a.packets.reduce((x, p) => x + p.length, HEAD_BYTES), 0);
  const samples = items.reduce((n, a) => n + a.samples, 0);
  return { items, bytes, samples, kbps: (bytes * 8) / (samples / AUDIO_RATE) / 1000 };
}

/** Sound continues where the last item stopped, and every item but the last is at least half a second. */
function assertWholeItems(items, total, name) {
  let at = 0;
  items.forEach((a, i) => {
    assert.ok(Math.abs(a.t - at / AUDIO_RATE) < 1e-9, `${name}: item ${i} starts at ${a.t} s, expected ${at / AUDIO_RATE} s`);
    if (i < items.length - 1)
      assert.ok(a.samples >= AUDIO_RATE / 2, `${name}: item ${i} of ${items.length} is ${a.samples} samples (not the final remainder)`);
    at += a.samples;
  });
  assert.strictEqual(at, total, `${name}: every sample sent once`);
}

// The sound ffmpeg ended with all its sound queued; the picture arrives one frame per page request, then ends.
for (const { name, packets, seconds } of [
  { name: 'picture trails the sound', packets: 175, seconds: 4 },
  { name: 'sound outlasts the picture', packets: 300, seconds: 2 },
]) {
  const { s, launches, batches } = make();
  s.handle({ type: 'open', view: { w: 960, h: 540 } });
  const video = launches.find((p) => !p.audio);
  const sound = launches.find((p) => p.audio);
  assert.ok(video && sound, 'picture and sound ffmpeg started');
  sound.stdout.write(opusStream(packets));
  sound.emit('close', 0, null);
  assert.strictEqual(s.audioEnded, true, 'the sound producer reached EOF');
  const aEnd = packets * 960 - PRE_SKIP;
  assert.strictEqual(s.aEnd, aEnd);
  video.stdout.write(idr);
  s.more({ gen: 0 });
  for (let frame = 1; frame < seconds * FPS; frame++) {
    video.stdout.write(inter);
    s.more({ gen: 0 });
  }
  video.emit('close', 0, null);
  assert.strictEqual(s.videoEnded, true);
  for (let i = 0; i < 40 && !batches().some((b) => b.eof); i++) s.more({ gen: 0 });
  assert.ok(batches().some((b) => b.eof), `${name}: the stream ends`);
  const { items, bytes, samples, kbps } = opusItems(batches());
  console.log(`${name}: ${items.length} Opus items, ${samples} samples, ${bytes} bytes, ${kbps.toFixed(3)} kb/s; shortest non-final ${Math.min(...items.slice(0, -1).map((a) => a.samples))} samples`);
  assertWholeItems(items, aEnd, name);
  // The packets' own rate plus one OpusHead and at most 5 warm-up packets per half-second item.
  const packetKbps = (PACKET_BYTES * 8 * 50) / 1000;
  assert.ok(kbps <= packetKbps * (1 + (HEAD_BYTES + 5 * PACKET_BYTES) / (PACKET_BYTES * 25)), `${name}: payload ${kbps.toFixed(3)} kb/s`);
  assert.ok(kbps < OPUS_KBPS, `${name}: payload ${kbps.toFixed(3)} kb/s stays under ${OPUS_KBPS} kb/s`);
  assert.deepStrictEqual(batches().filter((b) => !b.video.length && !b.audio.length && !b.eof), [], `${name}: no empty replies`);
  s.dispose();
}

{ // Short of a half second and no new picture: the reply waits for the picture instead of sending a sliver of sound.
  const { s, launches, batches } = make();
  s.handle({ type: 'open', view: { w: 960, h: 540 } });
  const video = launches.find((p) => !p.audio);
  const sound = launches.find((p) => p.audio);
  sound.stdout.write(opusStream(175));
  sound.emit('close', 0, null);
  video.stdout.write(idr);
  s.more({ gen: 0 });
  for (let frame = 1; frame < 30; frame++) {
    video.stdout.write(inter);
    s.more({ gen: 0 });
  }
  const lead = (s.vNext / FPS + 2) * AUDIO_RATE;
  assert.ok(s.aNext > lead - AUDIO_RATE / 2 && s.aNext < s.aEnd, 'the sound is paced by the picture, with more queued');
  let held = false;
  for (let i = 0; i < FPS && !held; i++) {
    video.stdout.write(inter);
    s.more({ gen: 0 });
    const { audio } = batches().at(-1);
    assert.ok(audio.every((a) => a.samples >= AUDIO_RATE / 2), `a ${audio[0]?.samples}-sample sound item for one frame`);
    held = !audio.length;
  }
  assert.ok(held && s.aNext < Math.round(lead + AUDIO_RATE), 'a frame went out with its share of sound held back');
  const sent = batches().length;
  s.more({ gen: 0 });
  assert.strictEqual(batches().length, sent, 'no reply until a frame or half a second of sound is due');
  assert.ok(s.waiting, 'the request stays open');
  video.stdout.write(inter);
  assert.strictEqual(batches().length, sent + 1, 'the next frame answers it');
  s.dispose();
}

{ // A restored region with its sound producer gone plays its kept sound in half seconds, then the region's remainder.
  const { s, launches, batches } = make();
  s.handle({ type: 'open', view: { w: 960, h: 540 } });
  s.handle({ type: 'config', video: 'webcodecs', audio: 'opus' });
  const video = launches.find((p) => !p.audio);
  const sound = launches.find((p) => p.audio);
  const packets = 175;
  sound.stdout.write(opusStream(packets));
  video.stdout.write(Buffer.concat([idr, ...Array(3 * FPS - 1).fill(inter)]));
  s.more({ gen: 0 });
  s.lastSpawnAt = -Infinity;
  s.lastSeekAt = -Infinity;
  s.seek({ gen: 1, t: 20 });
  assert.strictEqual(s.buf.regions.length, 1, 'the played stretch is kept as a region');
  s.lastSpawnAt = -Infinity;
  s.lastSeekAt = -Infinity;
  const before = batches().length;
  const spawned = launches.length;
  s.seek({ gen: 2, t: 0 });
  assert.deepStrictEqual([s.restored, s.audioProc, launches.length], [true, null, spawned], 'played from memory');
  for (let i = 0; i < 3 * FPS && s.aNext < s.aEnd; i++) s.more({ gen: 2, videoUntil: 0 });
  const { items, samples, kbps } = opusItems(batches().slice(before).filter((b) => b.gen === 2));
  console.log(`restored region: ${items.length} Opus items, ${samples} samples, ${kbps.toFixed(3)} kb/s; shortest non-final ${Math.min(...items.slice(0, -1).map((a) => a.samples))} samples`);
  assertWholeItems(items, packets * 960 - PRE_SKIP, 'restored region');
  s.dispose();
}

// The page asks with a small byte limit (64 KiB paused prefetch, 1 before its first frame) once the picture has ended:
// the sound still goes out in half seconds, never an early end-of-stream or a request left open with sound queued.
for (const limit of [64 * 1024, 1]) {
  for (const ended of [true, false]) {
    const name = `limit ${limit}, sound ${ended ? 'ended' : 'still running'}`;
    const { s, launches, batches } = make();
    s.handle({ type: 'open', view: { w: 960, h: 540 } });
    const video = launches.find((p) => !p.audio);
    const sound = launches.find((p) => p.audio);
    const packets = 300;
    sound.stdout.write(opusStream(packets));
    if (ended) sound.emit('close', 0, null);
    video.stdout.write(Buffer.concat([idr, ...Array(FPS - 1).fill(inter)]));
    video.emit('close', 0, null);
    for (let i = 0; i < 4 && s.vNext < FPS; i++) s.more({ gen: 0 });
    assert.deepStrictEqual([s.videoEnded, s.vNext], [true, FPS], `${name}: the picture is sent and ended`);
    const aEnd = packets * 960 - PRE_SKIP;
    assert.ok(aEnd - s.aNext > AUDIO_RATE, `${name}: over a second of sound is still queued (${aEnd - s.aNext} samples)`);
    for (let i = 0; i < 40 && !batches().some((b) => b.eof); i++) {
      const sent = batches().length;
      s.more({ gen: 0, limit });
      if (batches().length === sent) break;
    }
    if (!ended) {
      assert.ok(aEnd - s.aNext < AUDIO_RATE / 2, `${name}: only the sliver short of half a second waits (${aEnd - s.aNext} samples left)`);
      assert.ok(!batches().some((b) => b.eof), `${name}: no end-of-stream while the sound runs`);
      sound.emit('close', 0, null);
      for (let i = 0; i < 4 && !batches().some((b) => b.eof); i++) s.more({ gen: 0, limit });
    }
    assert.ok(batches().some((b) => b.eof), `${name}: the stream ends`);
    const { items } = opusItems(batches());
    assertWholeItems(items, aEnd, name);
    s.dispose();
  }
}

finish();
