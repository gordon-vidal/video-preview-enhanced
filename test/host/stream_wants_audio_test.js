'use strict';
// Compare's demand-driven sound (src/ts/decode/stream wantsAudio): a muted tile spawns no sound ffmpeg, sends no sound, has no
// half-second picture cap for sound and no sound term in the link budget; it starts sound mid-stream when it becomes
// the sound tile, and a seek back into history kept while it was muted does not play silent. No ffmpeg runs.
const { finish } = require('../lib/finish');
const assert = require('assert');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { EncodedStream } = require('../../src/stream');
const { AUDIO_RATE } = require('../../src/stream-buffer');

const idr = Buffer.from([0, 0, 1, 9, 0xf0, 0, 0, 1, 0x67, 0x11, 0, 0, 1, 0x68, 0x11, 0, 0, 1, 0x65, 0x11]);
const inter = Buffer.from([0, 0, 1, 9, 0xf0, 0, 0, 1, 0x41, 0x22]);

function make() {
  const posted = [];
  const launches = [];
  const s = new EncodedStream({
    tools: {}, file: 'x.mkv', post: (m) => posted.push(m), log: () => {}, remote: false, maxHeight: 1080, warm: false,
    encoder: 'libx264', cpuEncoder: 'libx264', audioEncoder: 'libopus', allowOverlap: false,
    probed: { duration: 60, video: { index: 0, codec: 'hevc', width: 1920, height: 1080, fps: 30 }, audio: { index: 1 } },
  });
  s.launch = (t, audio = false, o = {}) => {
    const proc = new EventEmitter();
    Object.assign(proc, { t, audio, exact: !!o.exactAudio, stdout: new PassThrough(), exitCode: null, signalCode: null,
      err: { text: '' }, kills: [] });
    proc.kill = (signal) => { proc.kills.push(signal); proc.signalCode = signal; };
    launches.push(proc);
    return proc;
  };
  const batches = () => posted.filter((m) => m.type === 'batch');
  const quiet = () => { s.lastSpawnAt = -Infinity; s.lastSeekAt = -Infinity; };
  return { s, posted, launches, batches, quiet };
}
const sound = (launches) => launches.filter((p) => p.audio);

{ // A muted tile: no sound ffmpeg, no sound sent, no fps/2 picture cap, no sound in the link budget.
  const { s, launches, batches } = make();
  s.handle({ type: 'open', wantsAudio: false, view: { w: 960, h: 540 } });
  assert.deepStrictEqual(launches.map((p) => p.audio), [false], 'only the picture ffmpeg starts');
  s.proc.stdout.write(Buffer.concat([idr, ...Array(40).fill(inter)]));
  s.more({ gen: 0 });
  const b = batches().pop();
  assert.ok(b, 'the picture goes out without waiting for sound');
  assert.deepStrictEqual([b.video.length > 15, b.audio.length], [true, 0], 'no half-second cap: sound does not pace this tile');
  const pcm = [];
  s.link.onSample = (_m, _ts, p) => { pcm.push(p); return null; };
  s.adapt({ gen: 0 });
  assert.deepStrictEqual(pcm, [0], 'the link budget has no sound share');
  s.handle({ type: 'config', video: 'webcodecs', audio: 'opus' });
  assert.strictEqual(s.buf.hasAudio, true, 'hasAudio is untouched (the page still configures its sound path)');
}

{ // Becoming the sound tile starts sound at the page's playhead, exact; muting again stops it; the clip keeps hasAudio.
  const { s, launches } = make();
  s.handle({ type: 'open', wantsAudio: false, view: { w: 960, h: 540 } });
  s.proc.stdout.write(Buffer.concat([idr, ...Array(59).fill(inter)]));
  s.handle({ type: 'wantsAudio', on: true, t: 1.25 });
  const [a] = sound(launches);
  assert.ok(a, 'a sound ffmpeg starts mid-stream');
  assert.deepStrictEqual([a.t, a.exact, s.aNext], [1.25, true, 1.25 * AUDIO_RATE]);
  assert.strictEqual(s.audioEnded, false);
  s.handle({ type: 'wantsAudio', on: false });
  assert.deepStrictEqual([a.kills, s.audioProc, s.audioEnded, s.buf.hasAudio], [['SIGKILL'], null, true, true]);
  s.handle({ type: 'wantsAudio', on: false });
  assert.strictEqual(sound(launches).length, 1, 'no change, nothing starts');
}

{ // A failed sound path stays off: wantsAudio never turns it back on.
  const { s, launches } = make();
  s.handle({ type: 'open', view: { w: 960, h: 540 } });
  assert.strictEqual(sound(launches).length, 1, 'the sound tile (default) starts its sound with the picture');
  s.audioEncoder = null;
  s.audioFailed('broken');
  s.handle({ type: 'wantsAudio', on: false });
  s.handle({ type: 'wantsAudio', on: true, t: 0.5 });
  assert.strictEqual(sound(launches).length, 1, 'no sound ffmpeg after the sound failed');
  assert.strictEqual(s.buf.hasAudio, false);
}

{ // Seek back after the toggle: history kept while muted has no sound, so a seek into it starts ffmpeg again.
  const { s, launches, quiet } = make();
  s.handle({ type: 'open', wantsAudio: false, view: { w: 960, h: 540 } });
  s.proc.stdout.write(Buffer.concat([idr, ...Array(89).fill(inter)]));
  s.more({ gen: 0 });
  quiet();
  s.seek({ gen: 1, t: 20 });
  assert.strictEqual(s.buf.regions.length, 1, 'the muted stretch is kept as a region');
  assert.strictEqual(s.buf.regions[0].audio, false);
  s.handle({ type: 'wantsAudio', on: true, t: 20 });
  const before = launches.length;
  quiet();
  s.seek({ gen: 2, t: 1 });
  const fresh = launches.slice(before);
  assert.ok(fresh.some((p) => !p.audio) && fresh.some((p) => p.audio), 'picture and sound start again: no silent replay');
  assert.strictEqual(s.restored, false);

  // Still muted: the same region is fine to play from memory.
  const m = make();
  m.s.handle({ type: 'open', wantsAudio: false, view: { w: 960, h: 540 } });
  m.s.proc.stdout.write(Buffer.concat([idr, ...Array(89).fill(inter)]));
  m.s.more({ gen: 0 });
  m.quiet();
  m.s.seek({ gen: 1, t: 20 });
  const n = m.launches.length;
  m.quiet();
  m.s.seek({ gen: 2, t: 1 });
  assert.strictEqual(m.launches.length, n, 'a muted tile replays its muted history from memory');
  assert.strictEqual(m.s.restored, true);
}

{ // Sound that starts mid-stream cannot serve a seek back before it: the live buffer is not reused silently.
  const { s, launches, quiet } = make();
  s.handle({ type: 'open', wantsAudio: false, view: { w: 960, h: 540 } });
  s.proc.stdout.write(Buffer.concat([idr, ...Array(89).fill(inter)]));
  s.handle({ type: 'wantsAudio', on: true, t: 2 });
  const before = launches.length;
  quiet();
  s.seek({ gen: 1, t: 0.5 });
  assert.ok(launches.slice(before).some((p) => p.audio), 'the seek back restarts with sound');
}

{ // Becoming the sound tile during a deferred start spawns only one sound ffmpeg (no orphaned process).
  const { s, launches } = make();
  s.handle({ type: 'open', wantsAudio: false, view: { w: 960, h: 540 } });
  // Immediate seek inside the throttle window defers spawn via startTimer (proc is null).
  s.seek({ gen: 1, t: 10 });
  assert.ok(s.startTimer && !s.proc, 'seek start is deferred');
  const before = sound(launches).length;
  s.handle({ type: 'wantsAudio', on: true, t: 10 });
  assert.strictEqual(sound(launches).length, before, 'does not spawn a second audio process before spawnNow');
  s.spawnNow();
  assert.strictEqual(sound(launches).length, before + 1, 'exactly one audio process starts with the deferred spawn');
  // Calling spawnAudio again stops the prior audioProc instead of leaking it.
  const first = s.audioProc;
  s.spawnAudio(10.5, true);
  assert.deepStrictEqual(first.kills, ['SIGKILL'], 'previous audioProc is killed on respawn');
  s.dispose();
}

finish();
