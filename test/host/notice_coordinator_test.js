'use strict';
// node test/run.js unit --grep notice_coordinator: src/notices/coordinator.js (ADR 0009) on a fake port, focus and
// clock: one notice on screen, priority then age, eligibility checked again before showing, "showing" ends on an
// answer or after a budget of focused window only, a parked notice still takes its answer, re-asking replaces,
// a late answer loses to a newer one, holds (the setup list, "Check Again"), dispose, and the VS Code port.
const { finish } = require('../lib/finish');
const assert = require('assert');
const { NoticeCoordinator, VsCodeNotificationPort, SHOWING_BUDGET_MS, awaitToast } = require('../../src/notices/coordinator');
const { fakeNoticePort, settle } = require('./fakes/notice-port');

function make() {
  const fake = fakeNoticePort();
  const logs = [];
  const coordinator = new NoticeCoordinator(fake.port, (line) => logs.push(line), fake.clock);
  return { ...fake, coordinator, logs };
}

/** A notice whose rules the test sets; `answers` lists what `answered` was called with. */
function notice(kind, over = {}) {
  const n = {
    name: `[t] ${kind}`, kind, key: kind, priority: 'tip', reask: 'once',
    ok: true, answers: [], applied: [], shownCount: 0,
    eligible: () => n.ok,
    render: () => ({ severity: 'info', text: `${kind} text`, actions: [{ id: 'yes', label: 'Yes' }] }),
    shown: () => { n.shownCount++; },
    answered: async (answer, context) => {
      n.answers.push(answer);
      n.applied.push(context.stillApplies);
      return context.alive() ? `did ${answer}` : 'not alive';
    },
    ...over,
  };
  return n;
}

const cases = {
  async 'one on screen: the next waits for the answer'() {
    const t = make();
    const a = t.coordinator.request(notice('a'));
    const b = t.coordinator.request(notice('b'));
    await settle();
    assert.deepStrictEqual(t.shown.map((s) => s.text), ['a text']);
    assert.deepStrictEqual(t.coordinator.snapshot().queued, ['b']);
    t.shown[0].answer('Yes');
    assert.deepStrictEqual(await a, { state: 'answered', answer: 'yes', result: 'did yes' });
    await settle();
    assert.deepStrictEqual(t.shown.map((s) => s.text), ['a text', 'b text']);
    t.shown[1].answer(undefined);
    assert.deepStrictEqual(await b, { state: 'answered', answer: 'closed', result: 'did closed' }, '× is the answer "closed"');
    assert.strictEqual(t.coordinator.busy, false);
  },

  async 'priority: problem, then setup, then tip; the same class oldest first'() {
    const t = make();
    const hold = t.coordinator.hold('setup list', { budgeted: false });
    for (const [kind, priority] of [['tip1', 'tip'], ['setup1', 'setup'], ['tip2', 'tip'], ['problem1', 'problem'], ['setup2', 'setup']]) {
      t.coordinator.request(notice(kind, { priority }));
    }
    await settle();
    assert.strictEqual(t.shown.length, 0, 'nothing while the setup list is up');
    assert.strictEqual(t.coordinator.snapshot().showing, 'setup list');
    hold.dispose();
    const order = [];
    for (let i = 0; i < 5; i++) {
      await settle();
      order.push(t.shown.at(-1).text.replace(' text', ''));
      t.shown.at(-1).answer('Yes');
    }
    assert.deepStrictEqual(order, ['problem1', 'setup1', 'setup2', 'tip1', 'tip2']);
  },

  async 'the budget counts focused window only; then the slot is free and the parked notice still takes its answer'() {
    const t = make();
    const first = notice('first');
    const a = t.coordinator.request(first);
    const b = t.coordinator.request(notice('second'));
    await settle();
    await t.advance(SHOWING_BUDGET_MS - 1000);
    assert.deepStrictEqual([t.shown.length, t.coordinator.snapshot().showing], [1, 'first']);
    t.setFocus(false);
    await t.advance(10 * SHOWING_BUDGET_MS);
    assert.strictEqual(t.shown.length, 1, 'time without focus does not count');
    t.setFocus(true);
    await t.advance(1000);
    assert.deepStrictEqual(t.shown.map((s) => s.text), ['first text', 'second text'], 'shown once the budget ran out');
    assert.match(t.logs.join('\n'), /\[t\] first: unanswered for 24 s of focused window, next notice may show/);
    t.shown[0].answer('Yes');
    assert.deepStrictEqual(await a, { state: 'answered', answer: 'yes', result: 'did yes' }, 'a late answer from the centre');
    assert.strictEqual(t.coordinator.snapshot().showing, 'second', 'and it does not end the newer one');
    t.shown[1].answer('Yes');
    await b;
  },

  async 'checked again before showing: a queued notice whose reason is gone expires; prepare may look things up'() {
    const t = make();
    const hold = t.coordinator.hold('setup list', { budgeted: false });
    const gone = notice('gone');
    const pending = t.coordinator.request(gone);
    let release;
    const looked = notice('looked', { prepare: () => new Promise((resolve) => { release = resolve; }) });
    const later = t.coordinator.request(looked);
    gone.ok = 'ffmpeg found';
    hold.dispose();
    assert.deepStrictEqual(await pending, { state: 'expired', why: 'ffmpeg found' });
    await settle();
    assert.strictEqual(t.shown.length, 0, 'not while prepare looks');
    const dup = await t.coordinator.request(notice('looked'));
    assert.deepStrictEqual(dup, { state: 'dropped', why: 'already queued' }, 'two tabs opening together ask once');
    release(true);
    await settle();
    assert.strictEqual(t.shown.length, 1);
    t.shown[0].answer('Yes');
    await later;

    const u = make();
    const checked = notice('checked', { prepare: async () => { checked.ok = 'declined meanwhile'; return true; } });
    assert.deepStrictEqual(await u.coordinator.request(checked), { state: 'expired', why: 'declined meanwhile' },
      'eligible() is asked again after prepare');
    const missing = notice('missing', { prepare: async () => 'nothing to offer' });
    assert.deepStrictEqual(await u.coordinator.request(missing), { state: 'expired', why: 'nothing to offer' });
    const ineligible = notice('ineligible', { ok: 'declined' });
    assert.deepStrictEqual(await u.coordinator.request(ineligible), { state: 'dropped', why: 'declined' });
    assert.strictEqual(u.shown.length, 0);
  },

  async 'a higher-priority notice arriving while a tip prepares goes first'() {
    const t = make();
    let release;
    const looking = new Promise((resolve) => { release = resolve; });
    let prepared = 0;
    t.coordinator.request(notice('tip', { prepare: () => { prepared++; return looking; } }));
    await settle();
    t.coordinator.request(notice('problem', { priority: 'problem' }));
    release(true);
    await settle();
    assert.deepStrictEqual(t.shown.map((s) => s.text), ['problem text']);
    t.shown[0].answer('Yes');
    await settle();
    assert.deepStrictEqual(t.shown.map((s) => s.text), ['problem text', 'tip text']);
    assert.strictEqual(prepared, 2, 'checked again right before it shows');
  },

  async 're-asking replaces: shown again at once; the earlier one settles as replaced and stores nothing'() {
    const t = make();
    const n1 = notice('prompt', { reask: 'replace', priority: 'setup' });
    const n2 = notice('prompt', { reask: 'replace', priority: 'setup', name: '[u] prompt' });
    const first = t.coordinator.request(n1);
    await settle();
    const second = t.coordinator.request(n2);
    await settle();
    assert.strictEqual(t.shown.length, 2, 'not held back by the one it replaces');
    t.shown[0].answer(undefined);
    assert.deepStrictEqual(await first, { state: 'replaced' });
    assert.deepStrictEqual(n1.answers, [], 'nothing stored or done');
    assert.strictEqual(t.logs.at(-1), '[t] prompt: replaced by a newer one');
    assert.strictEqual(t.coordinator.snapshot().showing, 'prompt', 'the newer one still holds the slot');
    t.shown[1].answer('Yes');
    assert.strictEqual((await second).state, 'answered');
    assert.strictEqual(t.coordinator.busy, false);
  },

  async 'a late answer acts once and loses to a newer answer'() {
    const t = make();
    const n1 = notice('prompt', { reask: 'replace' });
    const n2 = notice('prompt', { reask: 'replace' });
    const first = t.coordinator.request(n1);
    await settle();
    const second = t.coordinator.request(n2);
    await settle();
    t.shown[1].answer('Yes');
    await second;
    t.shown[0].answer('Yes');
    assert.deepStrictEqual(await first, { state: 'late' });
    assert.deepStrictEqual([n1.answers, n2.answers], [[], ['yes']]);
    assert.match(t.logs.at(-1), /yes came after a newer answer, ignored/);
  },

  async 'once: not asked again while it is shown or parked'() {
    const t = make();
    const a = t.coordinator.request(notice('offer'));
    await settle();
    assert.deepStrictEqual(await t.coordinator.request(notice('offer')), { state: 'dropped', why: 'already shown' });
    await t.advance(SHOWING_BUDGET_MS);
    assert.strictEqual(t.coordinator.busy, false);
    assert.deepStrictEqual(await t.coordinator.request(notice('offer')), { state: 'dropped', why: 'already shown' });
    t.shown[0].answer('Yes');
    await a;
    const again = t.coordinator.request(notice('offer'));
    await settle();
    assert.strictEqual(t.shown.length, 2, 'answered: its spec decides about asking again');
    t.shown[1].answer('Yes');
    await again;
  },

  async 'holds: the setup list blocks until it ends; a reply that may park ("Check Again") only for the budget'() {
    const t = make();
    const list = t.coordinator.hold('setup list', { budgeted: false });
    t.coordinator.request(notice('a'));
    await t.advance(10 * SHOWING_BUDGET_MS);
    assert.strictEqual(t.shown.length, 0, 'the user is in the list: no budget');
    list.dispose();
    list.dispose();
    await settle();
    assert.strictEqual(t.shown.length, 1);
    t.shown[0].answer('Yes');
    await settle();
    t.coordinator.hold('Check Again', { budgeted: true });
    t.coordinator.request(notice('b'));
    await t.advance(SHOWING_BUDGET_MS - 1000);
    assert.strictEqual(t.shown.length, 1);
    await t.advance(1000);
    assert.strictEqual(t.shown.length, 2, 'the parked "Check Again" no longer holds anything back');
  },

  async 'counts per kind for the debug hooks; resetSession clears them'() {
    const t = make();
    t.coordinator.request(notice('a', { ok: 'no' }));
    const shown = t.coordinator.request(notice('a', { reask: 'replace' }));
    await settle();
    assert.deepStrictEqual(t.coordinator.snapshot().kinds.a, { requested: 2, decided: 2, shown: 1 });
    assert.strictEqual(t.coordinator.snapshot().showing, 'a');
    t.shown[0].answer('Yes');
    await shown;
    t.coordinator.resetSession();
    assert.deepStrictEqual(t.coordinator.snapshot(), { showing: null, queued: [], kinds: {} });
  },

  async 'a failing show or answer rejects its request and frees the slot'() {
    const t = make();
    const broken = t.coordinator.request(notice('broken'));
    await settle();
    t.shown[0].fail(new Error('port gone'));
    await assert.rejects(broken, /port gone/);
    const throwing = t.coordinator.request(notice('throwing', { answered: async () => { throw new Error('action failed'); } }));
    await settle();
    t.shown[1].answer('Yes');
    await assert.rejects(throwing, /action failed/);
    const prepareFails = t.coordinator.request(notice('lookup', { prepare: async () => { throw new Error('lookup failed'); } }));
    await assert.rejects(prepareFails, /lookup failed/);
    const next = t.coordinator.request(notice('next'));
    await settle();
    assert.strictEqual(t.shown.length, 3);
    t.shown[2].answer('Yes');
    await next;
  },

  async 'checked again when the answer arrives: stored either way, the action is told it no longer applies'() {
    const t = make();
    const n = notice('offer');
    const asking = t.coordinator.request(n);
    await settle();
    n.ok = 'tested already';
    t.shown[0].answer('Yes');
    assert.deepStrictEqual(await asking, { state: 'answered', answer: 'yes', result: 'did yes' });
    assert.deepStrictEqual([n.answers, n.applied], [['yes'], [false]], 'answered once, told it no longer applies');
    assert.match(t.logs.at(-1), /\[t\] offer: yes after it stopped applying \(tested already\)/);
    const m = notice('fresh');
    const again = t.coordinator.request(m);
    await settle();
    t.shown[1].answer('Yes');
    await again;
    assert.deepStrictEqual(m.applied, [true]);
    const throwing = notice('throwing');
    const failing = t.coordinator.request(throwing);
    await settle();
    throwing.eligible = () => { throw new Error('state gone'); };
    t.shown[2].answer('Yes');
    await assert.rejects(failing, /state gone/);
    assert.strictEqual(t.coordinator.busy, false);
  },

  async 'a throwing eligible() when requested rejects that request, never the caller'() {
    const t = make();
    let outcome;
    assert.doesNotThrow(() => {
      outcome = t.coordinator.request(notice('broken', { eligible: () => { throw new Error('no state'); } }));
    });
    await assert.rejects(outcome, /no state/);
    assert.deepStrictEqual(t.coordinator.snapshot().kinds.broken, { requested: 1, decided: 1, shown: 0 });
    const next = t.coordinator.request(notice('next'));
    await settle();
    assert.strictEqual(t.shown.length, 1);
    t.shown[0].answer('Yes');
    await next;
  },

  async 'while an answer acts, nothing else shows until it ends or the action takes its own hold'() {
    const t = make();
    let tookHold;
    let release;
    const setup = notice('setup', {
      priority: 'problem',
      answered: async () => {
        await new Promise((resolve) => { tookHold = resolve; });
        const own = t.coordinator.hold('ffmpeg setup', { budgeted: false });
        await new Promise((resolve) => { release = resolve; });
        own.dispose();
        return 'set up';
      },
    });
    const asking = t.coordinator.request(setup);
    const tip = t.coordinator.request(notice('tip'));
    await settle();
    t.shown[0].answer('Yes');
    await settle();
    assert.deepStrictEqual(t.shown.map((s) => s.text), ['setup text'], 'the tip waits while the answer is on its way');
    tookHold();
    await settle();
    assert.strictEqual(t.coordinator.snapshot().showing, 'ffmpeg setup', 'the action\'s own hold takes over');
    release();
    await asking;
    await settle();
    assert.deepStrictEqual(t.shown.map((s) => s.text), ['setup text', 'tip text']);
    t.shown[1].answer('Yes');
    await tip;

    const u = make();
    const quick = u.coordinator.request(notice('quick'));
    const after = u.coordinator.request(notice('after'));
    await settle();
    u.shown[0].answer('Yes');
    await quick;
    await settle();
    assert.strictEqual(u.shown.length, 2, 'an answer that takes no hold frees the slot when it returns');
    u.shown[1].answer('Yes');
    await after;

    const v = make();
    let stuck;
    v.coordinator.request(notice('slow', { answered: () => new Promise((resolve) => { stuck = resolve; }) }));
    v.coordinator.request(notice('waiting'));
    await settle();
    v.shown[0].answer('Yes');
    await settle();
    assert.strictEqual(v.shown.length, 1);
    await v.advance(SHOWING_BUDGET_MS);
    assert.strictEqual(v.shown.length, 2, 'an action that never ends holds back only for the budget');
    stuck();
  },

  async 'awaitToast: around a toast that may park, an unbounded hold counts the budget, then holds again'() {
    const t = make();
    const hold = t.coordinator.hold('ffmpeg setup', { budgeted: false });
    t.coordinator.request(notice('a'));
    let answerToast;
    const toast = new Promise((resolve) => { answerToast = resolve; });
    const waiting = awaitToast(hold, toast);
    await t.advance(SHOWING_BUDGET_MS - 1000);
    assert.strictEqual(t.shown.length, 0, 'the toast may still be on screen');
    await t.advance(1000);
    assert.strictEqual(t.shown.length, 1, 'parked in the notification centre: the next notice may show');
    t.shown[0].answer('Yes');
    await settle();
    answerToast('Choose Another…');
    assert.strictEqual(await waiting, 'Choose Another…');
    t.coordinator.request(notice('b'));
    await t.advance(10 * SHOWING_BUDGET_MS);
    assert.strictEqual(t.shown.length, 1, 'back in our flow (a file dialog): unbounded again');
    assert.strictEqual(t.coordinator.snapshot().showing, 'ffmpeg setup');
    hold.dispose();
    await settle();
    assert.strictEqual(t.shown.length, 2);
    t.shown[1].answer('Yes');
    await settle();

    const u = make();
    const h = u.coordinator.hold('ffmpeg setup', { budgeted: false });
    await assert.rejects(awaitToast(h, Promise.reject(new Error('toast failed'))), /toast failed/);
    u.coordinator.request(notice('c'));
    await u.advance(10 * SHOWING_BUDGET_MS);
    assert.strictEqual(u.shown.length, 0, 'a failed toast restores the hold too');
    h.dispose();
    await settle();
    assert.strictEqual(u.shown.length, 1);
    assert.strictEqual(await awaitToast(null, Promise.resolve('x')), 'x', 'no coordinator: just the toast');
  },

  async 'dispose: queued and shown notices settle as disposed; later answers store and do nothing'() {
    const t = make();
    const shownNotice = notice('shown');
    const shown = t.coordinator.request(shownNotice);
    const queued = t.coordinator.request(notice('queued'));
    await settle();
    t.coordinator.dispose();
    assert.deepStrictEqual([await shown, await queued], [{ state: 'disposed' }, { state: 'disposed' }]);
    t.shown[0].answer('Yes');
    await settle();
    assert.deepStrictEqual(shownNotice.answers, []);
    assert.deepStrictEqual(await t.coordinator.request(notice('after')), { state: 'dropped', why: 'disposed' });
    assert.strictEqual(t.timers.size, 0, 'no timer left');
    t.coordinator.hold('late', { budgeted: true }).dispose();
    t.coordinator.dispose();
  },

  async 'disposed while acting: the action is told'() {
    const t = make();
    let release;
    const n = notice('slow', {
      answered: async (answer, context) => { await new Promise((resolve) => { release = resolve; }); return context.alive(); },
    });
    const outcome = t.coordinator.request(n);
    await settle();
    t.shown[0].answer('Yes');
    await settle();
    t.coordinator.dispose();
    release();
    assert.deepStrictEqual(await outcome, { state: 'disposed' });
  },

  async 'the VS Code port: info or warning with the labels, answered by id; focus from the window state'() {
    const sent = [];
    let listener;
    const window = {
      state: { focused: false },
      showInformationMessage: async (...a) => { sent.push(['info', ...a]); return a[1]; },
      showWarningMessage: async (...a) => { sent.push(['warning', ...a]); return undefined; },
      onDidChangeWindowState: (l) => { listener = l; return { dispose() {} }; },
    };
    const port = new VsCodeNotificationPort(window);
    const actions = [{ id: 'setUp', label: 'Set up' }, { id: 'never', label: 'Never' }];
    assert.strictEqual(await port.show({ severity: 'info', text: 'text', actions }), 'setUp');
    assert.strictEqual(await port.show({ severity: 'warning', text: 'warn', actions }), undefined);
    assert.deepStrictEqual(sent, [['info', 'text', 'Set up', 'Never'], ['warning', 'warn', 'Set up', 'Never']]);
    assert.strictEqual(port.focused, false);
    const seen = [];
    port.onDidChangeFocus((f) => seen.push(f));
    listener({ focused: true });
    assert.deepStrictEqual(seen, [true]);
    const bare = new VsCodeNotificationPort({ showInformationMessage: async () => undefined, showWarningMessage: async () => undefined });
    assert.strictEqual(bare.focused, true);
    bare.onDidChangeFocus(() => {}).dispose();
  },
};

let complete = false;
process.on('beforeExit', () => {
  if (!complete) { console.error('notice coordinator: a case never settled'); process.exitCode = 1; }
});

(async () => {
  for (const [name, fn] of Object.entries(cases)) {
    try { await fn(); } catch (e) { e.message = `${name}: ${e.message}`; throw e; }
  }
  complete = true;
  finish(`notice coordinator: ${Object.keys(cases).length} cases ok`);
})().catch((e) => { console.error(e); process.exit(1); });
