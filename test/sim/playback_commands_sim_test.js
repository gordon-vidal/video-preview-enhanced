'use strict';
// Playback commands on the production page (media/page/ over FakeDecoderPort): each action the session takes reaches
// the playback core once, in the order it was asked, whatever else was asked in the same landing.
const assert = require('assert');
const { withPage } = require('./page');
const { createRunner } = require('./runner');

const { test, done } = createRunner('playback_commands_sim');

/** 300 pictures at 30 fps, labelled 0..299, each seek 200 ms. */
const CLIP = { id: 'A', name: 'a.mp4', fps: 30, frames: 300, width: 1280, height: 720 };
const LAST = 299;

const step = (frames) => ({ type: 'step', frames });
const seek = (frame) => ({ type: 'seekFrame', frame });

const B = { ...CLIP, id: 'B', name: 'b.mp4' };

const onPage = (name, fn, o = {}) =>
  withPage(name, { clips: [CLIP, B], tiles: o.tiles, model: () => ({ seekBaseMs: 200, ...o.model }) }, (page) => {
    page.open().settle();
    const bar = [];
    page.onFrame(() => bar.push(page.bar().frame));
    const from = page.player().edge.length;
    fn(page, { bar, edge: () => page.player().edge.slice(from) });
  });

const seeks = (edge) => edge.filter((e) => e.op === 'seekFrame' || e.op === 'seekTime');
const frameOf = (e) => (e.op === 'seekFrame' ? e.frame : Math.round(e.t * 30));
/** What the page asked of a decoder, in order: 'seekFrame:99', 'stepFrame:1', 'setRate:2', 'play' ... */
const asked = (edge) => edge.filter((e) => e.op && e.op !== 'setFollowerMode')
  .map((e) => [e.op, e.frame ?? e.steps ?? e.rate ?? e.loop].filter((x) => x !== undefined).join(':'));
const key = (page, k, mods = {}) => page.doc.body.fire('keydown', { key: k, bubbles: true, cancelable: true, ...mods });

test('after a natural end, Seek 100 then Play in one landing plays from 100: Play never starts over at 0', () => {
  onPage('end-seek-play', (page, w) => {
    page.act('seek', 280);
    page.settle();
    page.act('playPause');
    page.runUntil(() => !page.tab().playing, 3000, 'plays to its end');
    page.settle();
    assert.strictEqual(page.tab().frame, LAST, 'stopped on the last picture');
    const from = w.edge().length;
    page.ui.bridge.run([seek(100), { type: 'play' }]);
    page.advance(600);
    const after = w.edge().slice(from);
    assert.deepStrictEqual(seeks(after).map(frameOf), [100], 'one seek, to 100');
    assert.ok(!w.bar.slice(-30).includes(0), 'the bar never showed 0');
    assert.ok(page.tab().playing && page.tab().frame > 100 && page.tab().frame < 130, `plays on from 100: ${page.tab().frame}`);
  });
});

test('a key, a host Go to, the wheel, speed and Loop before one animation frame each reach the decoder once, in the order asked; then Play', () => {
  onPage('mixed', (page, w) => {
    key(page, 'ArrowRight', { ctrlKey: true });
    page.send({ type: 'goto', frame: 100 });
    page.wheel(1);
    page.wheel(1);
    page.wheel(-1);
    page.app.playerSession.execute({ type: 'setRate', rate: 2 });
    page.app.playerSession.execute({ type: 'toggleLoop' });
    assert.strictEqual(page.bar().frame, 99, 'the bar is where Go to asked, before any picture; the steps count from where it lands');
    assert.strictEqual(page.player().currentFrame(), 0, 'the decoder still shows what it had');
    // The step is on its way: Go to and the wheel steps wait for it, speed and Loop do not.
    assert.deepStrictEqual(asked(w.edge()), ['stepFrame:1', 'pause', 'setRate:2', 'setLoop:true'], 'asked at once');
    page.settle();
    assert.deepStrictEqual(asked(w.edge()).slice(4), ['seekFrame:99', 'stepFrame:2', 'pause', 'stepFrame:-1', 'pause']);
    assert.strictEqual(page.player().currentFrame(), 100);
    const from = w.edge().length;
    key(page, 'k');
    page.advance(500);
    assert.deepStrictEqual(asked(w.edge().slice(from)), ['play'], 'Play, once, with no seek of its own');
    assert.ok(page.tab().playing && page.tab().frame > 100, `plays on from 100: ${page.tab().frame}`);
  });
});

test('while a seek is held the bar is at the asked frame, the picture is the confirmed one, then the result; one seek', () => {
  onPage('held', (page, w) => {
    const landed = [];
    page.app.playback.on('landed', (e) => landed.push(e.frame));
    page.act('seek', 200);
    assert.deepStrictEqual(page.bar(), { frame: 200, seeking: false, loading: 0 }, 'the bar moves at once, no ring yet');
    page.advance(500);
    assert.deepStrictEqual(page.bar(), { frame: 200, seeking: true, loading: 1 }, 'the ring shows while the read is held');
    assert.strictEqual(page.player().currentFrame(), 0, 'the confirmed picture stays');
    assert.deepStrictEqual(landed, [], 'nothing landed yet');
    page.settle();
    assert.deepStrictEqual(landed, [200]);
    assert.deepStrictEqual(page.bar(), { frame: 200, seeking: false, loading: 0 });
    assert.deepStrictEqual(asked(w.edge()), ['seekFrame:200'], 'one seek');
  }, { model: { seekBaseMs: 1000 } });
});

test('a held seek that lands late, and a stale saved state set again, neither seek again nor move the bar back', () => {
  onPage('late', (page, w) => {
    const stale = page.ui.getState();
    page.act('seek', 200);
    page.advance(300);
    page.act('seek', 50);
    const from = w.bar.length;
    page.settle();
    assert.deepStrictEqual(asked(w.edge()), ['seekFrame:200', 'seekFrame:50']);
    assert.deepStrictEqual([...new Set(w.bar.slice(from))], [50], 'the bar stays on the newer frame');
    assert.strictEqual(page.player().currentFrame(), 50);
    const ops = w.edge().length;
    page.ui.setState(stale);
    page.settle();
    assert.strictEqual(w.edge().length, ops, 'a stale state asks nothing of the decoder');
    assert.strictEqual(page.tab().frame, 50, 'and the tab stays where the session is');
    assert.strictEqual(page.bar().frame, 50);
    const pos = page.posted.filter((m) => m.type === 'pos');
    assert.strictEqual(Math.round(pos[pos.length - 1].t * 30), 50, 'the saved place is the newer one');
  }, { model: { seekBaseMs: 1000 } });
});

test('a second picture with the same frame number reaches the picture observers though the session frame does not change', () => {
  onPage('same-number', (page) => {
    const landed = [];
    page.app.playback.on('landed', (e) => landed.push(e));
    page.act('seek', 9);
    page.settle();
    page.app.playerSession.execute(step(1));
    page.settle();
    let frames = 0;
    const off = page.app.playerSession.transport.subscribe(() => frames++);
    const before = frames;
    page.app.playerSession.execute(step(1));
    page.settle();
    off();
    const [first, second] = landed.slice(-2);
    assert.deepStrictEqual([first.frame, second.frame], [10, 10], 'two pictures, one number');
    assert.ok(second.receipt.pts > first.receipt.pts, `a later picture: ${first.receipt.pts} then ${second.receipt.pts}`);
    assert.ok(second.receipt.revision > first.receipt.revision, 'a new receipt');
    assert.strictEqual(page.bar().frame, 10);
    assert.strictEqual(frames, before, 'the session frame did not change');
  }, { model: { msRound: true, dense: [[10, 11]] } });
});

test('in Compare with an offset, a seek and a step reach each decoder once, the follower at its own frame', () => {
  onPage('compare', (page) => {
    page.act('setOffset', 'B', 10);
    page.settle();
    const a = page.player('A').edge.length;
    const b = page.player('B').edge.length;
    page.app.playerSession.execute(seek(100));
    page.app.playerSession.execute(step(1));
    page.settle();
    assert.deepStrictEqual(asked(page.player('A').edge.slice(a)), ['seekFrame:100', 'seekFrame:101']);
    assert.deepStrictEqual(asked(page.player('B').edge.slice(b)), ['seekFrame:110', 'seekFrame:111']);
    page.app.playerSession.execute({ type: 'nudgeOffset', clipId: 'B', direction: 1 });
    page.settle();
    assert.deepStrictEqual(asked(page.player('A').edge.slice(a)).length, 2, 'an offset asks nothing of the clock tile');
    assert.deepStrictEqual(asked(page.player('B').edge.slice(b)).slice(2), ['seekFrame:112']);
  }, { tiles: ['A', 'B'] });
});

test('the host showing another tab, then the first again, asks nothing of either decoder: each tab keeps its own place', () => {
  onPage('tabs', (page) => {
    const open = (clip, forceNewTab = false) => page.send({ type: 'openVideo', clipId: clip.id, label: clip.name, clip, forceNewTab });
    page.act('seek', 100);
    page.settle();
    open(B, true);
    page.advance(1000);
    page.act('seek', 50);
    page.settle();
    assert.deepStrictEqual([page.tab().tiles, page.tab().frame], [['B'], 50]);
    const a = page.player('A').edge.length;
    const b = page.app.players.get('B').edge.length;
    open(CLIP);
    page.settle();
    assert.deepStrictEqual([page.tab().tiles, page.tab().frame, page.tab().playing], [['A'], 100, false]);
    assert.deepStrictEqual(page.bar(), { frame: 100, seeking: false, loading: 0 });
    open(B);
    page.settle();
    assert.deepStrictEqual([page.tab().tiles, page.tab().frame, page.tab().playing], [['B'], 50, false]);
    assert.strictEqual(page.bar().frame, 50);
    assert.deepStrictEqual(asked(page.player('A').edge.slice(a)), [], 'the first tab\'s picture is still the confirmed one');
    assert.deepStrictEqual(asked(page.app.players.get('B').edge.slice(b)), [], 'and the second\'s');
  });
});

test('a file replaced while its seek is held plays the new file from 0, once; the seek is not sent to it', () => {
  onPage('replace', (page) => {
    page.act('seek', 200);
    page.advance(100);
    page.send({ type: 'replaceTile', oldId: 'A', clip: B, newId: 'B', label: 'b.mp4', autoPlay: true });
    assert.deepStrictEqual(page.bar(), { frame: 0, seeking: false, loading: 0 }, 'the bar is the new file\'s at once');
    page.advance(1000);
    const ops = asked(page.player('B').edge);
    assert.deepStrictEqual(ops.filter((x) => !/^set(Rate|Loop)/.test(x)), ['play'], `one Play, no seek: ${ops}`);
    assert.ok(page.tab().playing && page.tab().frame > 0 && page.tab().frame < 60, `plays from 0: ${page.tab().frame}`);
  }, { model: { seekBaseMs: 400 } });
});

test('a clip with no sound takes a seek, a step, Play and Pause once each', () => {
  onPage('no-audio', (page, w) => {
    page.act('seek', 100);
    page.wheel(1);
    page.settle();
    page.act('playPause');
    page.advance(500);
    page.act('playPause');
    page.settle();
    // The playback core settles a step with its own pause.
    assert.deepStrictEqual(asked(w.edge()), ['seekFrame:100', 'stepFrame:1', 'pause', 'play', 'pause']);
    assert.ok(page.tab().frame > 101 && !page.tab().playing);
  }, { model: { noAudio: true } });
});

test('paused and settled, the page asks for no animation frame, timer or decoder call', () => {
  onPage('rest', (page, w) => {
    page.act('seek', 100);
    page.settle();
    const ops = w.edge().length;
    const frames = w.bar.length;
    page.advance(5000);
    assert.ok(page.rested(), 'no animation frame is asked');
    assert.strictEqual(w.bar.length, frames, 'none ran');
    assert.strictEqual(w.edge().length, ops, 'nothing was asked of the decoder');
  });
});

test('disposed with a seek held and Play waiting on it: no timer, animation frame or listener is left, and nothing lands', () => {
  onPage('dispose', (page) => {
    const p = page.player();
    page.ui.bridge.run([seek(200), { type: 'play' }]);
    page.advance(100);
    page.dispose();
    const ops = asked(p.edge);
    page.advance(3000);
    assert.deepStrictEqual(page.leaks(), { timers: 0, frames: 0, global: [] });
    assert.deepStrictEqual(page.listenerDiff(), []);
    assert.deepStrictEqual(asked(p.edge), ops, 'nothing is asked of the decoder after dispose');
    assert.ok(!ops.includes('play'), `Play never started: ${ops}`);
  }, { model: { seekBaseMs: 1000 } });
});

done();
