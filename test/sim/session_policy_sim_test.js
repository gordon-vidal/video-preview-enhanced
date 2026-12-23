'use strict';
// The page's tab, end and open-target policy, read at its boundary: the tab, the bar, the host messages and the decoder
// edge. Characterizes the behaviour the session owns (docs/adr/0005-typescript-oop-and-headless-session.md).
const assert = require('assert');
const { withPage } = require('./page');
const { createRunner } = require('./runner');

const { test, done } = createRunner('session_policy_sim');

const clip = (id, fps, frames, extra = {}) => ({ id, name: `${id.toLowerCase()}.mp4`, fps, frames, width: 1280, height: 720, ...extra });
const seeksOf = (p) => p.edge.filter((e) => e.op === 'seekFrame' || e.op === 'seekTime');
const sentSince = (page, n, type) => page.posted.slice(n).filter((m) => m.type === type);


// ---- tabs: each keeps its own position, view and Compare state; the session takes one over in one step ----

test('tabs: A–B marks belong to the tab on screen; another tab starts without them', () => {
  const B = clip('B', 30, 300);
  withPage('tabs-marks', { clips: [clip('A', 30, 300), B] }, (page) => {
    page.open().settle();
    page.act('seek', 30);
    page.act('setMarkAt', 'a', 30);
    page.act('setMarkAt', 'b', 60);
    page.settle();
    assert.strictEqual(page.abSet(), true);
    page.send({ type: 'openVideo', clipId: 'B', label: 'b.mp4', forceNewTab: true, clip: B });
    page.settle();
    assert.deepStrictEqual(page.tab().tiles, ['B'], 'B opened in tab 2');
    assert.strictEqual(page.abSet(), false, 'no marks on tab 2');
    page.act('seek', 200);
    page.settle();
    assert.strictEqual(page.tab().frame, 200);
    page.act('playPause');
    page.advance(1000);
    assert.ok(page.tab().frame > 200, `plays on past tab 1's B: ${page.tab().frame}`);
  });
});

// ---- A–B exports: the pictures' own timestamps, the frames by number ----

test('A–B exports: the clip is cut at the timestamps of the pictures marked, the frames at their numbers', () => {
  const vfr = (c) => ({ pictures: Array.from({ length: c.frames }, (_, i) => ({ i, t: i / c.fps + (i % 3) * 0.003 })) });
  withPage('ab-exports', { clips: [clip('A', 30, 300), clip('B', 30, 300)], tiles: ['A', 'B'], model: vfr }, (page) => {
    page.open().settle();
    const ask = (then, type) => {
      const n = page.posted.length;
      page.send({ type: 'abQuery', then });
      const got = sentSince(page, n, type);
      assert.strictEqual(got.length, 1, `one ${type}`);
      return got[0];
    };
    const markAt = (frame, key) => { page.act('seek', frame); page.settle(); page.act(key); };
    page.act('setOffset', 'B', 4);
    page.settle();
    markAt(71, 'setA');
    assert.strictEqual(ask('clip', 'clipRange').range, null, 'one mark is no range');
    markAt(41, 'setB');
    const near = (got, a, b) => assert.ok(Math.abs(got.a - a) < 1e-9 && Math.abs(got.b - b) < 1e-9, `${JSON.stringify(got)}, wanted ${a} to ${b}`);
    const { range, ranges } = ask('clip', 'clipRange');
    near(range, 41 / 30 + 0.006, 71 / 30 + 0.006);
    assert.deepStrictEqual(ranges.map((r) => [r.clipId, r.range.early]), [['A', 0], ['B', 0]]);
    near(ranges[1].range, 45 / 30, 75 / 30);
    assert.deepStrictEqual(ask('frames', 'exportRange').range, { fa: 41, fb: 71, fps: 30, n: 300, a: 41 / 30, b: 71 / 30 });
    page.act('clearAB');
    assert.strictEqual(ask('clip', 'clipRange').range, null, 'cleared');
  });
});

test('A–B clip export: a clock at half the frame rate keeps the range (B now has the frame number A had)', () => {
  withPage('ab-retime', { clips: [clip('A', 50, 500), clip('B', 25, 250)], tiles: ['A', 'B'] }, (page) => {
    page.open().settle();
    for (const [frame, key] of [[50, 'setA'], [100, 'setB']]) { page.act('seek', frame); page.settle(); page.act(key); }
    page.act('setClock', 'B');
    page.settle();
    const n = page.posted.length;
    page.send({ type: 'abQuery', then: 'clip' });
    const [{ ranges }] = sentSince(page, n, 'clipRange');
    assert.deepStrictEqual(ranges.map((r) => [r.clipId, r.range.a, r.range.b]), [['A', 1, 2], ['B', 1, 2]]);
  });
});

// ---- restore: what earlier versions saved in the webview state comes back ----

test('restore: a snapshot from before the session (prefs at the top level) restores speed, volume and sound', () => {
  const state = { volume: 0.4, rate: 1.5, muted: true, timeMode: 1, clipId: 'A', time: 4, dismissals: { reducedRes: true } };
  withPage('restore-old', { clips: [clip('A', 30, 300)], state }, (page) => {
    page.open().settle();
    const p = page.ui.getPrefs();
    assert.deepStrictEqual([p.rate, p.volume, p.muted, p.timeMode], [1.5, 0.4, true, 1]);
    assert.strictEqual(page.player().rate, 1.5, 'the decoder plays at it');
    assert.strictEqual(page.tab().frame, 120, 'and the page resumes at the saved time');
  });
});

test('restore: a session-era snapshot: the page\'s top-level prefs and the tab\'s picture win over the session copy', () => {
  const state = { volume: 0.4, rate: 1.5, muted: false, clipId: 'A', time: 0,
    session: { 'vpe.session.prefs': { rate: 2, volume: 0.9, muted: true, onEnd: 'loop', picture: 'fill' } } };
  withPage('restore-session', { clips: [clip('A', 30, 300)], state }, (page) => {
    page.open().settle();
    const p = page.ui.getPrefs();
    assert.deepStrictEqual([p.rate, p.volume, p.muted], [1.5, 0.4, false], 'the page\'s own copy wins');
    assert.strictEqual(page.tab().picMode, 'fit', 'the tab\'s picture mode wins over the saved one');
    assert.strictEqual(p.onEnd, 'off', 'Autoplay comes from the settings, not the old snapshot');
  });
});

test('restore: a damaged snapshot restores nothing and breaks nothing', () => {
  const state = { volume: 'loud', rate: -2, muted: 'yes', clipId: 7, time: 'later', session: 'x' };
  withPage('restore-bad', { clips: [clip('A', 30, 300)], state }, (page) => {
    page.open().settle();
    const p = page.ui.getPrefs();
    assert.deepStrictEqual([p.rate, p.volume, p.muted], [1, 0.85, false], 'the defaults');
    assert.strictEqual(page.tab().frame, 0);
    page.act('playPause');
    page.advance(500);
    assert.ok(page.tab().frame > 0);
  });
});

// ---- start targets: a frame link, a saved position and the clock's numbers arriving in any order ----

test('start target: a link wins over a saved position; it lands once, paused, with one toast', () => {
  withPage('goto-resume', { clips: [clip('A', 30, 300)], cfg: { goto: { frame: 31 }, savedPos: { t: 6, d: 10 } } }, (page) => {
    page.open().settle();
    assert.deepStrictEqual([page.tab().frame, page.tab().playing], [30, false]);
    assert.strictEqual(page.player().currentFrame(), 30);
    assert.ok(!page.toasts.some((t) => /Resumed/.test(t)), 'no resume toast');
  });
});

test('start target: a saved position near the end starts at 0; one in the middle lands once even when the clip says it late', () => {
  withPage('resume-end', { clips: [clip('A', 30, 300)], cfg: { savedPos: { t: 9.5, d: 10 } } }, (page) => {
    page.open().settle();
    assert.strictEqual(page.tab().frame, 0, 'within the end margin: from the start');
  });
  withPage('resume-late', { clips: [{ id: 'A', name: 'a.mp4' }], cfg: { savedPos: { t: 4, d: 10 } },
    model: () => ({ fps: 30, frames: 300 }) }, (page) => {
    page.open().settle();
    assert.strictEqual(page.tab().frame, 120, 'lands once the decoder knows the clip');
    const p = page.player();
    const n = seeksOf(p).length;
    page.act('seek', 10);
    page.settle();
    assert.strictEqual(page.tab().frame, 10, 'and never again');
    assert.strictEqual(seeksOf(p).length, n + 1);
  });
});

test('start target: a link that arrives with the session state lands paused; Autoplay does not start it', () => {
  withPage('goto-session', { clips: [clip('A', 30, 300)], cfg: { prefs: { autoplay: true } } }, (page) => {
    page.send({ type: 'sessionState', clips: [{ clipId: 'A', label: 'a.mp4' }], order: ['A'], goto: { frame: 61 } });
    page.open().settle();
    assert.deepStrictEqual([page.tab().frame, page.tab().playing], [60, false]);
  });
});

test('start target: a saved position from the host and one from the webview state resume once', () => {
  withPage('resume-twice', { clips: [clip('A', 30, 300)], cfg: { savedPos: { t: 6, d: 10 } }, state: { clipId: 'A', time: 4 } },
    (page) => {
      page.open().settle();
      const seeks = seeksOf(page.player()).map((e) => e.frame);
      assert.deepStrictEqual(seeks.filter((f) => f > 0).length, 1, `resumed once: ${JSON.stringify(seeks)}`);
      assert.strictEqual(page.tab().frame, 180, 'the host position wins: it is the newer one across windows');
      assert.deepStrictEqual(page.toasts, ['Resumed at 0:06.000 (Home: start)']);
    });
});

test('start target: a frame link reaches the decoder as one seek', () => {
  withPage('goto-once', { clips: [clip('A', 30, 300)], cfg: { goto: { frame: 31 } } }, (page) => {
    page.open().settle();
    const seeks = seeksOf(page.player()).map((e) => e.frame);
    assert.deepStrictEqual(seeks, [30], `one seek: ${JSON.stringify(seeks)}`);
  });
});

// ---- start target: what the page opens on, decided once when the clock's numbers are known ----

const A300 = () => clip('A', 30, 300);
const RESUMED = (s) => `Resumed at ${s} (Home: start)`;
const landedSeeks = (page) => seeksOf(page.player()).map((e) => e.frame);

test('start target: a frame link alone lands paused on its frame with one toast', () => {
  withPage('st-link', { clips: [A300()], cfg: { goto: { frame: 31 } } }, (page) => {
    page.open().settle();
    assert.deepStrictEqual([page.tab().frame, page.tab().playing, page.player().currentFrame()], [30, false, 30]);
    assert.deepStrictEqual(page.toasts, ['Frame 31']);
  });
});

test('start target: a time link in the URL fragment lands on its frame with one toast', () => {
  withPage('st-fragment', { clips: [A300()], hash: '#t=2' }, (page) => {
    page.open().settle();
    assert.deepStrictEqual([page.tab().frame, page.tab().playing], [60, false]);
    assert.deepStrictEqual(page.toasts, ['0:02.000']);
  });
});

test('start target: the host\'s saved position alone resumes once with one toast', () => {
  withPage('st-host', { clips: [A300()], cfg: { savedPos: { t: 6, d: 10 } } }, (page) => {
    page.open().settle();
    assert.strictEqual(page.tab().frame, 180);
    assert.deepStrictEqual(landedSeeks(page).filter((f) => f > 0), [180]);
    assert.deepStrictEqual(page.toasts, [RESUMED('0:06.000')]);
  });
});

test('start target: the webview\'s saved time alone resumes once with one toast', () => {
  withPage('st-page', { clips: [A300()], state: { clipId: 'A', time: 4 } }, (page) => {
    page.open().settle();
    assert.strictEqual(page.tab().frame, 120);
    assert.deepStrictEqual(landedSeeks(page).filter((f) => f > 0), [120]);
    assert.deepStrictEqual(page.toasts, [RESUMED('0:04.000')]);
  });
});

test('start target: a link beats both saved positions', () => {
  withPage('st-link-both', { clips: [A300()], cfg: { goto: { frame: 31 }, savedPos: { t: 6, d: 10 } },
    state: { clipId: 'A', time: 4 } }, (page) => {
    page.open().settle();
    assert.deepStrictEqual([page.tab().frame, page.tab().playing], [30, false]);
    assert.deepStrictEqual(page.toasts, ['Frame 31']);
  });
});

test('start target: with nothing to land on the page starts at 0, says nothing and seeks nowhere', () => {
  withPage('st-none', { clips: [A300()], state: { clipId: 'B', time: 4 } }, (page) => {
    page.open().settle();
    assert.strictEqual(page.tab().frame, 0);
    assert.deepStrictEqual(landedSeeks(page).filter((f) => f > 0), []);
    assert.deepStrictEqual(page.toasts, []);
  });
});

test('start target: a link beyond the end lands on the last frame', () => {
  withPage('st-beyond', { clips: [A300()], cfg: { goto: { frame: 9999 } } }, (page) => {
    page.open().settle();
    assert.deepStrictEqual([page.tab().frame, page.tab().playing, page.player().currentFrame()], [299, false, 299]);
    assert.strictEqual(page.toasts.length, 1);
  });
});

test('start target: a link with a layout opens Compare in that layout on its frame', () => {
  withPage('st-link-mode', { clips: [A300(), clip('B', 30, 300)], tiles: ['A', 'B'], cfg: { goto: { frame: 31, mode: 'split' } } },
    (page) => {
      page.open().settle();
      assert.deepStrictEqual([page.tab().layout, page.tab().frame, page.tab().playing], ['split', 30, false]);
      assert.deepStrictEqual(page.toasts, ['Frame 31']);
    });
});

test('start target: a layout-only link sets the layout and stays at the start, paused', () => {
  withPage('st-mode', { clips: [A300(), clip('B', 30, 300)], tiles: ['A', 'B'],
    cfg: { goto: { mode: 'spotlight' }, prefs: { autoplay: true } } }, (page) => {
    page.open().settle();
    assert.deepStrictEqual([page.tab().layout, page.tab().frame, page.tab().playing], ['spotlight', 0, false]);
    assert.deepStrictEqual(page.toasts, []);
  });
});

test('start target: a reload restores the webview\'s saved time once', () => {
  withPage('st-reload', { clips: [A300()] }, (page) => {
    page.open().settle();
    page.act('seek', 90);
    page.settle();
    page.reboot().open().settle();
    assert.strictEqual(page.tab().frame, 90);
    assert.deepStrictEqual(page.toasts, [RESUMED('0:03.000')]);
  });
});

test('start target: the next clip in the folder starts at 0 and plays, with the carry, without a resume', () => {
  withPage('st-next', { clips: [A300()], state: { clipId: 'Z', time: 4 },
    cfg: { fromAutoNext: true, railCarry: { onEnd: 'next', rail: { open: false } } } }, (page) => {
    page.open();
    page.advance(300);
    assert.ok(page.tab().playing, 'plays');
    assert.ok(page.tab().frame < 30, `from the start: ${page.tab().frame}`);
    assert.strictEqual(page.ui.getPrefs().onEnd, 'next', 'Play next carried');
    assert.deepStrictEqual(page.toasts.filter((t) => /Resumed/.test(t)), []);
  });
});

test('start target: a saved position that arrives with the session state resumes once', () => {
  withPage('st-session-pos', { clips: [A300()] }, (page) => {
    page.send({ type: 'sessionState', clips: [{ clipId: 'A', label: 'a.mp4' }], order: ['A'], savedPos: { t: 5, d: 10 } });
    page.open().settle();
    assert.strictEqual(page.tab().frame, 150);
    assert.deepStrictEqual(page.toasts, [RESUMED('0:05.000')]);
  });
});

test('start target: a session state after the landing moves nothing', () => {
  withPage('st-late', { clips: [A300()], cfg: { savedPos: { t: 6, d: 10 } } }, (page) => {
    page.open().settle();
    page.act('seek', 10);
    page.settle();
    page.send({ type: 'sessionState', clips: [{ clipId: 'A', label: 'a.mp4' }], order: ['A'], savedPos: { t: 5, d: 10 } });
    page.advance(200);
    page.settle();
    assert.strictEqual(page.tab().frame, 10);
    assert.strictEqual(page.toasts.length, 1);
  });
});

test('start target: a link before the first picture becomes the start target; Autoplay does not start it', () => {
  withPage('st-live-early', { clips: [A300()], cfg: { savedPos: { t: 6, d: 10 }, prefs: { autoplay: true } } }, (page) => {
    page.send({ type: 'goto', frame: 61 });
    page.open().settle();
    assert.deepStrictEqual([page.tab().frame, page.tab().playing], [60, false]);
    assert.deepStrictEqual(page.toasts, ['Frame 61']);
  });
});

test('start target: with Autoplay and a clip that says its length late, playing starts at the resumed time', () => {
  withPage('st-autoplay-late', { clips: [{ id: 'A', name: 'a.mp4' }], state: { clipId: 'A', time: 4 },
    cfg: { prefs: { autoplay: true } }, model: () => ({ fps: 30, frames: 300, lengthLateMs: 400 }) }, (page) => {
    page.open();
    page.runUntil(() => page.tab().playing, 3000, 'Autoplay');
    page.advance(300);
    const played = page.trace.filter((e) => e.k === 'state' && e.playing);
    assert.ok(played.length && played.every((e) => e.frame >= 120), `never plays before the resume: ${JSON.stringify(played.slice(0, 3))}`);
    assert.deepStrictEqual(page.toasts.filter((t) => /Resumed/.test(t)), [RESUMED('0:04.000')]);
  });
});

test('start target: with Autoplay and a stream that never says its length, it plays after a short wait', () => {
  withPage('st-autoplay-never', { clips: [{ id: 'A', name: 'a.mp4' }], state: { clipId: 'A', time: 4 },
    cfg: { prefs: { autoplay: true } }, model: () => ({ fps: 30, frames: 300, lengthLateMs: Infinity }) }, (page) => {
    page.open();
    const shownAt = page.clock.now();
    page.runUntil(() => page.tab().playing, 4000, 'Autoplay after the wait');
    const waited = page.clock.now() - shownAt;
    assert.ok(waited >= 1900 && waited <= 2200, `waited ${Math.round(waited)} ms`);
    assert.deepStrictEqual(page.toasts.filter((t) => /Resumed/.test(t)), [], 'nothing to resume yet');
  });
});

test('start target: a length that arrives after the wait still resumes once, while playing', () => {
  withPage('st-autoplay-later', { clips: [{ id: 'A', name: 'a.mp4' }], state: { clipId: 'A', time: 6 },
    cfg: { prefs: { autoplay: true } }, model: () => ({ fps: 30, frames: 300, lengthLateMs: 3000 }) }, (page) => {
    page.open();
    page.runUntil(() => page.tab().playing, 3000, 'Autoplay after the wait');
    page.runUntil(() => page.toasts.some((t) => /Resumed/.test(t)), 2000, 'the late resume');
    page.advance(200);
    assert.ok(page.tab().playing && page.tab().frame >= 180, `plays on from the resume: ${page.tab().frame}`);
    page.advance(1000);
    assert.deepStrictEqual(page.toasts.filter((t) => /Resumed/.test(t)), ['Resumed at 0:06.000 (Home: start)'], 'once');
  });
});

test('start target: a link before the first picture on the frame already shown sends the opening decoder no seek', () => {
  const unopened = (env) => ({ ...env, createPlayer: (...a) => {
    const p = env.createPlayer(...a);
    const frameOf = p.currentFrame;
    p.currentFrame = () => (p.firstShown ? frameOf() : NaN);
    return p;
  } });
  withPage('st-live-same', { clips: [A300()], bootEnv: unopened }, (page) => {
    page.send({ type: 'open' });
    page.runUntil(() => page.player() && page.player().vmode !== undefined, 1000, 'opened');
    assert.ok(!page.player().firstShown, 'the decoder has opened but shows nothing yet');
    const opening = page.player().edge.length;
    page.send({ type: 'goto', frame: 1 });
    page.settle();
    assert.deepStrictEqual([page.tab().frame, page.tab().playing], [0, false]);
    assert.deepStrictEqual(seeksOf({ edge: page.player().edge.slice(opening) }), [],
      'the decoder opens on frame 0 anyway: no forced seek while it opens');
    assert.deepStrictEqual(page.toasts, ['Frame 1']);
  });
});

test('start target: a link while the page is open lands paused at once with one toast', () => {
  withPage('st-live', { clips: [A300(), clip('B', 30, 300)], tiles: ['A', 'B'] }, (page) => {
    page.open().settle();
    page.send({ type: 'goto', frame: 100, mode: 'grid' });
    page.settle();
    assert.deepStrictEqual([page.tab().frame, page.tab().playing, page.tab().layout], [99, false, 'grid']);
    assert.deepStrictEqual(page.toasts, ['Frame 100']);
  });
});

// ---- the end: decided once, at the clock's end ----

test('end: with Play next a natural end of a single video asks for the next file once, with the rail carry', () => {
  withPage('end-next', { clips: [clip('A', 30, 60)] }, (page) => {
    page.open().settle();
    page.send({ type: 'railHandoff', id: 'h1', onEnd: 'next', fromAutoNext: false, rail: { open: false } });
    page.settle();
    const n = page.posted.length;
    page.act('playPause');
    page.runUntil(() => !page.tab().playing, 5000, 'end');
    page.settle();
    const next = sentSince(page, n, 'neighbour');
    assert.strictEqual(next.length, 1, 'asked once');
    assert.deepStrictEqual([next[0].d, next[0].auto, typeof next[0].rail], [1, true, 'object'], 'auto, with the carry');
    assert.strictEqual(page.tab().frame, 59, 'paused on the last frame');
  });
});

test('end: a seek onto the end while playing with Play next stops on the last frame and stays on this file', () => {
  withPage('end-seek-next', { clips: [clip('A', 30, 300)] }, (page) => {
    page.open().settle();
    page.send({ type: 'railHandoff', id: 'h1', onEnd: 'next', fromAutoNext: false, rail: { open: false } });
    page.settle();
    page.act('playPause');
    page.advance(500);
    const n = page.posted.length;
    const before = page.app.playerSession.transport.peek().end;
    page.act('seek', 296);
    page.runUntil(() => !page.tab().playing, 5000, 'end');
    page.settle();
    const end = page.app.playerSession.transport.peek().end;
    assert.ok(end && end !== before, 'the end was reached');
    assert.deepStrictEqual([end.action, end.frame, page.tab().frame], ['stop', 299, 299]);
    assert.strictEqual(sentSince(page, n, 'neighbour').length, 0);
  });
});

test('end: Compare with Play next pauses at the clock\'s end and stays in this view', () => {
  withPage('end-next-cmp', { clips: [clip('A', 30, 60), clip('B', 30, 300)], tiles: ['A', 'B'] }, (page) => {
    page.open().settle();
    page.send({ type: 'railHandoff', id: 'h1', onEnd: 'next', fromAutoNext: false, rail: { open: false } });
    page.settle();
    const n = page.posted.length;
    page.act('playPause');
    page.runUntil(() => !page.tab().playing, 5000, 'end');
    page.settle();
    assert.strictEqual(sentSince(page, n, 'neighbour').length, 0);
    assert.strictEqual(page.tab().frame, 59);
  });
});

done();
