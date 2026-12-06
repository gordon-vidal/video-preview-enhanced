'use strict';
// A fake VS Code notification port (each shown notice answers when the test says so), window focus and timers on a
// virtual clock, for the NoticeCoordinator and its specs.

function fakeNoticePort() {
  let now = 1000;
  let focused = true;
  const focusListeners = new Set();
  const timers = new Set();
  const shown = [];
  const port = {
    get focused() { return focused; },
    onDidChangeFocus(listener) { focusListeners.add(listener); return { dispose: () => focusListeners.delete(listener) }; },
    show(notice) {
      let settle;
      let fail;
      const answer = new Promise((resolve, reject) => { settle = resolve; fail = reject; });
      shown.push({
        ...notice,
        labels: notice.actions.map((a) => a.label),
        /** A label, or undefined for × (and for VS Code closing it when an identical one is added). */
        answer: (label) => settle(label === undefined ? undefined : notice.actions.find((a) => a.label === label)?.id),
        fail,
      });
      return answer;
    },
  };
  const clock = {
    now: () => now,
    after(ms, run) {
      const timer = { at: now + ms, run };
      timers.add(timer);
      return { dispose: () => timers.delete(timer) };
    },
  };
  /** Moves the clock in steps, firing due timers on the way. */
  async function advance(ms) {
    const end = now + ms;
    for (;;) {
      const due = [...timers].filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      now = Math.max(now, due.at);
      timers.delete(due);
      due.run();
      await settle();
    }
    now = end;
    await settle();
  }
  function setFocus(value) {
    focused = value;
    for (const listener of focusListeners) listener(value);
  }
  return { port, clock, shown, advance, setFocus, timers };
}

/** Lets pending promise callbacks run. */
async function settle(rounds = 5) {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
}

function memoryStore(entries = []) {
  const map = new Map(entries);
  return { map, get: (k) => map.get(k), update: async (k, v) => { map.set(k, v); } };
}

module.exports = { fakeNoticePort, settle, memoryStore };
