'use strict';
// The four standard teardown cases (test/lib/teardown.js runTeardownContract) against the owners that end through the
// shared lifetime (media/session/lifetime.ts): the view mount seam, the session controller and the notice center.
// The first tests hold the contract itself to account: an owner that leaks in any of the usual ways must fail it.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
after(() => finish('teardown contract: all tests ran'));
const Session = require('../../media/dist/session-core');
const { ShellHost } = require('../../media/dist/webview-ui');
const { createDom } = require('./fake-dom');
const { runTeardownContract, trackFrames, TEARDOWN_CASES } = require('../lib/teardown');
const { FakeMediaEngine, FakePlatformHost, clip } = require('./fakes/session-fakes');

const { Lifetime, SessionController, NoticeCenter } = Session;

/** A window's timers as the session's scheduler (handles are the fake window's, counted by the contract). */
const winScheduler = (win) => ({
  now: () => 0, setTimeout: (fn, ms) => win.setTimeout(fn, ms), clearTimeout: (h) => win.clearTimeout(h),
});

/** A reply the test answers when it likes. */
function heldReply() {
  let answer = () => {};
  const promise = new Promise((resolve) => { answer = resolve; });
  return { promise, answer: (v) => answer(v) };
}

/**
 * A widget on the shared lifetime that binds a listener, a timer, a frame, a held drag and a pending reply. `leak`
 * names one way to get its ending wrong, as the reviews kept finding.
 */
function widgetOn(dom, leak = null) {
  const frames = trackFrames(dom);
  const effects = [];
  const mount = () => {
    const life = new Lifetime(dom.win);
    const button = dom.$('b');
    const w = { life, reply: heldReply(), frames };
    if (leak === 'listener') button.addEventListener('click', () => effects.push('click'));
    else life.listen(button, 'click', () => effects.push('click'));
    if (leak === 'frame-zero') {
      let handle = null;
      handle = dom.win.requestAnimationFrame(() => effects.push('frame'));
      life.onEnd(() => { if (handle) dom.win.cancelAnimationFrame(handle); });
    } else life.raf(() => effects.push('frame'));
    if (leak === 'timer-after-end') w.later = () => dom.win.setTimeout(() => effects.push('timer'), 10);
    else w.later = () => life.timeout(() => effects.push('timer'), 10);
    return w;
  };
  return {
    dom, mount, effects: () => effects.slice(),
    open: (w) => w.later(),
    interact: (w) => {
      dom.$('b').classList.add('dragging');
      w.life.onEnd(() => dom.$('b').classList.remove('dragging'));
      const reply = leak === 'late-reply' ? w.reply.promise.then((v) => ({ dropped: false, value: v })) : w.life.guard(w.reply.promise);
      reply.then((r) => { if (!r.dropped) effects.push(`reply ${r.value}`); });
      return () => { w.reply.answer('late'); if (leak === 'timer-after-end') w.later(); };
    },
    dispose: (w) => w.life.end(),
    works: (w) => {
      dom.$('b').click();
      frames.run();
      assert.deepEqual(effects.slice(-2), ['click', 'frame'], 'a remounted widget hears and draws');
    },
  };
}

test('the contract runs its four cases, each on a fresh page', async () => {
  const ran = await runTeardownContract(() => widgetOn(createDom('<button id="b"></button>')));
  assert.deepEqual(ran, TEARDOWN_CASES);
  assert.equal(ran.length, 4);
});

for (const [leak, expected] of [
  ['listener', /#b click: 1 listeners, was 0/],
  ['frame-zero', /1 pending animation frames, was 0/],
  ['timer-after-end', /pending timers|late answer has no side effect/],
  ['late-reply', /a late answer has no side effect/],
]) {
  test(`the contract catches a widget that leaks: ${leak}`, async () => {
    await assert.rejects(runTeardownContract(() => widgetOn(createDom('<button id="b"></button>'), leak)), expected);
  });
}

test('the view mount seam (ShellHost over MountLifetime) keeps the contract', async () => {
  await runTeardownContract(() => {
    const dom = createDom('<div id="root"><button id="play"></button></div>');
    const replies = [];
    const effects = [];
    const shell = {
      mount(_root, { scope }) {
        scope.listen(dom.$('play'), 'pointerdown', (e) => {
          const play = dom.$('play');
          play.setPointerCapture(e.pointerId);
          play.classList.add('dragging');
          scope.setTimeout(() => effects.push('hold'), 500);
          scope.onDispose(() => { play.releasePointerCapture(e.pointerId); play.classList.remove('dragging'); });
        });
        scope.listen(dom.win, 'resize', () => effects.push('resize'));
        return {
          api: {
            ask: () => {
              const reply = heldReply();
              replies.push(reply);
              reply.promise.then((v) => { if (scope.active) effects.push(v); });
            },
          },
        };
      },
    };
    const input = () => ({ bindKeyboard() {}, bindBar: () => null, bindStage: () => null, bindTiles: () => null, dispose() {} });
    return {
      dom,
      mount: () => new ShellHost(shell, { timers: dom.win, session: {}, createInput: input }),
      open: (host) => host.mount(dom.$('root')),
      interact: (host) => {
        dom.$('play').fire('pointerdown', { pointerId: 3, button: 0 });
        host.mounted.api.ask();
        return () => { for (const r of replies) r.answer('late reply'); };
      },
      effects: () => effects.slice(),
      dispose: (host) => host.dispose(),
      works: (host) => {
        dom.win.fire('resize', {});
        assert.deepEqual(effects.slice(-1), ['resize']);
      },
    };
  });
});

test('the session controller keeps the contract: timers, the host subscription and late host events', async () => {
  await runTeardownContract(() => {
    const dom = createDom('');
    const host = new FakePlatformHost();
    const engine = new FakeMediaEngine();
    return {
      dom,
      extra: () => (host.listeners.size ? [`host: ${host.listeners.size} listeners`] : []),
      mount: () => new SessionController({ engine, host, scheduler: winScheduler(dom.win) }),
      open: () => host.emit({ type: 'sessionState', clips: [clip('a')], order: ['a'], capture: false, maxVideos: 8 }),
      interact: (s) => {
        s.handlePlaybackEvent({ type: 'waiting', clipIds: ['a'] });
        s.execute({ type: 'toggleLoop' });
        return () => {
          host.emit({ type: 'openVideo', clip: clip('b'), compare: true });
          s.handleHostEvent({ type: 'toast', text: 'late' });
          s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: 10 });
          s.execute({ type: 'play' });
        };
      },
      effects: (s) => ({
        sent: host.sent.length, calls: engine.calls.length,
        views: [s.transport.value, s.layout.value, s.chrome.value],
      }),
      dispose: (s) => s.dispose(),
      works: (s) => {
        s.execute({ type: 'play' });
        assert.equal(s.transport.value.playing, true);
      },
    };
  });
});

test('the notice center and its boards keep the contract: a stale press after the end sends nothing', async () => {
  await runTeardownContract(() => {
    const dom = createDom('');
    const sent = [];
    const dismissed = [];
    return {
      dom,
      mount: () => {
        const center = new NoticeCenter({ send: (c) => sent.push(c) });
        return { center, board: center.open({ dismissals: {}, onDismiss: (k) => dismissed.push(k) }) };
      },
      open: ({ center, board }) => {
        board.show({ kind: 'info', text: 'first', action: { label: 'Go', id: 'go' } });
        center.list({ id: 'n1', priority: 'warning', text: 'listed', actions: [{ id: 'a1', label: 'Act' }] });
      },
      interact: ({ center, board }) => {
        board.show({ kind: 'error', text: 'second', action: { label: 'Retry', id: 'retry' } });
        const shown = center.listed.value[0];
        const retry = board.current.value.action;
        assert.ok(retry, 'the second notice shows its button');
        return () => {
          board.press(retry);
          board.closeByUser();
          board.markDismissed('info');
          board.show({ kind: 'info', text: 'late' });
          if (shown) center.act(shown.id, 'a1', shown.revision);
          center.list({ id: 'n2', priority: 'info', text: 'late listed', actions: [] });
        };
      },
      effects: ({ center, board }) => ({
        sent: sent.slice(), dismissed: dismissed.slice(), current: board.current.value, live: board.live.value,
        listed: center.listed.value.map((n) => n.id),
      }),
      dispose: ({ center }) => center.dispose(),
      works: ({ board }) => {
        board.press(board.current.value.action);
        assert.deepEqual(sent.slice(-1), [{ type: 'noticeAction', actionId: 'go' }]);
      },
    };
  });
});
