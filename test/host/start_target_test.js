'use strict';
// node test/run.js unit --grep start_target: what the page opens on (media/session/StartTarget.ts), read through the
// session commands it issues. The page-level cases (both owners gone, the decoder edge) are in
// test/sim/session_policy_sim_test.js.
const { finish } = require('../lib/finish');
const assert = require('assert');
const { StartTarget, RESUME_AUTOPLAY_WAIT_MS } = require('../../media/dist/session-core');

const T0 = Date.now();
let count = 0;
const test = (name, fn) => {
  try { fn(); count++; } catch (e) { e.message = `${name}: ${e.message}`; throw e; }
};

const CLIP = { clipId: 'A', fps: 30, frames: 300, duration: 10 };

function setup(o = {}) {
  const sent = [];
  let clock = o.clock === undefined ? CLIP : o.clock;
  const start = new StartTarget({
    link: o.link || null, hostSaved: o.hostSaved, pageSaved: o.pageSaved || null,
    session: { execute: (c) => sent.push(c) }, clock: () => clock,
  });
  return { start, sent, setClock: (c) => { clock = c; } };
}
const toasts = (sent) => sent.filter((c) => c.type === 'showToast').map((c) => c.text);
const seeks = (sent) => sent.filter((c) => c.type === 'seekFrame').map((c) => c.frame);

test('a frame link lands paused on its frame and names it 1-based, once', () => {
  const { start, sent } = setup({ link: { kind: 'frame', frame: 30 } });
  assert.strictEqual(start.linked, true);
  assert.deepStrictEqual(start.land(), { kind: 'link', frame: 30 });
  assert.deepStrictEqual(sent, [{ type: 'pause' }, { type: 'seekFrame', frame: 30 }, { type: 'showToast', text: 'Frame 31' }]);
  assert.strictEqual(start.land(), null, 'never again');
  assert.strictEqual(sent.length, 3);
});

test('a time link lands on the picture showing at that time and names the time', () => {
  const { start, sent } = setup({ link: { kind: 'time', seconds: 1.5 } });
  assert.deepStrictEqual(start.land(), { kind: 'link', frame: 45 });
  assert.deepStrictEqual(toasts(sent), ['0:01.500']);
  const b = setup({ link: { kind: 'time', seconds: 1.999 } });
  assert.deepStrictEqual(b.start.land(), { kind: 'link', frame: 59 }, 'not rounded up to the next picture');
});

test('a link beyond the end lands on the last frame and names that one', () => {
  const { start, sent } = setup({ link: { kind: 'frame', frame: 9998 } });
  assert.deepStrictEqual(start.land(), { kind: 'link', frame: 299 });
  assert.deepStrictEqual(toasts(sent), ['Frame 300']);
});

test('nothing lands before the clock knows its rate and length', () => {
  const { start, sent, setClock } = setup({ hostSaved: { t: 6, d: 10 }, clock: null });
  assert.strictEqual(start.land(), null);
  setClock({ clipId: 'A', fps: 0, frames: 0 });
  assert.strictEqual(start.land(), null);
  assert.strictEqual(start.landed, false);
  setClock(CLIP);
  assert.deepStrictEqual(start.land(), { kind: 'resume', frame: 180, seconds: 6 });
  assert.deepStrictEqual(sent, [{ type: 'seekFrame', frame: 180 },
    { type: 'showToast', text: 'Resumed at 0:06.000 (Home: start)', ms: 2500 }]);
});

test('precedence: a link beats both saved positions; the host\'s beats the webview\'s', () => {
  const pageSaved = { clipId: 'A', seconds: 4 };
  const linked = setup({ link: { kind: 'frame', frame: 3 }, hostSaved: { t: 6 }, pageSaved });
  assert.deepStrictEqual(linked.start.land(), { kind: 'link', frame: 3 });
  assert.deepStrictEqual(seeks(linked.sent), [3]);
  const both = setup({ hostSaved: { t: 6, d: 10 }, pageSaved });
  assert.deepStrictEqual(both.start.land(), { kind: 'resume', frame: 180, seconds: 6 });
  assert.deepStrictEqual(toasts(both.sent), ['Resumed at 0:06.000 (Home: start)']);
  const page = setup({ pageSaved });
  assert.deepStrictEqual(page.start.land(), { kind: 'resume', frame: 120, seconds: 4 });
});

test('the webview\'s saved time belongs to its clip', () => {
  const { start, sent } = setup({ pageSaved: { clipId: 'B', seconds: 4 } });
  assert.deepStrictEqual(start.land(), { kind: 'start' });
  assert.deepStrictEqual(sent, []);
});

test('a saved position near either end starts at 0; the host\'s still beats the webview\'s then', () => {
  for (const t of [0, 0.5, 9, 9.5, 12]) {
    const { start, sent } = setup({ hostSaved: t });
    assert.deepStrictEqual(start.land(), { kind: 'start' }, String(t));
    assert.deepStrictEqual(sent, []);
  }
  const { start } = setup({ hostSaved: { t: 9.5 }, pageSaved: { clipId: 'A', seconds: 4 } });
  assert.deepStrictEqual(start.land(), { kind: 'start' });
  assert.deepStrictEqual(setup({ hostSaved: 0.6 }).start.land(), { kind: 'resume', frame: 18, seconds: 0.6 });
  const noDuration = setup({ hostSaved: 4, clock: { clipId: 'A', fps: 30, frames: 300 } });
  assert.deepStrictEqual(noDuration.start.land(), { kind: 'resume', frame: 120, seconds: 4 }, 'the length from the frame count');
});

test('a link with a layout sets it at begin; a layout-only link holds the page at the start', () => {
  const { start, sent } = setup({ link: { kind: 'frame', frame: 6, mode: 'split' } });
  start.begin();
  assert.deepStrictEqual(sent, [{ type: 'setLayout', layout: 'split' }]);
  start.land();
  assert.deepStrictEqual(seeks(sent), [6]);
  const only = setup({ link: { kind: 'layout', mode: 'grid' }, hostSaved: 6 });
  only.start.begin();
  assert.strictEqual(only.start.linked, true, 'Autoplay waits');
  assert.deepStrictEqual(only.start.land(), { kind: 'start' });
  assert.deepStrictEqual(only.sent, [{ type: 'setLayout', layout: 'grid' }], 'no resume, no toast');
  const odd = setup({ link: { kind: 'layout', mode: 'mosaic' } });
  odd.start.begin();
  assert.deepStrictEqual(odd.sent, [], 'an unknown layout is ignored');
});

test('the host\'s late offer: a link or a saved position before the landing, nothing after', () => {
  const a = setup();
  a.start.offer({ goto: { frame: 61, mode: 'grid' } });
  assert.strictEqual(a.start.linked, true);
  assert.deepStrictEqual(a.sent, [{ type: 'setLayout', layout: 'grid' }]);
  assert.deepStrictEqual(a.start.land(), { kind: 'link', frame: 60 });
  const b = setup({ link: { kind: 'frame', frame: 3 } });
  b.start.offer({ goto: { frame: 61 }, savedPos: { t: 5 } });
  assert.deepStrictEqual(b.start.land(), { kind: 'link', frame: 3 }, 'the launch link stays');
  const c = setup({ pageSaved: { clipId: 'A', seconds: 4 } });
  c.start.offer({ savedPos: { t: 5, d: 10 } });
  assert.deepStrictEqual(c.start.land(), { kind: 'resume', frame: 150, seconds: 5 });
  c.start.offer({ goto: { frame: 9 }, savedPos: { t: 7 } });
  assert.strictEqual(c.start.land(), null);
  assert.deepStrictEqual(seeks(c.sent), [150], 'after the landing an offer moves nothing');
});

test('a live link before the landing becomes the start target; after it, it lands at once', () => {
  const { start, sent, setClock } = setup({ hostSaved: 6, clock: null });
  assert.strictEqual(start.follow({ kind: 'frame', frame: 9, mode: 'spotlight' }), null, 'no numbers yet');
  assert.deepStrictEqual(sent, [{ type: 'setLayout', layout: 'spotlight' }]);
  setClock(CLIP);
  assert.deepStrictEqual(start.land(), { kind: 'link', frame: 9 }, 'the link, not the resume');
  sent.length = 0;
  assert.deepStrictEqual(start.follow({ kind: 'time', seconds: 2 }), { kind: 'link', frame: 60 });
  assert.deepStrictEqual(sent, [{ type: 'pause' }, { type: 'seekFrame', frame: 60 }, { type: 'showToast', text: '0:02.000' }]);
  sent.length = 0;
  assert.deepStrictEqual(start.follow({ kind: 'layout', mode: 'grid' }), { kind: 'start' });
  assert.deepStrictEqual(sent, [{ type: 'setLayout', layout: 'grid' }]);
});

test('a layout-only live link before the landing sets the layout and keeps the pending start target', () => {
  const resume = setup({ hostSaved: 6, clock: null });
  assert.strictEqual(resume.start.follow({ kind: 'layout', mode: 'grid' }), null);
  assert.strictEqual(resume.start.linked, false, 'a layout is not a link');
  resume.setClock(CLIP);
  assert.deepStrictEqual(resume.start.land(), { kind: 'resume', frame: 180, seconds: 6 }, 'the resume still lands');
  const link = setup({ link: { kind: 'frame', frame: 9 }, clock: null });
  link.start.follow({ kind: 'layout', mode: 'spotlight' });
  link.setClock(CLIP);
  assert.deepStrictEqual(link.start.land(), { kind: 'link', frame: 9 }, 'the launch link still lands');
  assert.deepStrictEqual(link.sent[0], { type: 'setLayout', layout: 'spotlight' });
});

test('Autoplay waits for a link, and a short while for a resume that may still land', () => {
  const unknown = { clipId: 'A', fps: 30, frames: 0 };
  const r = setup({ pageSaved: { clipId: 'A', seconds: 4 }, clock: unknown });
  assert.strictEqual(r.start.autoplayWait(0), RESUME_AUTOPLAY_WAIT_MS, 'the length is not known yet: the resume may still land');
  assert.strictEqual(r.start.autoplayWait(1500), RESUME_AUTOPLAY_WAIT_MS - 1500);
  assert.strictEqual(r.start.autoplayWait(RESUME_AUTOPLAY_WAIT_MS + 1), 0, 'then it plays: the length may never come');
  assert.strictEqual(r.start.land(), null);
  r.setClock(CLIP);
  r.start.land();
  assert.strictEqual(r.start.autoplayWait(0), 0, 'landed');
  assert.strictEqual(setup({ pageSaved: { clipId: 'B', seconds: 4 } }).start.autoplayWait(0), 0, 'another clip\'s time');
  assert.strictEqual(setup({}).start.autoplayWait(0), 0, 'nothing to land');
  assert.strictEqual(setup({ link: { kind: 'frame', frame: 3 } }).start.autoplayWait(60000), Infinity, 'a link: it opens paused');
  const still = setup({ hostSaved: 6, clock: { clipId: 'A', fps: 30, frames: 1 } });
  assert.deepStrictEqual(still.start.land(), { kind: 'start' }, 'one picture: nothing to resume');
  assert.strictEqual(still.start.autoplayWait(0), 0, 'a single-frame clip is not held');
  const live = setup({ pageSaved: { clipId: 'A', seconds: 4 }, clock: { clipId: 'A', fps: 30, frames: 0, live: true } });
  assert.deepStrictEqual(live.start.land(), { kind: 'start' }, 'a live stream has no position to resume');
  assert.strictEqual(live.start.autoplayWait(0), 0);
});

finish(`start_target_test: ${count} tests passed in ${Date.now() - T0} ms`);
