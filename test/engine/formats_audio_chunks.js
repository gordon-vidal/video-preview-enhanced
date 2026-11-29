'use strict';
// Short-frame sound (TrueHD: 40 samples, 1200 frames a second) reaches the engine in ~50 ms chunks, back to back.
// One item per frame made a playing batch ~5,000 tiny buffers the page joined one by one: a visible hitch at 0.7 s.
const path = require('path');
const { open, checks } = require('./harness');
const { MEDIA } = require('./formats_lib');

const assert = (c, m) => { if (!c) throw new Error(m); };
const c = checks('engine sound chunks: short-frame sound arrives joined');

c.run('truehd_51side.mkv: ~50 ms chunks, no samples lost, back to back', async () => {
  const P = await open(path.join(MEDIA, 'cases', 'truehd_51side.mkv'), { timeout: 60000 });
  try {
    const p = P.player;
    const items = [];
    let slowest = 0;
    const onWorker = p.onWorker.bind(p);
    p.onWorker = (m) => {
      if (m.type === 'batch' && m.gen === p.gen) for (const it of m.audio) if (it.kind === 'pcm') items.push({ t: it.t, n: it.planes[0].length, sr: it.sampleRate, ch: it.planes.length });
      const t0 = performance.now();
      const r = onWorker(m);
      slowest = Math.max(slowest, performance.now() - t0);
      return r;
    };
    P.seek(0);
    P.play();
    const enough = await P.until(() => items.reduce((n, it) => n + it.n / it.sr, 0) >= 4, '4 s of sound', 30000);
    P.pause();
    assert(enough, `only ${items.length} sound items arrived`);
    const secs = items.reduce((n, it) => n + it.n / it.sr, 0);
    const perSec = items.length / secs;
    console.log(`    ${items.length} sound items for ${secs.toFixed(2)} s (${perSec.toFixed(1)}/s), ${p.audio.length} engine chunks, slowest batch ${slowest.toFixed(0)} ms`);
    assert(items.every((it) => it.ch === 6 && it.sr === 48000), 'not 6 channels at 48 kHz');
    assert(perSec <= 25, `${perSec.toFixed(0)} sound items a second (one per 40-sample frame is 1200)`);
    // The file's frames are back to back: each item starts within the engine's 5 ms of the previous one's end.
    for (let i = 1; i < items.length; i++) {
      const end = items[i - 1].t + items[i - 1].n / items[i - 1].sr;
      assert(Math.abs(items[i].t - end) < 0.005, `gap at ${items[i].t.toFixed(4)} s (previous ends ${end.toFixed(4)} s)`);
    }
    const kept = p.audio.reduce((n, a) => n + a.buf.length, 0);
    assert(kept > 0 && kept <= items.reduce((n, it) => n + it.n, 0), `engine holds ${kept} samples`);
    const bad = P.logs.filter((l) => /\berror\b|failed/i.test(l));
    assert(!bad.length, `engine log: ${bad.slice(0, 2).join(' | ')}`);
  } finally { P.close(); }
}).then(() => c.done());
