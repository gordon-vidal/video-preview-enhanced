'use strict';
// media/engine/frame-store.ts: the decoded pictures kept for steps back. Ownership (every VideoFrame closed exactly
// once), tiers (gpu -> copying -> ram), proven adjacency, direction-aware eviction, the GPU cap and teardown.

const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { createDom } = require('../host/fake-dom');
const { runTeardownContract } = require('../lib/teardown');
const {
  DEFAULT_FRAME_STORE_POLICY, FrameStore, PlayingTail, frameBytes, resolveFrameBudget,
} = require('../../media/dist/engine-core');
const { coveredBack } = require('../../media/dist/playback-core');

/** The engine's rule for a walk back to a time (media/engine/step-history.ts): the picture the time covers. */
const upTo = (target) => (t, prevT) => coveredBack(target, t, prevT);

/** VideoFrames whose closes are counted: `open` is what is still live, `twice` what closed more than once. */
function ledger() {
  const open = new Set();
  const twice = [];
  let made = 0;
  const frame = (t, o = {}) => {
    made++;
    const vf = {
      t, timestamp: t * 1e6, codedWidth: o.w ?? 4, codedHeight: o.h ?? 4, displayWidth: o.w ?? 4, displayHeight: o.h ?? 4, closed: false,
      get format() { return this.closed ? null : (o.format ?? 'I420'); },
      clone() { if (this.closed) throw new Error('clone of a closed frame'); return frame(t, o); },
      close() { if (this.closed) twice.push(t); this.closed = true; open.delete(this); },
    };
    open.add(vf);
    return vf;
  };
  return { frame, open, twice, made: () => made };
}

/** Copies the test settles one by one: `pending` in start order. */
function copier() {
  const pending = [];
  const copy = (vf) => {
    if (vf.format !== 'I420') return null;
    return new Promise((resolve, reject) => pending.push({
      vf, ok: () => resolve({ width: 4, height: 4, data: new Uint8Array(24).fill(vf.t % 251) }), fail: () => reject(new Error('copy failed')),
    }));
  };
  return { copy, pending };
}

/** The fake window's timers as the store's clock; run() fires the due ones (all of them: none is delayed). */
function windowClock(dom = createDom('')) {
  const clock = { setTimer: (fn, ms) => dom.win.setTimeout(fn, ms), clearTimer: (id) => dom.win.clearTimeout(id) };
  const run = () => {
    let n = 0;
    for (let i = 0; i < dom.win.timers.length; i++) {
      const t = dom.win.timers[i];
      if (!t) continue;
      dom.win.timers[i] = null;
      t.fn();
      n++;
    }
    return n;
  };
  const pending = () => dom.win.timers.filter(Boolean).length;
  return { dom, clock, run, pending };
}

const settle = () => new Promise((r) => setImmediate(r));

function make(policy = {}) {
  const frames = ledger();
  const copies = copier();
  const timers = windowClock();
  const store = new FrameStore({ clock: timers.clock, copy: copies.copy, policy });
  /** A picture at frame index i of a 30 fps run, linked to i - 1 unless `first`. */
  const gpu = (i, first = false) => ({ t: i / 30, prevT: first ? undefined : (i - 1) / 30, vf: frames.frame(i / 30) });
  const ram = (i, first = false) => ({ t: i / 30, prevT: first ? undefined : (i - 1) / 30,
    yuv: { width: 4, height: 4, data: new Uint8Array(24).fill(i) } });
  const finishCopies = async (fail = () => false) => {
    for (;;) {
      timers.run();
      const c = copies.pending.shift();
      if (!c) return;
      if (fail(c.vf.t)) c.fail(); else c.ok();
      await settle();
    }
  };
  return { store, frames, copies, timers, gpu, ram, finishCopies };
}

const times = (fs) => (fs ? fs.map((f) => Math.round(f.t * 30)) : null);
const closeAll = (fs) => { for (const f of fs || []) if (f.vf) f.vf.close(); };

let n = 0;
async function test(name, fn) { await fn(); n++; console.log(`ok - ${name}`); }

(async () => {
  await test('frameBytes is a finite positive integer for every frame shape', () => {
    const vf = { codedWidth: 1920, codedHeight: 1088, displayWidth: 1920, displayHeight: 1080 };
    assert.equal(frameBytes({ t: 0, vf }), 1920 * 1080 * 1.5);
    assert.equal(frameBytes({ t: 0, vf: { codedWidth: 64, codedHeight: 64 } }), 64 * 64 * 1.5, 'no display size: coded');
    assert.equal(frameBytes({ t: 0, yuv: { data: new Uint8Array(100) } }), 100);
    assert.equal(frameBytes({ t: 0, yuv: { width: 10, height: 10 } }), 150);
    assert.equal(frameBytes({ t: 0, yuv: {}, bytes: 7 }), 7);
    for (const odd of [{ t: 0 }, { t: 0, bytes: NaN }, { t: 0, vf: {} }, { t: 0, yuv: { data: {} } }, null, undefined]) {
      const b = frameBytes(odd);
      assert.ok(Number.isInteger(b) && b > 0, `${JSON.stringify(odd)}: ${b}`);
    }
  });

  await test('resolveFrameBudget splits by direction and state, and honours the cap', () => {
    const local = resolveFrameBudget({ frames: 1000, paused: true });
    assert.deepEqual(local, { total: 1000, behind: 500, ahead: 500 });
    assert.equal(resolveFrameBudget({ frames: 1000, paused: true, remote: true }).behind, 650);
    assert.equal(resolveFrameBudget({ frames: 1000, paused: true, dir: -1 }).behind, 750, 'stepping back keeps more behind');
    assert.deepEqual(resolveFrameBudget({ frames: 1000, paused: false }), { total: 1000, behind: 200, ahead: 800 },
      'playing keeps a 20% tail for steps back after pause');
    assert.equal(resolveFrameBudget({ frames: 1e9, paused: false, overrideMB: 50 }).behind, 50e6, 'the cap holds while playing');
    assert.equal(resolveFrameBudget({ frames: 1e9, paused: false, overrideMB: 0 }).behind, 0);
    assert.equal(resolveFrameBudget({ frames: 1000, paused: false, hidden: true }).behind, 0);
    assert.equal(resolveFrameBudget({ frames: 1000, paused: true, hidden: true }).total, 0);
    assert.equal(resolveFrameBudget({ frames: 1e9, paused: true, overrideMB: 2 }).behind, 2e6);
    assert.equal(resolveFrameBudget({ frames: 1e9, paused: true, overrideMB: 0 }).behind, 0);
    assert.equal(resolveFrameBudget({ frames: NaN, paused: true }).total, 0);
  });

  await test('every VideoFrame closes exactly once: put, evict, copy done, copy failed, invalidate, dispose', async () => {
    const s = make({ maxGpuFrames: 4 });
    s.store.setPlayhead(10 / 30, -1);
    for (let i = 0; i < 10; i++) s.store.put(s.gpu(i, i === 0));
    assert.ok(s.frames.open.size <= 4, `${s.frames.open.size} frames held over the cap`);
    await s.finishCopies((t) => Math.round(t * 30) === 8);
    assert.equal(s.frames.open.size, 0, 'copied or failed: all closed');
    assert.equal(s.store.stats().copyFailures, 1);
    assert.equal(s.store.stats().ram, 3, 'the failed copy is gone');
    for (let i = 20; i < 24; i++) s.store.put(s.gpu(i));
    s.timers.run();
    assert.equal(s.copies.pending.length, 3, 'copies start up to the concurrency');
    s.store.invalidate('decoder');
    assert.equal(s.frames.open.size, 3, 'waiting closed at once; copying wait for their copy');
    await s.finishCopies();
    assert.equal(s.frames.open.size, 0);
    for (let i = 30; i < 33; i++) s.store.put(s.gpu(i));
    s.timers.run();
    s.store.dispose();
    assert.equal(s.frames.open.size, 0, 'dispose closes copying frames too');
    await s.finishCopies();
    assert.ok(!s.store.put(s.gpu(40)), 'a put after dispose is refused');
    assert.equal(s.frames.open.size, 0, '... and its frame closed');
    assert.deepEqual(s.frames.twice, [], 'no frame closed twice');
  });

  await test('seeded fuzz: bytes add up, stay finite and within budget, the GPU cap holds, no double close', async () => {
    let seed = 20261207;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const s = make({ maxGpuFrames: 6, copyConcurrency: 3, budgetBytes: 24 * 40 });
    const sum = () => {
      let total = 0;
      const span = s.store.span();
      if (!span) return 0;
      for (let i = Math.round(span.from * 30); i <= Math.round(span.to * 30); i++) {
        const f = s.store.get(i / 30);
        if (f) { total += frameBytes(f); closeAll([f]); }
      }
      return total;
    };
    for (let op = 0; op < 400; op++) {
      const r = rnd();
      const i = Math.floor(rnd() * 200);
      if (r < 0.35) s.store.put(s.gpu(i, rnd() < 0.1));
      else if (r < 0.5) s.store.put(s.ram(i, rnd() < 0.1));
      else if (r < 0.6) s.timers.run();
      else if (r < 0.75 && s.copies.pending.length) {
        const c = s.copies.pending.splice(Math.floor(rnd() * s.copies.pending.length), 1)[0];
        if (rnd() < 0.2) c.fail(); else c.ok();
        await settle();
      } else if (r < 0.85) s.store.setPlayhead(i / 30, rnd() < 0.5 ? -1 : 1);
      else if (r < 0.9) closeAll(s.store.back((i - 1) / 30, 1 + Math.floor(rnd() * 5)));
      else if (r < 0.93) s.store.setBudget(24 * (5 + Math.floor(rnd() * 60)));
      else if (r < 0.95) s.store.invalidate('params');
      const st = s.store.stats();
      assert.ok(Number.isFinite(st.bytes) && st.bytes >= 0, `op ${op}: bytes ${st.bytes}`);
      assert.ok(st.bytes <= st.budgetBytes, `op ${op}: ${st.bytes} over ${st.budgetBytes}`);
      assert.ok(st.gpu + st.copying <= 6, `op ${op}: ${st.gpu + st.copying} VideoFrames held`);
      assert.ok(s.frames.open.size <= 6, `op ${op}: ${s.frames.open.size} VideoFrames live`);
      assert.ok(st.copiesInFlight <= 3, `op ${op}: ${st.copiesInFlight} copies`);
      assert.equal(sum(), st.bytes, `op ${op}: stats().bytes is the sum of the kept pictures`);
      assert.deepEqual(s.frames.twice, [], `op ${op}: double close`);
    }
    s.store.dispose();
    await s.finishCopies();
    assert.equal(s.frames.open.size, 0, 'nothing live after dispose');
  });

  await test('a copying picture is readable at once; a failed copy splits the run', async () => {
    const s = make();
    for (let i = 0; i < 4; i++) s.store.put(s.gpu(i, i === 0));
    s.timers.run();
    assert.equal(s.store.stats().copying, 3);
    const now = s.store.back(3 / 30, 2);
    assert.deepEqual(times(now), [2, 3], 'served while copying: no wait');
    assert.ok(now.every((f) => f.vf && f.vf.format === 'I420'), 'as clones the reader owns');
    closeAll(now);
    await s.finishCopies((t) => Math.round(t * 30) === 1);
    assert.deepEqual(times(s.store.back(3 / 30, 2)), [2, 3], 'after the copies: from memory');
    assert.equal(s.store.back(3 / 30, 3), null, 'frame 1 failed: no chain across it');
    assert.equal(s.store.backTo(3 / 30, upTo(0)), null);
    assert.equal(s.store.back(0, 1)?.[0].t, 0, 'frame 0 still kept on its own');
  });

  await test('VFR and decode gaps are never bridged: pictures link only through their proven predecessor', () => {
    const s = make();
    s.store.put(s.ram(10, true));
    s.store.put(s.ram(11));
    s.store.put({ t: 13 / 30, yuv: s.ram(13).yuv }); // a new run: no predecessor
    s.store.put(s.ram(14));
    assert.deepEqual(times(s.store.back(14 / 30, 2)), [13, 14]);
    assert.equal(s.store.back(14 / 30, 3), null, '13 starts a run: nothing before it');
    assert.equal(s.store.back(12 / 30, 1), null, '12 was never decoded');
    s.store.put(s.ram(12)); // decoded later in a run 11 -> 12: still no link 12 -> 13 claimed
    assert.deepEqual(times(s.store.backTo(12 / 30, upTo(10 / 30))), [10, 11, 12]);
    assert.equal(s.store.back(14 / 30, 3), null);
    s.store.put(s.ram(13)); // a later run proves 12 -> 13
    assert.deepEqual(times(s.store.back(14 / 30, 5)), [10, 11, 12, 13, 14]);
    assert.equal(Math.round(s.store.reachBack(13 / 30, upTo(11 / 30)) * 30), 11);
  });

  await test('pictures a microsecond apart are two pictures: each is kept, found and stepped back to', () => {
    const { store } = make();
    const at = (t, prevT, v) => ({ t, prevT, yuv: { width: 4, height: 4, data: new Uint8Array(24).fill(v) } });
    for (const fr of [at(0.366663, undefined, 11), at(0.4, 0.366663, 12), at(0.400001, 0.4, 13), at(0.433329, 0.400001, 14)]) store.put(fr);
    assert.equal(store.stats().frames, 4, 'neither neighbour replaces the other');
    assert.deepEqual([0.4, 0.400001].map((t) => store.get(t).yuv.data[0]), [12, 13], 'each time finds its own picture');
    assert.deepEqual([store.prevOf(0.400001), store.prevOf(0.4)], [0.4, 0.366663]);
    assert.deepEqual(store.back(0.400001, 2).map((f) => f.t), [0.4, 0.400001], 'two steps back from the picture after them');
    assert.deepEqual(store.back(0.4, 1).map((f) => f.t), [0.4], 'one step back from the later neighbour');
    assert.equal(store.has(0.4000005), false, 'a time between them is neither');
    const back = (to) => store.backTo(0.433329, upTo(to)).map((f) => f.t);
    assert.deepEqual([back(0.400001), back(0.4)], [[0.400001, 0.433329], [0.4, 0.400001, 0.433329]], 'a walk back to either one\'s own time');
    assert.deepEqual(back(0.4000004), [0.4, 0.400001, 0.433329], 'a time between them covers the earlier one');
    assert.equal(store.reachBack(0.433329, upTo(0.39)), 0.366663, 'the picture before both');
  });

  await test('a direction flip keeps both sides and reverses the eviction priority without flushing', () => {
    const s = make({ budgetBytes: 24 * 6 });
    s.store.setPlayhead(10 / 30, 1);
    for (let i = 7; i <= 13; i++) if (i !== 10) s.store.put(s.ram(i));
    assert.equal(s.store.stats().frames, 6, 'both sides kept within the budget');
    s.store.put(s.ram(14));
    assert.ok(s.store.has(14 / 30) && !s.store.has(7 / 30), 'forward: the far side behind goes first');
    s.store.setPlayhead(10 / 30, -1);
    assert.equal(s.store.stats().frames, 6, 'a flip flushes nothing');
    s.store.put(s.ram(6));
    assert.ok(s.store.has(6 / 30) && !s.store.has(14 / 30), 'backward: the far side ahead goes first');
    assert.ok(s.store.has(8 / 30) && s.store.has(13 / 30), 'both sides still kept');
  });

  await test('far seeks age old pictures out by utility instead of wiping them', () => {
    const s = make({ budgetBytes: 24 * 4 });
    s.store.setPlayhead(1, -1);
    for (let i = 27; i <= 30; i++) s.store.put(s.ram(i));
    s.store.setPlayhead(5, -1);
    assert.equal(s.store.stats().frames, 4, 'still there after the seek');
    s.store.put(s.ram(149));
    s.store.put(s.ram(150));
    assert.deepEqual([27, 28, 29, 30, 149, 150].filter((i) => s.store.has(i / 30)), [29, 30, 149, 150]);
  });

  await test('the GPU cap holds under a burst of puts; the newest by utility stay', async () => {
    const s = make({ maxGpuFrames: 6 });
    s.store.setPlayhead(60 / 30, -1);
    for (let i = 0; i < 60; i++) {
      s.store.put(s.gpu(i, i === 0));
      assert.ok(s.frames.open.size <= 6, `${s.frames.open.size} VideoFrames held at put ${i}`);
    }
    assert.equal(s.store.stats().evicted, 54);
    await s.finishCopies();
    assert.deepEqual(times(s.store.back(59 / 30, 6)), [54, 55, 56, 57, 58, 59]);
    assert.equal(s.frames.open.size, 0);
  });

  await test('ownsBuffer while a memory picture is kept, not after eviction or dispose', async () => {
    const s = make({ budgetBytes: 24 * 2 });
    const a = s.ram(1, true);
    const buf = a.yuv.data.buffer;
    s.store.put(a);
    assert.ok(s.store.ownsBuffer(buf));
    assert.ok(!s.store.ownsBuffer(new ArrayBuffer(8)));
    const read = s.store.get(1 / 30);
    assert.equal(read.yuv.data.buffer, buf, 'a read shares the planes');
    s.store.setPlayhead(10 / 30, -1);
    s.store.put(s.ram(9));
    s.store.put(s.ram(10));
    assert.ok(!s.store.has(1 / 30) && !s.store.ownsBuffer(buf), 'evicted: the buffer may go back to the decoder');
    s.store.setBudget(24 * 4);
    s.store.put(s.gpu(11));
    await s.finishCopies();
    const copied = s.store.get(11 / 30);
    assert.ok(copied.yuv && s.store.ownsBuffer(copied.yuv.data.buffer), 'a finished copy is owned too');
    s.store.dispose();
    assert.ok(!s.store.ownsBuffer(copied.yuv.data.buffer));
  });

  await test('VideoFrames still copying after a clear count against the GPU cap (live handles, not store counters)', async () => {
    const s = make({ maxGpuFrames: 6 });
    s.store.setPlayhead(0, 1);
    for (let i = 0; i < 3; i++) s.store.put(s.gpu(i, i === 0));
    s.timers.run();
    assert.equal(s.copies.pending.length, 3, 'three copies in flight');
    s.store.clear();
    assert.equal(s.frames.open.size, 3, 'their frames stay live for copyTo');
    for (let i = 10; i < 16; i++) {
      s.store.put(s.gpu(i, i === 10));
      s.timers.run();
      assert.ok(s.frames.open.size <= 6, `${s.frames.open.size} VideoFrames live at put ${i} (cap 6)`);
    }
    await s.finishCopies();
    assert.ok(s.frames.open.size <= 6);
    s.store.dispose();
    await s.finishCopies();
    assert.equal(s.frames.open.size, 0);
    assert.deepEqual(s.frames.twice, []);
  });

  await test('a GPU picture replaced by its memory copy stays within the byte budget', () => {
    const s = make({ budgetBytes: 8 });
    s.store.put({ t: 0, vf: s.frames.frame(0, { w: 2, h: 2 }) });
    assert.equal(s.store.stats().bytes, 6);
    s.store.put({ t: 0, yuv: { width: 4, height: 8, data: new Uint8Array(48) } });
    const st = s.store.stats();
    assert.ok(st.bytes <= 8, `${st.bytes} bytes kept under a budget of 8`);
  });

  await test('a picture decoded again at another size replaces the kept one (never the old resolution)', async () => {
    const s = make();
    s.store.put(s.ram(1, true));
    s.store.put(s.ram(2));
    const big = { width: 8, height: 8, data: new Uint8Array(96).fill(7) };
    s.store.put({ t: 2 / 30, prevT: 1 / 30, yuv: big });
    const got = s.store.get(2 / 30);
    assert.equal(got.yuv.width, 8, `kept ${got.yuv.width}x${got.yuv.height}, not the new 8x8`);
    s.store.put({ t: 1 / 30, vf: s.frames.frame(1 / 30, { w: 8, h: 8 }) });
    const g1 = s.store.get(1 / 30);
    assert.equal(g1.vf?.displayWidth ?? g1.yuv?.width, 8, 'a VideoFrame at the new size replaces old memory planes too');
    closeAll([g1]);
    s.store.dispose();
    await s.finishCopies();
  });

  await test('reachBack: a kept picture only counts when the linked chain from the one shown reaches it', () => {
    const s = make();
    for (let i = 0; i <= 3; i++) s.store.put(s.ram(i, i === 0));
    s.store.put({ t: 10 / 30, yuv: s.ram(10).yuv }); // a new run after a seek: no predecessor
    s.store.put(s.ram(11));
    assert.equal(Math.round(s.store.reachBack(11 / 30, upTo(10 / 30)) * 30), 10);
    assert.equal(s.store.reachBack(11 / 30, upTo(2 / 30)), null, '2 is kept but not linked to 11');
    assert.equal(Math.round(s.store.reachBack(3 / 30, upTo(1 / 30)) * 30), 1);
    s.store.setBudget(24 * 5);
    s.store.setPlayhead(0, -1);
    s.store.put(s.ram(5, true));
    assert.ok(!s.store.has(11 / 30) || s.store.reachBack(11 / 30, upTo(1 / 30)) === null);
  });

  await test('teardown contract: dispose mid-copy, a late copy result, double dispose, remount', async () => {
    let s;
    const ran = await runTeardownContract(() => {
      const timers = windowClock();
      const frames = ledger();
      const copies = copier();
      return {
        dom: timers.dom,
        mount: () => (s = new FrameStore({ clock: timers.clock, copy: copies.copy })),
        open: (store) => { for (let i = 0; i < 5; i++) store.put({ t: i / 30, prevT: i ? (i - 1) / 30 : undefined, vf: frames.frame(i / 30) }); },
        interact: () => {
          timers.run(); // three copies in flight, two waiting
          assert.equal(copies.pending.length, 3);
          return async () => { for (const c of copies.pending.splice(0)) c.ok(); await settle(); };
        },
        effects: (store) => ({ stats: store.stats(), open: frames.open.size }),
        dispose: (store) => store.dispose(),
        works: (store) => {
          store.put({ t: 1, yuv: { data: new Uint8Array(4) } });
          assert.ok(store.has(1), 'a remounted store keeps pictures');
        },
        extra: () => [
          ...(frames.open.size ? [`${frames.open.size} VideoFrames left open`] : []),
          ...(frames.twice.length ? [`closed twice: ${frames.twice}`] : []),
        ],
      };
    });
    assert.equal(ran.length, 4);
    assert.ok(s);
  });

  /**
   * media/engine.js while playing: each picture shown goes to a 3-frame tail, one pushed out goes to the store only
   * when nothing is copying (else it closes), and pause hands the tail to the store.
   */
  async function playThrough(o) {
    const { store, tail, frames, from, to } = o;
    let worst = 0;
    for (let i = from + 1; i <= to; i++) {
      const k = i - 1; // the picture shown before i
      const out = tail.push({ t: k / 30, prevT: k > from ? (k - 1) / 30 : undefined, vf: frames.frame(k / 30) });
      store.setPlayhead(i / 30, 1);
      if (out) {
        const st = store.stats();
        if (st.copiesInFlight === 0 && st.gpu === 0) store.put(out);
        else out.vf.close();
      }
      await o.tick?.(i);
      const st = store.stats();
      worst = Math.max(worst, tail.size + st.gpu + st.copying);
    }
    return worst;
  }

  await test('playing tail: play 40 frames, pause, step back 3 from memory; never more than 6 VideoFrames held', async () => {
    const timers = windowClock();
    const frames = ledger();
    const copies = copier();
    const store = new FrameStore({ clock: timers.clock, copy: copies.copy });
    store.setBudget(1e9);
    const tail = new PlayingTail(3);
    const worst = await playThrough({ store, tail, frames, from: 0, to: 39,
      tick: async (i) => { timers.run(); if (i % 2) { for (const c of copies.pending.splice(0)) c.ok(); await settle(); } } });
    await settle();
    assert.ok(worst <= DEFAULT_FRAME_STORE_POLICY.maxGpuFrames, `${worst} VideoFrames at most`);
    for (const fr of tail.drain()) store.put(fr); // pause
    timers.run();
    for (const c of copies.pending.splice(0)) c.ok();
    await settle();
    const made = frames.made();
    const back = store.back(38 / 30, 3);
    assert.ok(back, 'the three pictures before 39 are kept and linked');
    assert.deepEqual(back.map((f) => Math.round(f.t * 30)), [36, 37, 38]);
    assert.equal(frames.made(), made, 'no new picture (no decode) for the steps back');
    store.dispose();
    assert.equal(frames.open.size, 0, 'every VideoFrame closed');
    assert.deepEqual(frames.twice, []);
  });

  await test('playing tail: a gap (a picture closed unshown) breaks the chain, never bridged', () => {
    const timers = windowClock();
    const frames = ledger();
    const store = new FrameStore({ clock: timers.clock, copy: () => null });
    const ram = (i, prev) => ({ t: i / 30, ...(prev ? { prevT: (i - 1) / 30 } : {}), yuv: { width: 4, height: 4, data: new Uint8Array(24) } });
    for (let i = 0; i < 10; i++) if (i !== 6) store.put(ram(i, i > 0));
    assert.deepEqual(store.back(9 / 30, 3).map((f) => Math.round(f.t * 30)), [7, 8, 9]);
    assert.equal(store.back(9 / 30, 4), null, '7 links to 6, which was dropped: no step lands on 5');
    store.dispose();
    assert.equal(frames.open.size, 0);
  });

  await test('playing tail: planes retired while playing are owned, the renderer handback must not recycle them', () => {
    const timers = windowClock();
    const store = new FrameStore({ clock: timers.clock, copy: () => null });
    store.setBudget(1e9);
    const planes = [];
    for (let i = 0; i < 30; i++) {
      const data = new Uint8Array(24);
      planes.push(data.buffer);
      store.setPlayhead(i / 30, 1);
      store.put({ t: i / 30, prevT: i ? (i - 1) / 30 : undefined, yuv: { width: 4, height: 4, data } });
    }
    assert.ok(planes.every((b) => store.ownsBuffer(b)), 'every retired plane buffer is held');
    store.setBudget(24 * 5);
    assert.ok(store.ownsBuffer(planes[29]) && !store.ownsBuffer(planes[0]), 'eviction while playing drops the oldest first');
    store.dispose();
  });

  await test('freed planes: onFree once per buffer when no kept picture uses it; shared bytes counted once', async () => {
    const timers = windowClock();
    const L = ledger();
    const C = copier();
    const freed = [];
    const store = new FrameStore({ clock: timers.clock, copy: C.copy, onFree: (yuv) => freed.push(yuv.data.buffer) });
    store.setBudget(1e9);
    const shared = new Uint8Array(48);
    const a = { width: 4, height: 4, data: shared.subarray(0, 24) };
    const b = { width: 4, height: 4, data: shared.subarray(24) };
    store.put({ t: 0, yuv: a });
    store.put({ t: 1 / 30, yuv: b });
    store.put({ t: 1 / 30, yuv: b }); // the same picture again: nothing freed
    assert.equal(store.bytesBeyond((buf) => buf === shared.buffer), 0, 'pictures another owner counts are not counted again');
    assert.equal(store.bytesBeyond(() => false), store.stats().bytes);
    store.setPlayhead(1 / 30, 1);
    store.setBudget(24);
    assert.deepEqual(freed, [], 'a buffer still used by a kept picture is not freed');
    store.setBudget(0);
    assert.deepEqual(freed, [shared.buffer], 'freed once, when its last picture leaves');
    store.setBudget(1e9);
    store.put({ t: 2 / 30, vf: L.frame(2 / 30) });
    assert.equal(store.stats().handles, 1, 'a GPU picture is a live handle');
    timers.run();
    assert.equal(store.stats().handles, 1, 'still live while its copy runs');
    C.pending.shift().ok();
    await Promise.resolve();
    assert.equal(store.stats().handles, 0);
    store.clear();
    assert.equal(freed.length, 2, 'the copied planes freed too : the owner decides whether they were a decoder buffer');
    store.dispose();
    assert.equal(L.open.size, 0);
  });

  await test('playing tail: ownership; disposing mid-copy closes each VideoFrame exactly once', async () => {
    const frames = ledger();
    const tail = new PlayingTail(3);
    for (let i = 0; i < 3; i++) assert.equal(tail.push({ t: i, vf: frames.frame(i) }), null);
    const out = tail.push({ t: 3, vf: frames.frame(3) });
    assert.equal(out.t, 0, 'the oldest is pushed out to the caller');
    out.vf.close();
    tail.push({ t: 1.5, vf: frames.frame(1.5) });
    assert.equal(tail.size, 1, 'going back in time starts a new tail');
    tail.dispose();
    tail.push({ t: 9, vf: frames.frame(9) });
    assert.equal(frames.open.size, 0, 'disposed: a late push closes at once');
    let s;
    const ran = await runTeardownContract(() => {
      const timers = windowClock();
      const led = ledger();
      const copies = copier();
      let t;
      return {
        dom: timers.dom,
        mount: () => {
          t = new PlayingTail(3);
          s = new FrameStore({ clock: timers.clock, copy: copies.copy });
          s.setBudget(1e9);
          return s;
        },
        open: (store) => playThrough({ store, tail: t, frames: led, from: 0, to: 9 }),
        interact: (store) => {
          for (const fr of t.drain()) store.put(fr);
          timers.run();
          assert.ok(copies.pending.length > 0, 'copies in flight');
          return async () => { for (const c of copies.pending.splice(0)) c.ok(); await settle(); };
        },
        effects: (store) => ({ stats: store.stats(), tail: t.size, open: led.open.size }),
        dispose: (store) => { t.dispose(); store.dispose(); },
        works: (store) => {
          store.put({ t: 1, yuv: { data: new Uint8Array(4) } });
          assert.ok(store.has(1));
        },
        extra: () => [
          ...(led.open.size ? [`${led.open.size} VideoFrames left open`] : []),
          ...(led.twice.length ? [`closed twice: ${led.twice}`] : []),
        ],
      };
    });
    assert.equal(ran.length, 4);
    assert.ok(s);
  });

  finish(`${n} frame store tests passed`);
})().catch((e) => { console.error(e); process.exit(1); });
