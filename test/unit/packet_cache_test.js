'use strict';
// media/engine/packet-cache.ts: the H.264 packets a remote Live transcode page keeps for paused seeks and steps back.
// find() answers with one ReplayPlan: prefix (to the picture landed on) + continuation, from one GOP copy.

const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { PacketCache, trimSound } = require('../../media/dist/engine-core');

/** The Live transcode (-bf 0): what arrived of an open GOP are its frames so far. */
const create = (o = {}) => new PacketCache({ order: 'monotonic', ...o });
/** Direct Stream (the source's own packets, B-frames possible). */
const direct = (o = {}) => new PacketCache({ order: 'unknown', ...o });
const frames = (ps) => ps.map((p) => Math.round(p.t * FPS));
const all = (plan) => [...plan.prefix, ...plan.continuation];

const FPS = 15;
const at = (i) => i / FPS;
/** A read of the host stream: frames [from, to), a keyframe every `gop` frames counted from `from`. */
function read(cache, gen, from, to, gop = 30, size = 1000) {
  for (let i = from; i < to; i++) {
    const key = (i - from) % gop === 0;
    cache.add(gen, { t: at(i), key, idr: key, data: new Uint8Array(key ? size * 4 : size) });
  }
}

let n = 0;
function test(name, fn) { fn(); n++; console.log(`ok - ${name}`); }

test('a step back into a received GOP is served from the packets, from its keyframe to the target', () => {
  const c = create();
  read(c, 1, 0, 90);
  // Step back from frame 50 by one: the engine seeks half a frame before 50.
  const hit = c.find(at(50) - 0.5 / FPS);
  assert.ok(hit);
  assert.equal(hit.keyT, at(30));
  assert.equal(hit.frameT, at(49));
  assert.equal(hit.prefix.length, 20); // 30..49
  assert.equal(hit.prefix[0].key, true);
  assert.deepEqual(frames(hit.continuation), [50, 51, 52, 53, 54, 55, 56, 57, 58, 59]);
});

test("a step back from a GOP's keyframe lands on the previous GOP's last frame", () => {
  const c = create();
  read(c, 1, 0, 60);
  // On frame 30 (a keyframe), one back: the engine seeks half a frame before it, after frame 29.
  const hit = c.find(at(30) - 0.5 / FPS);
  assert.equal(hit.keyT, at(0));
  assert.equal(hit.frameT, at(29));
  // A GOP whose read stopped before its last frame does not claim the time after it.
  const d = create();
  read(d, 1, 0, 25);
  assert.equal(d.find(at(30) - 0.5 / FPS), null);
});

test('a landing decided past its GOP takes the GOPs that follow it, up to the deciding picture', () => {
  const c = create();
  read(c, 1, 0, 90);
  const until = (i) => (t) => t >= at(i) - 1e-6;
  const back = c.find(at(30) - 0.5 / FPS, undefined, until(30));
  assert.equal(back.frameT, at(29));
  assert.deepEqual(frames(back.continuation), [30], 'the keyframe stepped back from proves frame 29 is the one before');
  assert.deepEqual(frames(all(c.find(at(20), undefined, until(62)))), Array.from({ length: 63 }, (_, i) => i));
  // Decided inside its own GOP: the plan is the one without a rule.
  assert.deepEqual(c.find(at(20), undefined, until(25)), c.find(at(20)));
});

test('a landing the packets held cannot decide is left to the host', () => {
  const until = (i) => (t) => t >= at(i) - 1e-6;
  const c = create();
  read(c, 1, 0, 60);
  assert.ok(c.find(at(40)));
  assert.equal(c.find(at(40), undefined, until(60)), null, 'no packets after the last GOP');
  // A read cut off at frame 24, another from frame 30: what lies between them is unknown.
  const d = create();
  read(d, 1, 0, 25);
  d.close(1, -Infinity);
  read(d, 2, 30, 60);
  assert.equal(d.find(at(20), undefined, until(30)), null, 'a gap is not stepped over');
  // A fill that ends where the paused picture's GOP starts, that GOP no longer held.
  const e = create();
  read(e, 'fill:1', 0, 30);
  e.close('fill:1', at(30));
  assert.equal(e.find(at(29), undefined, until(30)), null);
  read(e, 2, 30, 31);
  assert.deepEqual(frames(e.find(at(29), undefined, until(30)).continuation), [30]);
});

test('of two copies of the GOP that follows, the one that reaches furthest is used', () => {
  const c = create();
  read(c, 1, 0, 60);
  read(c, 2, 30, 35);
  assert.deepEqual(frames(c.find(at(29), undefined, (t) => t >= at(50) - 1e-6).continuation), Array.from({ length: 21 }, (_, i) => 30 + i));
});

test('a landing decided by a picture never shown is not decided', () => {
  const c = create();
  c.add(1, { t: at(0), key: true, idr: true, data: new Uint8Array(9) });
  c.add(1, { t: at(1), key: false, data: new Uint8Array(9), discard: true });
  assert.equal(c.find(at(0), undefined, (t) => t > at(0)), null);
});

test('an exact frame time lands on that frame', () => {
  const c = create();
  read(c, 1, 0, 60);
  assert.equal(c.find(at(12)).frameT, at(12));
  assert.equal(c.find(at(0)).prefix.length, 1);
});

test('nothing past the last packet received: the host is asked (no guessing at frames not seen)', () => {
  const c = create();
  read(c, 1, 0, 45);
  assert.equal(c.find(at(44)).frameT, at(44));
  assert.equal(c.find(at(45) + 0.01), null);
  assert.equal(c.find(-1), null);
});

test('a read that starts without a keyframe keeps nothing until one comes', () => {
  const c = create();
  for (let i = 5; i < 40; i++) c.add(1, { t: at(i), key: i === 30, idr: i === 30, data: new Uint8Array(10) });
  assert.equal(c.find(at(10)), null);
  assert.equal(c.find(at(31)).keyT, at(30));
});

test('an open-GOP I-frame (idr false) is no entry point', () => {
  const c = create();
  c.add(1, { t: at(0), key: true, idr: false, data: new Uint8Array(10) });
  c.add(1, { t: at(1), key: false, data: new Uint8Array(10) });
  assert.equal(c.find(at(1)), null);
});

test('a new read (gen) ends the GOP being appended: no packets of two reads in one run', () => {
  const c = create();
  read(c, 1, 0, 20); // GOP at 0, frames 0..19
  // gen 2 continues with non-key frames that would follow 19: not appended to gen 1's GOP
  c.add(2, { t: at(20), key: false, data: new Uint8Array(10) });
  assert.equal(c.find(at(19)).frameT, at(19));
  assert.equal(c.find(at(20)), null);
});

test('the same GOP read again replaces the older copy', () => {
  const c = create();
  read(c, 1, 0, 30);
  read(c, 2, 0, 30);
  assert.equal(c.stats().gops, 1);
  assert.equal(c.stats().bytes, 4000 + 29 * 1000);
});

test('a read of a held GOP cut off part way keeps the whole older copy for the frames it did not reach', () => {
  // Play after a seek served from the page: the host sends the next GOPs again, and the next seek cuts that read off.
  const c = create();
  read(c, 1, 0, 60); // GOPs 0 and 30, whole
  read(c, 2, 30, 35); // GOP 30 again, cut off after 5 frames
  const hit = c.find(at(40));
  assert.ok(hit, 'a frame past the cut-off read is still held');
  assert.equal(hit.keyT, at(30));
  assert.equal(hit.frameT, at(40));
  assert.equal(hit.continuation.length, 19); // 41..59, from the same copy
  assert.equal(c.find(at(32)).prefix.length, 3);
  // Once the new copy reaches as far, it replaces the old one.
  read(c, 3, 30, 60);
  assert.equal(c.stats().gops, 2);
  assert.equal(c.stats().bytes, 2 * (4000 + 29 * 1000));
});

test('the closest keyframe wins when reads overlap (fewest packets to decode)', () => {
  const c = create();
  read(c, 1, 0, 60, 60); // one long GOP from 0
  read(c, 2, 40, 60, 60); // a seek started a GOP at 40
  assert.equal(c.find(at(50)).keyT, at(40));
  assert.equal(c.find(at(30)).keyT, at(0));
});

test('over the budget the least recently used GOPs go, never the one being appended', () => {
  const c = create({ cap: 3 * (4000 + 9 * 1000) });
  read(c, 1, 0, 30, 10); // three GOPs, exactly the budget
  assert.ok(c.find(at(1))); // GOP 0 used: GOP 10 is now the oldest used
  read(c, 2, 30, 40, 10);
  assert.equal(c.stats().gops, 3);
  assert.ok(c.find(at(1)));
  assert.equal(c.find(at(11)), null);
  assert.ok(c.find(at(35)));
  assert.ok(c.stats().bytes <= c.stats().cap);
});

test('packets without a time end the run (no PTS: frame times would be guesses)', () => {
  const c = create();
  read(c, 1, 0, 10);
  c.add(1, { t: null, key: false, data: new Uint8Array(10) });
  c.add(1, { t: at(10), key: false, data: new Uint8Array(10) });
  assert.equal(c.find(at(10)), null);
  assert.equal(c.find(at(9)).frameT, at(9));
});

test('B-frames (decode order is not frame order, a Direct Stream copy): the GOP is not kept, the host is asked', () => {
  const c = direct();
  // I0 P3 B1 B2 P6 B4 B5: frame 2 needs P3 too, "the packets up to frame 2" would show frame 0.
  for (const i of [0, 3, 1, 2, 6, 4, 5]) c.add(1, { t: at(i), key: i === 0, idr: i === 0, data: new Uint8Array(10) });
  assert.equal(c.find(at(2)), null);
  assert.equal(c.find(at(0)), null);
  assert.equal(c.stats().gops, 0);
  assert.equal(c.stats().bytes, 0);
});

/** An Annex B IDR: SPS (its bytes stand for the stream's settings), PPS, slice. */
const idr = (sps) => new Uint8Array([0, 0, 0, 1, 0x67, ...sps, 0, 0, 0, 1, 0x68, 0xce, 0x38, 0x80, 0, 0, 1, 0x65, 0x88, 0x84]);

test('the host changed the stream (other settings that state no size): the GOPs of the old one go', () => {
  const c = create();
  const add = (gen, i, sps) => c.add(gen, { t: at(i), key: !!sps, idr: !!sps, data: sps ? idr(sps) : new Uint8Array(10) });
  add(1, 0, [0x64, 0, 0x28]); for (let i = 1; i < 30; i++) add(1, i);
  add(1, 30, [0x64, 0, 0x28]); for (let i = 31; i < 60; i++) add(1, i);
  assert.equal(c.stats().gops, 2); // same settings: both kept
  add(2, 90, [0x64, 0, 0x32]); for (let i = 91; i < 100; i++) add(2, i);
  assert.equal(c.stats().gops, 1);
  assert.equal(c.find(at(10)), null);
  assert.equal(c.find(at(95)).keyT, at(90));
});

test('a fill closed at the start of the next packets covers the step back into it', () => {
  const c = create();
  read(c, 1, 30, 40); // the paused jump landed at frame 30 (its own keyframe)
  read(c, 2, 0, 30, 6); // the fill behind it: frames 0..29, keyframes every 6
  assert.equal(c.find(at(30) - 0.5 / FPS), null, 'without close: frame 29 holds no time after it');
  c.close(2, at(30));
  const hit = c.find(at(30) - 0.5 / FPS);
  assert.equal(hit.frameT, at(29));
  assert.equal(hit.keyT, at(24));
  assert.equal(hit.prefix.length, 6, 'a short GOP: six frames to decode');
  c.close(2, at(99)); // a read already closed: nothing changes
  assert.equal(c.find(at(31)).keyT, at(30));
});

test('a fill and the read-ahead arriving in turns each keep their own GOP', () => {
  const c = create();
  const pk = (i, key) => ({ t: at(i), key, idr: key, data: new Uint8Array(10) });
  // Read-ahead from 30 (key) and a fill from 20 (keys every 5), interleaved packet by packet.
  for (let k = 0; k < 10; k++) {
    c.add(7, pk(30 + k, k === 0));
    c.add('fill:1', pk(20 + k, k % 5 === 0));
  }
  c.close('fill:1', at(30));
  assert.equal(c.find(at(39)).keyT, at(30), 'the read-ahead GOP grew through the fill packets');
  assert.equal(c.find(at(29) + 0.01).keyT, at(25), 'the fill GOP too');
  assert.equal(c.find(at(30) - 0.5 / FPS).frameT, at(29));
});

// ---- the replay plan: one atomic answer, never a picture that cannot be shown ---------------------------------------
const pkt = (i, o = {}) => ({ t: at(i), key: i === 0, idr: i === 0, data: new Uint8Array(10), ...o });

test('a GOP whose packets up to the target are all discarded decoder input is a miss, not frame -Infinity', () => {
  const c = create();
  c.add(1, pkt(0, { discard: true }));
  c.add(1, pkt(1, { discard: true }));
  c.add(1, pkt(2));
  assert.equal(c.find(at(1)), null, 'nothing presentable at or before frame 1: the host is asked');
  const hit = c.find(at(2));
  assert.equal(hit.frameT, at(2), 'the first picture that can be shown');
  assert.deepEqual(frames(hit.prefix), [0, 1, 2], 'the discarded packets still decode first');
  assert.equal(c.stats().misses, 1);
});

test('a discarded packet after the landing picture is in the continuation only: no packet is submitted twice', () => {
  const c = create();
  for (const i of [0, 1]) c.add(1, pkt(i));
  c.add(1, pkt(2, { discard: true }));
  for (const i of [3, 4]) c.add(1, pkt(i));
  const hit = c.find(at(2));
  assert.equal(hit.frameT, at(1), 'lands on the last picture, not the discarded packet');
  assert.deepEqual(frames(hit.prefix), [0, 1]);
  assert.deepEqual(frames(hit.continuation), [2, 3, 4]);
  assert.equal(new Set(all(hit)).size, all(hit).length, 'each packet once');
  assert.equal(all(hit).length, 5, 'and every packet of the GOP');
});

test('Direct Stream: an open GOP is no hit before it is whole (I0 P3 arrived, B1 B2 not yet)', () => {
  const c = direct();
  c.add(1, pkt(0));
  c.add(1, pkt(3));
  assert.equal(c.find(at(2)), null, 'frame 2 may still come: the host is asked');
  assert.equal(c.find(at(0)), null, 'not even the keyframe: the GOP is not known to be in order yet');
  c.add(1, pkt(1));
  assert.equal(c.stats().gops, 0, 'B1 out of order: the GOP is not kept');
});

test('Direct Stream: a GOP in order is a hit once sealed (the next IDR or a whole read)', () => {
  const c = direct();
  for (let i = 0; i < 10; i++) c.add(1, pkt(i));
  assert.equal(c.find(at(5)), null, 'open: not yet');
  c.add(1, { ...pkt(10), key: true, idr: true });
  const hit = c.find(at(5));
  assert.ok(hit, 'sealed by the next IDR');
  assert.equal(hit.frameT, at(5));
  assert.equal(c.find(at(10)), null, 'the new GOP is open again');
  c.close(1, at(12));
  assert.equal(c.find(at(11)).frameT, at(10), 'a read closed whole seals its last GOP');
  const d = direct();
  for (let i = 0; i < 10; i++) d.add(1, pkt(i));
  d.close(1, -Infinity);
  assert.equal(d.find(at(5)), null, 'a read cut short seals nothing');
});

test('the order applies from the next GOP on: each GOP keeps what its producer promised', () => {
  const c = direct();
  for (let i = 0; i < 5; i++) c.add(1, pkt(i));
  c.setOrder('monotonic');
  for (let i = 5; i < 10; i++) c.add(2, { ...pkt(i), key: i === 5, idr: i === 5 });
  assert.equal(c.find(at(3)), null, 'the Direct Stream GOP is still open');
  assert.equal(c.find(at(7)).frameT, at(7), 'the transcode GOP is a hit');
});

test('overlapping copies of one GOP from two encodes: a plan is all one encode, and an older copy stands in when '
  + 'the newer one ends before the target', () => {
  const c = create();
  for (let i = 0; i < 30; i++) c.add(1, pkt(i, { enc: 3 }));
  for (let i = 0; i < 6; i++) c.add(2, pkt(i, { enc: 8 })); // a re-encode of the same GOP, cut off after frame 5
  const early = c.find(at(3));
  assert.equal(early.enc, 8, 'the newer copy reaches the target');
  assert.ok(all(early).every((p) => p.enc === 8), 'prefix and continuation of that encode only');
  assert.equal(early.continuation.length, 2, '4, 5: the newer copy stops there');
  const late = c.find(at(20));
  assert.equal(late.enc, 3, 'past the newer copy: the older one');
  assert.ok(all(late).every((p) => p.enc === 3));
  assert.equal(all(late).length, 30);
});

test('a GOP whose encode changes part way stops at the change: the other encode never continues it', () => {
  const c = create();
  for (let i = 0; i < 5; i++) c.add(1, pkt(i, { enc: 3 }));
  c.add(1, pkt(5, { enc: 4 }));
  c.add(1, pkt(6, { enc: 3 }));
  const hit = c.find(at(4));
  assert.deepEqual(frames(all(hit)), [0, 1, 2, 3, 4]);
  assert.equal(c.find(at(6)), null);
});


// ---- sound (play after a seek served from the packets) ------------------------------------------------------------
test('Direct Stream: an IDR of another encode never seals the open GOP (I0 P3 of A, then IDR4 of B: B1 B2 never came)', () => {
  const c = direct();
  c.add(1, pkt(0, { enc: 1 }));
  c.add(1, pkt(3, { enc: 1 }));
  c.add(1, pkt(4, { key: true, idr: true, enc: 2 }));
  assert.equal(c.find(at(2)), null, 'frames 1 and 2 of encode A may be missing');
  assert.equal(c.find(at(3)), null);
});

/** Every GOP object the cache can still reach (its list, the runs, and each GOP's older copies). */
function reachableGops(cache) {
  const seen = new Set();
  const visit = (g) => {
    if (!g || seen.has(g)) return;
    seen.add(g);
    for (const x of g.older || []) visit(x);
  };
  for (const g of cache.gops) visit(g);
  for (const g of cache.runs.values()) visit(g);
  return seen;
}

for (const [name, make] of [['Direct Stream', direct], ['Live', create]]) {
  test(`${name}: 100 interrupted reads of one GOP under a tiny budget keep no chain of dropped copies`, () => {
    const c = make({ cap: 10 });
    for (let gen = 1; gen <= 100; gen++) {
      c.add(gen, pkt(0, { key: true, idr: true, data: new Uint8Array(4) }));
      c.add(gen, pkt(1, { data: new Uint8Array(4) }));
      c.add(gen, pkt(2, { data: new Uint8Array(4) }));
    }
    const held = new Set(c.gops);
    const reach = reachableGops(c);
    const stray = [...reach].filter((g) => !held.has(g));
    assert.equal(stray.length, 0, `${stray.length} dropped GOP copies still reachable`);
    assert.ok(reach.size <= 4, `${reach.size} GOP copies reachable (at most one per open read)`);
    const bytes = [...held].reduce((x, g) => x + g.bytes, 0);
    assert.equal(c.stats().bytes, bytes, 'the bytes counted are the bytes held');
  });
}

const RATE = 48000;
/** Opus as src/stream-buffer.js takeAudio sends it: 20 ms packets with 80 ms of preroll, skip and samples. */
const opus = (t, sec) => ({ kind: 'opus', t, sampleRate: RATE, head: new Uint8Array(19), skip: 3840,
  samples: Math.round(sec * RATE), packets: Array.from({ length: Math.ceil(sec * 50) + 4 }, () => new Uint8Array(100)) });
/** 16-bit stereo PCM, sample i of channel 0 holding i (to see where a cut lands). */
const pcm = (t, sec) => {
  const n = Math.round(sec * RATE);
  const d = new DataView(new ArrayBuffer(n * 4));
  for (let i = 0; i < n; i++) d.setInt16(i * 4, i % 30000, true);
  return { kind: 's16', t, sampleRate: RATE, data: new Uint8Array(d.buffer) };
};

test('sound: the received batches chain from t without a gap, cut to start exactly there', () => {
  const c = create();
  for (let k = 0; k < 6; k++) c.addSound(opus(10 + k * 0.5, 0.5));
  const got = c.soundFrom(10.8);
  assert.equal(got.items.length, 5, 'the batch holding 10.8 s and the four after it');
  assert.equal(got.end, 13);
  assert.equal(got.items[0].t, 10.8);
  assert.equal(got.items[0].skip, 3840 + 0.3 * RATE, 'the cut moves the trim: Opus decodes from its first packet anyway');
  assert.equal(got.items[0].samples, 0.2 * RATE);
  assert.equal(got.items[1].t, 11, 'the next ones whole');
  assert.equal(got.items[1].skip, 3840);
  assert.equal(c.soundFrom(9.9), null, 'nothing held at 9.9 s');
  assert.equal(c.soundFrom(10.2, 11).end, 11, 'up to `until` (whole batches)');
  // A gap ends the chain.
  c.addSound(opus(14, 0.5));
  assert.equal(c.soundFrom(12).end, 13);
});

test('sound: PCM is cut by samples; batches of another read overlapping are cut where the chain is', () => {
  const c = create();
  c.addSound(pcm(5, 0.5));
  c.addSound(pcm(5.3, 0.5)); // a later read starting elsewhere
  const got = c.soundFrom(5.1);
  assert.equal(got.end, 5.8);
  assert.equal(got.items[0].t, 5.1);
  assert.equal(new DataView(got.items[0].data.buffer, got.items[0].data.byteOffset).getInt16(0, true), 0.1 * RATE);
  assert.equal(got.items[1].t, 5.5, 'the second cut where the first ends');
  assert.equal(got.items[1].data.byteLength, 0.3 * RATE * 4);
  assert.equal(new DataView(got.items[1].data.buffer, got.items[1].data.byteOffset).getInt16(0, true), 0.2 * RATE);
  assert.equal(trimSound(pcm(1, 0.1), 1.2), null, 'nothing left after the end');
});

test('sound: the same sound read again replaces the old copy; it shares the budget with the packets', () => {
  const c = create({ cap: 1e6 });
  c.addSound(pcm(0, 0.5));
  c.addSound(pcm(0, 0.5));
  assert.equal(c.stats().sound, 1);
  assert.equal(c.stats().bytes, 0.5 * RATE * 4);
  read(c, 1, 0, 30, 30, 20000); // 600 KB of packets
  c.addSound(pcm(0.5, 2)); // 384 KB: over the budget, the least recently used goes
  assert.ok(c.stats().bytes <= 1e6, JSON.stringify(c.stats()));
  assert.equal(c.soundFrom(0.1), null, 'the oldest sound went');
  assert.ok(c.find(at(10)), 'the packets used more recently stayed');
  c.clear();
  assert.deepEqual([c.stats().sound, c.stats().bytes], [0, 0]);
});

test('a GOP keeps the encode its keyframe came from (the host checks it before continuing the held packets)', () => {
  const c = create();
  for (let i = 0; i < 30; i++) c.add(1, { t: at(i), key: i === 0, idr: i === 0, data: new Uint8Array(10), enc: 3 });
  for (let i = 30; i < 45; i++) c.add('fill:1', { t: at(i), key: i === 30, idr: i === 30, data: new Uint8Array(10), enc: 8 });
  assert.equal(c.find(at(10)).enc, 3);
  assert.equal(c.find(at(40)).enc, 8);
});

test('the sound held, as joined spans (the debug state)', () => {
  const c = create();
  const s16 = (t, sec) => ({ kind: 's16', t, sampleRate: 48000, data: new Uint8Array(Math.round(sec * 48000) * 4) });
  c.addSound(s16(1, 0.5));
  c.addSound(s16(1.5, 0.5));
  c.addSound(s16(3, 0.5));
  assert.deepEqual(c.soundSpans(), [[1, 2], [3, 3.5]]);
});

finish(`packet_cache: ${n} passed`);
