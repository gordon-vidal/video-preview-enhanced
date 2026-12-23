'use strict';
// node test/run.js unit --grep debug_probe: Layer 1 unit tests for media/debug-probe.js
// (installing, command dispatch, probe queries, passive 60Hz continuity telemetry sampling/reporting,
// generation boundaries across seeks/loops, pageErrors, and idempotent teardown).
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const VpeDebugProbe = require('../../media/debug-probe');
const { load } = require('./mock_vscode');
const { createDebugCommands } = require('../../src/debug-cmd');

async function resetProbe(full) {
  const config = new Map([['files.associations', { '*.video': 'video' }], ['unrelated', true]]);
  const store = (key) => {
    const values = new Map([[key, true]]);
    return { keys: () => [...values.keys()], update: async (k) => values.delete(k) };
  };
  const context = { globalState: store('global'), workspaceState: store('workspace'), subscriptions: [] };
  let onWrite;
  let done;
  const completed = new Promise((resolve) => { done = resolve; });
  const command = { id: 7, resetState: full ? { full: true, settingsKeys: ['files.associations'] } : true };
  createDebugCommands({
    logFile: 'fixture',
    log: done,
    fs: {
      watchFile: (_, options, listener) => { onWrite = listener; },
      readFile: (_, encoding, callback) => callback(null, JSON.stringify(command)),
    },
    vscode: {
      commands: { executeCommand: async () => {} },
      workspace: { getConfiguration: () => ({ update: async (key) => config.delete(key) }) },
      ConfigurationTarget: { Global: 1 },
    },
  }).install(context);
  onWrite();
  assert.equal(await completed, 'debug done 7 resetState');
  assert.deepEqual(context.globalState.keys(), []);
  assert.deepEqual(context.workspaceState.keys(), full ? [] : ['workspace']);
  assert.equal(config.has('files.associations'), !full);
  assert.equal(config.get('unrelated'), true);
}

async function clipboardProbe() {
  let current = 'private clipboard fixture';
  const original = current;
  const logged = [];
  let command = '';
  let onWrite;
  let done;
  createDebugCommands({
    logFile: 'fixture',
    log: (line) => { logged.push(line); done(line); },
    fs: {
      watchFile: (_, options, listener) => { onWrite = listener; },
      readFile: (_, encoding, callback) => callback(null, command),
    },
    vscode: { env: { clipboard: {
      readText: async () => current,
      writeText: async (value) => { current = value; },
    } } },
  }).install({ subscriptions: [] });

  async function request(clipboard) {
    const result = new Promise((resolve) => { done = resolve; });
    command += JSON.stringify({ clipboard, expected: 'sample.mp4' }) + '\n';
    onWrite();
    return JSON.parse((await result).slice('debug clipboard '.length));
  }

  assert.deepEqual(await request('snapshot'), { matched: true });
  assert.equal((await request('verify')).matched, false);
  current = 'vscode://example.player/open?file=sample.mp4';
  assert.equal((await request('verify')).matched, true);
  assert.equal((await request('restore')).matched, true);
  assert.equal(current, original);
  assert.ok(logged.every((line) => !line.includes(original) && !line.includes('vscode://')));
}

function makeElem(id = '', tagName = 'DIV') {
  const attrs = {};
  const classes = new Set();
  const listeners = {};
  return {
    id,
    tagName,
    hidden: false,
    disabled: false,
    textContent: '',
    innerText: '',
    title: '',
    value: '0',
    min: '0.25',
    max: '100',
    width: 1920,
    height: 1080,
    offsetWidth: 100,
    offsetHeight: 30,
    className: 'fit',
    dataset: { mode: 'fit' },
    style: { left: '0%', width: '100%', imageRendering: '' },
    children: [],
    nodeType: 1,
    parentElement: null,
    nextElementSibling: null,
    classList: {
      toggle(c, on) { if (on) classes.add(c); else classes.delete(c); },
      contains(c) { return classes.has(c); },
    },
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return k in attrs ? attrs[k] : null; },
    hasAttribute(k) { return k in attrs; },
    removeAttribute(k) { delete attrs[k]; },
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 640, height: 360 }),
    querySelectorAll: () => [],
    querySelector: () => null,
    closest: () => null,
    matches: () => false,
    focus() {},
    click() { this.clicked = (this.clicked || 0) + 1; },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    dispatchEvent(ev) {
      this.lastEvent = ev;
      for (const fn of listeners[ev.type] || []) fn(ev);
      return true;
    },
  };
}

function createHarness(initialPlayer = null) {
  let now = 1000;
  let player = initialPlayer;
  const logs = [];
  const winListeners = {};
  const rafQueue = new Map();
  const intervals = new Map();
  const timeouts = new Map();
  let seq = 0;

  const elements = new Map();
  const el = (id, tag = 'DIV') => {
    if (!elements.has(id)) elements.set(id, makeElem(id, tag));
    return elements.get(id);
  };
  for (const id of [
    'stage', 'canvas', 'overlay', 'message', 'hint', 'action', 'dropHint', 'startCompareBackdrop',
    'notice', 'noticeText', 'noticeClose', 'pxgrid', 'pxread', 'goto', 'stats', 'subs', 'live',
    'thumb', 'xray', 'xrayLegend', 'xrayTip', 'xrayChapters', 'scopes',
    'bar', 'play', 'prev', 'next', 'seek', 'buffered', 'tip', 'time', 'now', 'dur', 'rate',
    'mute', 'volume', 'infoBtn', 'full', 'cog', 'picBtn', 'panel', 'sheet', 'toast', 'abMarks', 'tracks',
  ]) el(id);
  el('notice').hidden = true;
  el('overlay').hidden = true;
  el('toast').hidden = true;
  el('panel').hidden = true;
  el('sheet').hidden = true;
  el('tip').hidden = true;
  el('abMarks').hidden = true;
  el('compareBackdrop').hidden = true;
  el('rate').textContent = '1×';
  el('time').textContent = '0:01.000 / 0:03.000';
  el('seek').value = '30';
  el('seek').max = '89';

  const ui = Object.fromEntries([
    'bar', 'play', 'prev', 'next', 'seek', 'buffered', 'tip', 'time', 'now', 'dur', 'rate',
    'mute', 'volume', 'infoBtn', 'full', 'cog', 'picBtn', 'panel', 'sheet', 'toast', 'abMarks', 'tracks', 'live',
  ].map((k) => [k, el(k)]));

  const doc = {
    body: makeElem('body', 'BODY'),
    activeElement: el('play', 'BUTTON'),
    documentElement: { clientWidth: 1280, clientHeight: 720 },
    getElementById: (id) => elements.get(id) || null,
    querySelector: (sel) => (sel === '#play' ? el('play') : null),
    querySelectorAll: (sel) => (sel === '#play' ? [el('play')] : []),
    elementFromPoint: () => el('canvas'),
    createElement: (tag) => makeElem('', tag.toUpperCase()),
    dispatchEvent(ev) { this.lastEvent = ev; return true; },
  };

  const win = {
    crossOriginIsolated: false,
    devicePixelRatio: 1.5,
    navigator: { hardwareConcurrency: 8, userAgent: 'MockVSCode' },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', outlineStyle: 'solid', outlineWidth: '1px' }),
    addEventListener(type, fn) { (winListeners[type] = winListeners[type] || []).push(fn); },
    removeEventListener(type, fn) {
      if (!winListeners[type]) return;
      winListeners[type] = winListeners[type].filter((f) => f !== fn);
    },
    emit(type, ev) { for (const fn of [...(winListeners[type] || [])]) fn(ev); },
  };

  const actions = { steps: [], rates: [], tools: [], panels: [], ctx: [] };
  const probe = VpeDebugProbe.install({
    log: (...a) => logs.push(a.join(' ')),
    getPlayer: () => player,
    isLibavPlayer: (p) => !!(p && p.queue),
    stage: el('stage'),
    canvas: el('canvas'),
    overlay: el('overlay'),
    message: el('message'),
    hint: el('hint'),
    actionBtn: el('action'),
    dropHint: el('dropHint'),
    compareBackdrop: el('compareBackdrop'),
    ui,
    controls: {
      view: () => null,
      sheetOpen: () => false,
      show: (v) => actions.panels.push(v),
      closeAll: () => actions.panels.push('close'),
    },
    ctxMenu: {
      open: (x, y) => actions.ctx.push(['open', x, y]),
      close: () => actions.ctx.push(['close']),
      snapshot: () => null,
    },
    insp: {
      picture: () => ({ mode: 'fit', zoom: 1, panX: 0, panY: 0 }),
      zoomedSize: () => ({ w: 1920, h: 1080, zoomed: false }),
    },
    scopes: {
      mode: () => null,
      analysis: () => null,
      perf: () => ({ ms: 0 }),
      columnLevels: () => [0, 0],
      targets75: () => [],
    },
    hdr: {
      debugPixels: async () => ({ hdr: false }),
      probe: async () => ({ supported: true }),
    },
    ab: {
      presentationRange: () => null,
    },
    frameText: (f, n) => `#${f + 1}/${n || '?'}`,
    step: (d) => actions.steps.push(d),
    setRate: (r) => actions.rates.push(r),
    runTool: (l) => { actions.tools.push(l); return l === 'Scopes'; },
    getToolCount: () => 5,
    getState: () => ({
      prefs: { jump: { arrow: 5, shift: 1, ctrl: 'frame' } },
      volume: 0.8,
      muted: true,
      loop: true,
      streamQ: null,
      playback: { decision: 'native', restored: { frame: 20, playing: false }, exactSize: [3840, 2160] },
      loopStats: { frames: 12, rests: 1 },
      loopBusy: '',
      picturePct: 100,
      seekDragging: false,
      volumeDragging: false,
    }),
    win,
    doc,
    perf: { now: () => now },
    raf(cb) {
      const id = ++seq;
      rafQueue.set(id, cb);
      return id;
    },
    caf(id) { rafQueue.delete(id); },
    setIntervalFn(cb, ms) {
      const id = ++seq;
      intervals.set(id, { cb, ms });
      return id;
    },
    clearIntervalFn(id) { intervals.delete(id); },
    setTimeoutFn(cb, ms) {
      const id = ++seq;
      timeouts.set(id, { cb, ms });
      return id;
    },
    clearTimeoutFn(id) { timeouts.delete(id); },
  });

  function stepRaf(dtMs = 16.67) {
    now += dtMs;
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of entries) cb(now);
  }

  function flushTimeouts() {
    const entries = [...timeouts.entries()];
    timeouts.clear();
    for (const [, { cb }] of entries) cb();
  }

  function sendDebug(m) {
    win.emit('message', { data: { type: 'debug', ...m } });
  }

  function askProbe(action, extra = {}) {
    const before = logs.length;
    const id = ++seq;
    sendDebug({ action, id, ...extra });
    const line = logs.slice(before).find((l) => l.startsWith(`${action} {`));
    assert.ok(line, `expected log line for ${action}`);
    return JSON.parse(line.slice(action.length + 1));
  }

  return {
    probe,
    logs,
    ui,
    actions,
    win,
    doc,
    el,
    elements,
    rafQueue,
    intervals,
    timeouts,
    winListeners,
    stepRaf,
    flushTimeouts,
    sendDebug,
    askProbe,
    setPlayer: (p) => { player = p; },
    getNow: () => now,
  };
}

// The probes' act('name') / dispatch('name') calls are swallowed when the name is missing: a deleted action silently orphans them.
function probeActionContract() {
  const fs = require('node:fs');
  const path = require('node:path');
  const read = (...p) => fs.readFileSync(path.join(__dirname, '..', '..', ...p), 'utf8');
  const view = read('media', 'page', 'SveltePageView.ts');
  const start = view.indexOf('private readonly actions = {');
  assert.ok(start > 0, 'SveltePageView.actions not found');
  const end = view.indexOf('\n  };', start);
  const defined = new Set([...view.slice(start, end).matchAll(/^ {4}(\w+):/gm)].map((m) => m[1]));
  assert.ok(defined.has('playPause') && defined.has('seek') && defined.size > 20, `parsed SveltePageView.actions: ${[...defined]}`);
  // Known orphans (the Details tool's ⓘ panel has no Svelte action yet): remove the entry when the probe is rewired.
  const knownOrphans = new Set(['info']);
  const used = new Set([...read('media', 'player-probe.js').matchAll(/\b(?:act|dispatch)\(\s*'(\w+)'/g)].map((m) => m[1]));
  assert.ok(used.has('playPause') && used.has('seek'), 'found the probe action calls');
  const missing = [...used].filter((n) => !defined.has(n) && !knownOrphans.has(n));
  assert.deepEqual(missing, [], `media/player-probe.js dispatches actions SveltePageView.actions does not define: ${missing}`);
  for (const n of knownOrphans) assert.ok(used.has(n) && !defined.has(n), `${n} is no longer an orphan: drop it from knownOrphans`);
}

// Debug on, probe files absent (an installed VSIX with VPE_LOG): no probe tag, inlined (remote) or linked, unless all
// three are there; the page stays debug (its CSP and cfg.debug).
async function probeFilesAbsent(htmlOf) {
  const fs = require('node:fs');
  const path = require('node:path');
  const PROBES = Object.values(require('../../media/page-manifest.json').debugScripts);
  const env = { VPE_LOG: path.join(require('node:os').tmpdir(), 'vpe-debug-probe-test.log') };
  const tagged = (html, f) => html.includes(`/${f}"`) || html.includes(`data-src="${f}"`);
  const real = fs.existsSync;
  for (const absent of [PROBES, ...PROBES.map((f) => [f])]) {
    const gone = new Set(absent.map((f) => path.join(__dirname, '..', '..', 'media', f).toLowerCase()));
    fs.existsSync = (p) => !gone.has(String(p).toLowerCase()) && real(p);
    try {
      for (const remote of [undefined, 'ssh-remote']) {
        const html = await htmlOf(env, (v) => { v.env.remoteName = remote; });
        for (const f of PROBES) assert.ok(!tagged(html, f), `${f} not in the page (absent: ${absent}, remote: ${remote})`);
        assert.ok(html.includes('"debug":true'), 'cfg.debug stays on');
      }
    } finally { fs.existsSync = real; }
  }
}

// The page boots with cfg.debug and no VpePlayerProbe, on the inert probes.
function bootWithoutProbes() {
  const { withPage } = require('./unified-page-fixture');
  let booted = false;
  withPage(({ send, win }) => {
    send({ type: 'open' });
    assert.equal(win.vpe, undefined, 'no probe installed');
    booted = true;
  }, { cfg: { debug: true }, extraWidgets: { VpePlayerProbe: undefined }, raf: true });
  assert.ok(booted);
}

// 1. HTML script wiring in src/extension.js: the probes load (with the CSP nonce) only when VPE_LOG makes the page debug.
(async () => {
  probeActionContract();
  await clipboardProbe();
  await resetProbe(false);
  await resetProbe(true);
  const path = require('node:path');
  const clip = path.join(__dirname, '..', '..', 'media', 'probe', 'hevc_10_2160.mkv');
  const htmlOf = async (env, setup) => {
    const h = load({ env, setup });
    const s = h.open(clip);
    await s.shown;
    const html = s.panel.webview.html;
    s.panel.dispose();
    h.dispose();
    return html;
  };
  const html = await htmlOf({ VPE_LOG: path.join(require('node:os').tmpdir(), 'vpe-debug-probe-test.log') });
  const probeIdx = html.indexOf('debug-probe.js"');
  assert.ok(probeIdx > 0 && probeIdx < html.indexOf('player-probe.js"'), 'debug-probe.js loads before player-probe.js with VPE_LOG');
  assert.ok(html.includes('player-probe.js"') && html.includes('compare-debug.js"'));
  const plain = await htmlOf({ VPE_LOG: undefined });
  for (const f of ['debug-probe.js', 'player-probe.js', 'compare-debug.js']) assert.ok(!plain.includes(f), `${f} is not in a normal user's page`);

  await probeFilesAbsent(htmlOf);
  bootWithoutProbes();

  // The Svelte stage's cells come back in layout order, from the stage's own children only.
  const { stageCells } = require('../../media/compare-debug');
  const box = (id, left, top) => ({ id, getBoundingClientRect: () => ({ left, top, width: 100, height: 80 }) });
  const asked = [];
  const root = { querySelectorAll: (selector) => { asked.push(selector); return [box('add', 100, 80), box('B', 100, 0.3), box('C', 0, 80), box('A', 0, 0)]; } };
  assert.deepEqual(stageCells(root).map((el) => el.id), ['A', 'B', 'C', 'add'], 'rows, then left to right; half a pixel is one row');
  assert.ok(/\[data-stage\] > \[data-tile\]/.test(asked[0]) && /\[data-stage\] > \[data-add-cell\]/.test(asked[0]), 'only the stage\'s own tiles and Add button');
  assert.deepEqual(stageCells(null), []);
})().then(async () => {
  // 2. Installation, command dispatch, and probe queries (before and after a player is attached).
  const h = createHarness(null);
  h.sendDebug({ action: 'state', id: 1 });
  const state = JSON.parse(h.logs.find((line) => line.startsWith('state ')).slice(6));
  assert.deepEqual(state.playback, {
    decision: 'native', restored: { frame: 20, playing: false }, exactSize: [3840, 2160],
  });
  assert.match(h.logs[0], /^webview env: crossOriginIsolated=false/);
  assert.equal(h.intervals.size, 1, 'status interval installed');
  assert.equal(h.rafQueue.size, 0, 'no RAF loop scheduled when no player is playing');

  // Probe works even before a player exists (e.g. error screen inspection).
  const s0 = h.askProbe('state');
  assert.deepEqual(s0.missing, [], 'every control the probes need is on the page');
  // A control the page lost reads as a stand-in (media/page/StageLookup.ts): the probes name it instead of reading it.
  const realCog = h.ui.cog;
  h.ui.cog = { id: 'cog', standIn: true, hidden: true, getAttribute: () => null };
  assert.deepEqual(h.askProbe('state').missing, ['cog'], 'state names the stand-in');
  assert.deepEqual(h.askProbe('a11y').missing, ['cog'], 'a11y names the stand-in');
  assert.equal(h.askProbe('a11y').controls.cog, null, 'a stand-in has no attributes to read');
  h.ui.cog = realCog;
  assert.equal(s0.playing, false);
  assert.equal(s0.volume, 0.8);
  assert.equal(s0.telemetry.samples, 0);

  // The Svelte seek bar is a role=slider element: its values are aria-value*, not .value/.max, and pointer events go to it.
  {
    const seek = h.el('seek');
    seek.setAttribute('role', 'slider');
    seek.setAttribute('aria-valuemax', '499');
    seek.setAttribute('aria-valuenow', '300');
    delete seek.value;
    delete seek.max;
    const bar = h.askProbe('state');
    assert.equal(bar.seekMax, 499, 'seekMax from aria-valuemax');
    assert.equal(bar.seekValue, 300, 'seekValue from aria-valuenow');
    assert.equal(bar.seekDisabled, false);
    seek.setAttribute('aria-disabled', 'true');
    assert.equal(h.askProbe('state').seekDisabled, true, 'aria-disabled is the slider disabled state');
    seek.setAttribute('aria-disabled', 'false');
    const seen = [];
    for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointerleave']) {
      seek.addEventListener(type, (e) => {
        seen.push([e.type, e.clientX]);
        if (type === 'pointerdown' || type === 'pointermove') {
          const next = Math.round(((e.clientX - 10) / 640) * 499);
          queueMicrotask(() => seek.setAttribute('aria-valuenow', String(next)));
        }
      });
    }
    const hadPointerEvent = 'PointerEvent' in globalThis;
    if (!hadPointerEvent) globalThis.PointerEvent = class { constructor(type, init) { this.type = type; Object.assign(this, init); } };
    const flushScrub = async (id, extra) => {
      h.sendDebug({ action: 'scrub', id, ...extra });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      const line = h.logs.find((l) => l.startsWith('scrub ') && JSON.parse(l.slice('scrub '.length)).id === id);
      assert.ok(line, `scrub ${id} logged after Svelte microtask flush`);
      return JSON.parse(line.slice('scrub '.length));
    };
    try {
      const r1 = await flushScrub(88, { frac: 0.5 });
      const r2 = await flushScrub(89, { frac: 0.25, end: true, off: true });
      assert.equal(r1.value, 250, 'scrub reply reflects flushed aria-valuenow');
      assert.equal(r2.value, 125, 'scrub end reply reflects flushed aria-valuenow');
      h.sendDebug({ action: 'trace', id: 90, ms: 1, input: { action: 'dom', ev: 'pointerdown', frac: 0.5 } });
      h.sendDebug({ action: 'trace', id: 91, ms: 1, input: { action: 'dom', ev: 'pointerup', frac: 0.5 } });
      h.stepRaf(20); // ends both traces (their 1 ms windows)
    } finally { if (!hadPointerEvent) delete globalThis.PointerEvent; }
    // getBoundingClientRect is {left 10, width 640}: 0.5 -> 330, 0.25 -> 170.
    assert.deepEqual(seen.map(([type]) => type), ['pointerdown', 'pointermove', 'pointerup', 'pointerleave', 'pointerdown', 'pointerup'], 'every pointer event reached the slider, including pointerleave on off-track release');
    assert.deepEqual(seen.map(([, x]) => x), [330, 170, 170, 170, 330, 330]);
  }

  // Loading as the Svelte page marks it: the central ring, one ring per Compare tile, and the seek bar's own cue, which
  // stays while a quick preview hides the ring.
  {
    const seek = h.el('seek');
    const realAll = h.doc.querySelectorAll;
    const page = { '[data-tile-loading]': 0, '[data-lifecycle="loading"]': 0 };
    h.doc.querySelectorAll = (sel) => sel.split(',').flatMap((one) => Array.from({ length: page[one.trim()] || 0 }, () => makeElem()));
    let traceId = 900;
    const read = () => {
      const { loading, seekPulse } = h.askProbe('state');
      const id = ++traceId;
      h.sendDebug({ action: 'trace', id, ms: 1 });
      h.stepRaf(20);
      const line = h.logs.find((l) => l.startsWith('trace {') && JSON.parse(l.slice(6)).id === id);
      assert.ok(line, `trace ${id} logged`);
      const row = JSON.parse(line.slice(6)).rows[0];
      return { state: [loading, seekPulse], trace: row.slice(3, 5) };
    };
    const both = (loading, pulse) => ({ state: [loading, pulse], trace: [loading, pulse] });
    assert.deepEqual(read(), both(0, false), 'idle');
    page['[data-lifecycle="loading"]'] = 1;
    seek.setAttribute('data-seek-loading', '');
    assert.deepEqual(read(), both(1, true), 'one video: the central ring and the bar');
    page['[data-lifecycle="loading"]'] = 0;
    assert.deepEqual(read(), both(0, true), 'a quick preview hides the ring, the bar still pulses');
    page['[data-tile-loading]'] = 2;
    assert.deepEqual(read(), both(2, true), 'Compare: one ring per loading tile');
    const realSeek = h.ui.seek;
    h.ui.seek = { ...realSeek, standIn: true };
    assert.equal(h.askProbe('state').seekPulse, false, 'no seek bar on the page, no pulse');
    h.ui.seek = realSeek;
    seek.removeAttribute('data-seek-loading');
    h.doc.querySelectorAll = realAll;
  }

  let playing = false;
  let t = 1.0;
  let frame = 30;
  let gen = 0;
  let shownCount = 31;
  let seekTarget = null;
  const seeks = [];
  const p = {
    queue: [],
    cfg: { native: false },
    meta: { duration: 3, label: 'test' },
    vmode: 'webcodecs',
    amode: 'webcodecs',
    fps: 30,
    n: 90,
    rate: 1,
    firstShown: true,
    eof: false,
    get gen() { return gen; },
    get shownCount() { return shownCount; },
    get seekTarget() { return seekTarget; },
    isPlaying: () => playing,
    currentTime: () => t,
    currentFrame: () => frame,
    ac: { state: 'running', currentTime: 2.5 },
    loopWraps: 2,
    audioMaster: () => true,
    play: () => { playing = true; },
    pause: () => { playing = false; },
    seekTime: (target) => { seeks.push(target); gen++; t = target; frame = Math.round(target * 30); shownCount++; },
    rel: (x) => x,
    now: () => t,
  };
  h.setPlayer(p);
  const playback = h.askProbe('state');
  assert.deepEqual(playback.audioClock, { master: true, state: 'running', contextTime: 2.5 });
  assert.equal(playback.loopWraps, 2);

  h.sendDebug({ action: 'seek', t: 1.5 });
  assert.deepEqual(seeks, [1.5]);
  h.sendDebug({ action: 'step', d: -1 });
  assert.deepEqual(h.actions.steps, [-1]);
  h.sendDebug({ action: 'rate', r: 1.5 });
  assert.deepEqual(h.actions.rates, [1.5]);
  h.sendDebug({ action: 'panel', view: 'settings' });
  h.sendDebug({ action: 'panel' });
  assert.deepEqual(h.actions.panels, ['settings', 'close']);
  h.sendDebug({ action: 'ctxOpen', x: 50, y: 60 });
  h.sendDebug({ action: 'ctxClose' });
  assert.deepEqual(h.actions.ctx, [['open', 50, 60], ['close']]);
  h.sendDebug({ action: 'tool', label: 'Scopes' });
  h.sendDebug({ action: 'tool', label: 'UnknownTool' });
  assert.deepEqual(h.actions.tools, ['Scopes', 'UnknownTool']);
  assert.ok(h.logs.some((l) => l.includes('tool not found: UnknownTool')));
  h.sendDebug({ action: 'stageSize', w: 800, h: 600 });
  assert.equal(h.el('stage').style.width, '800px');
  assert.equal(h.el('stage').style.height, '600px');

  const play = h.el('play');
  const style = { display: 'block', visibility: 'visible', opacity: '1' };
  const realStyle = h.win.getComputedStyle;
  const realPoint = h.doc.elementFromPoint;
  h.win.getComputedStyle = () => style;
  h.doc.elementFromPoint = () => play;
  const box = { left: 10, top: 10, width: 20, height: 20 };
  play.getBoundingClientRect = () => ({ ...box, right: box.left + box.width, bottom: box.top + box.height });
  const click = (extra = {}) => h.askProbe('click', { sel: '#play', ...extra });
  const empty = { ...box };
  box.width = 0;
  assert.deepEqual([click().found, click().reason, play.clicked], [false, 'hidden', undefined], 'an empty box is not clickable');
  box.width = empty.width;
  for (const [k, v, why] of [['display', 'none', 'display: none'], ['visibility', 'hidden', 'visibility: hidden'], ['opacity', '0', 'opacity: 0']]) {
    const was = style[k];
    style[k] = v;
    assert.equal(click().reason, 'hidden', why);
    style[k] = was;
  }
  const parent = makeElem('bar');
  const parentStyle = { display: 'block', visibility: 'visible', opacity: '1' };
  play.parentElement = parent;
  h.win.getComputedStyle = (e) => (e === parent ? parentStyle : style);
  h.doc.elementFromPoint = () => play;
  parentStyle.opacity = '0';
  assert.equal(click().reason, 'hidden', 'an opacity: 0 ancestor hides a child with opacity: 1');
  parentStyle.opacity = '1';
  play.parentElement = null;
  h.win.getComputedStyle = () => style;
  h.win.innerWidth = 800;
  h.win.innerHeight = 600;
  const home = { ...box };
  box.left = 900;
  assert.equal(click().reason, 'hidden', 'an element fully offscreen is not clickable');
  box.left = 790;
  let probed;
  h.doc.elementFromPoint = (x, y) => { probed = [x, y]; return h.el('canvas'); };
  assert.equal(click().reason, 'occluded', 'a partly visible element is checked at the centre of its visible part');
  assert.deepEqual(probed, [795, 20]);
  h.doc.elementFromPoint = () => null;
  assert.equal(click().reason, 'occluded', 'no hit at the point means not actionable');
  Object.assign(box, home);
  h.win.innerWidth = undefined;
  h.win.innerHeight = undefined;
  h.doc.elementFromPoint = () => h.el('canvas');
  assert.equal(click().reason, 'occluded', 'another element is on top of its centre');
  assert.equal(play.clicked, undefined, 'nothing was clicked so far');
  assert.equal(click({ allowHidden: true }).found, true, 'allowHidden clicks anyway');
  assert.equal(play.clicked, 1);
  h.doc.elementFromPoint = () => play;
  const clickRes = click();
  assert.equal(clickRes.found, true);
  assert.equal(play.clicked, 2);
  h.win.getComputedStyle = realStyle;
  h.doc.elementFromPoint = realPoint;

  const a11yRes = h.askProbe('a11y');
  assert.equal(a11yRes.muted, true);
  assert.equal(a11yRes.loop, true);

  h.sendDebug({ action: 'report', delay: 10 });
  h.sendDebug({ action: 'modesReport', delay: 10 });
  assert.equal(h.timeouts.size, 2);
  h.flushTimeouts();
  assert.ok(h.logs.some((l) => l.startsWith('report frame=')));
  assert.ok(h.logs.some((l) => l.startsWith('modes report panel=')));

  // 3. Passive 60Hz continuity telemetry during active playback.
  h.probe.resetTelemetry();
  h.sendDebug({ action: 'play' });
  assert.equal(playing, true);
  assert.equal(h.rafQueue.size, 1, 'play arms the 60Hz telemetry RAF sampler');

  // Simulate 10 clean 60Hz ticks (~166.7 ms) advancing 1 frame every 2 ticks (30 fps on 60 Hz).
  t = 0;
  frame = 0;
  shownCount = 1;
  for (let i = 0; i < 10; i++) {
    t += 1 / 60;
    if (i % 2 === 1) { frame++; shownCount++; }
    h.stepRaf(16.67);
  }
  let tm = h.askProbe('telemetry');
  assert.equal(tm.active, true);
  assert.equal(tm.samples, 10);
  assert.equal(tm.segments, 1);
  assert.equal(tm.framesAdvanced, 5);
  assert.equal(tm.frameGaps, 0);
  assert.equal(tm.maxFrameGap, 0);
  assert.equal(tm.backwardFrames, 0);
  assert.equal(tm.backwardClockJumps, 0);
  assert.equal(tm.unexpectedClockJumps, 0);
  assert.deepEqual(tm.pageErrors, []);

  // Simulate a 3-frame gap (frame jumps from 5 -> 8), a backward frame jump (8 -> 5) and backward clock jump (-0.2s),
  // and an unexpected forward clock jump (+1.2s in a single 16ms tick) within the same generation.
  t += 3 / 30;
  frame = 8;
  shownCount++;
  h.stepRaf(16.67);

  t -= 0.2;
  frame = 5;
  shownCount++;
  h.stepRaf(16.67);

  t += 1.2;
  frame = 6;
  shownCount++;
  h.stepRaf(16.67);

  tm = h.probe.telemetry();
  assert.equal(tm.frameGaps, 1);
  assert.equal(tm.droppedFrames, 2);
  assert.equal(tm.maxFrameGap, 2);
  assert.equal(tm.backwardFrames, 1);
  assert.equal(tm.backwardClockJumps, 1);
  assert.ok(tm.maxBackwardSec >= 0.19);
  assert.equal(tm.unexpectedClockJumps, 1);
  assert.ok(tm.maxClockJumpSec >= 1.19);

  // An intentional seek / loop wrap (gen increments) starts a new segment without counting as a backward jump!
  h.probe.resetTelemetry();
  t = 2.0;
  frame = 60;
  shownCount = 61;
  h.stepRaf(16.67);
  // Async seek to 1.0s (frame 30): gen increments, shownT/frame stays at 60 until shownCount increments.
  gen++;
  seekTarget = 1.0;
  h.stepRaf(16.67); // while seekTarget is set
  seekTarget = null;
  h.stepRaf(16.67); // seekTarget cleared in addFrame, but tick() has not yet drawn frame 30 (shownCount still 61)
  // Now tick() draws frame 30 and increments shownCount:
  t = 1.0;
  frame = 30;
  shownCount = 62;
  h.stepRaf(16.67);
  t = 1.0167;
  frame = 30;
  h.stepRaf(16.67);

  tm = h.askProbe('telemetry');
  assert.equal(tm.segments, 2, 'seek while playing splits telemetry into two clean segments');
  assert.equal(tm.backwardFrames, 0, 'pre-seek picture lingering until first post-seek draw is not a backward jump');
  assert.equal(tm.backwardClockJumps, 0);
  assert.equal(tm.unexpectedClockJumps, 0);

  // Timer-clock re-anchor allowance: only the single interval where reanchorCount increments gets the 300ms tolerance;
  // setting behindUntil alone (late-frame flag during audio-driven playback) must NOT hide a 200ms backward jump.
  h.probe.resetTelemetry();
  p.reanchorCount = 0;
  p.behindUntil = 0;
  t = 1.5;
  frame = 45;
  shownCount = 70;
  h.stepRaf(16.67); // baseline
  // Intentional re-anchor (e.g. waitPic / every-frame mode): -0.2s allowed on this single sample interval.
  p.reanchorCount = 1;
  t = 1.3;
  h.stepRaf(16.67);
  tm = h.probe.telemetry();
  assert.equal(tm.backwardClockJumps, 0, 'intentional timer-clock re-anchor within 300ms is allowed');
  // Late-frame behindUntil flag ONLY (no reanchorCount increment): -0.2s must be caught!
  p.behindUntil = h.now + 3000;
  t = 1.1;
  h.stepRaf(16.67);
  tm = h.probe.telemetry();
  assert.equal(tm.backwardClockJumps, 1, 'late-frame behindUntil without re-anchor must not hide a 200ms backward jump');

  // Bitmap FramePlayer (no .queue): samples actually drawn `shown` rather than clock-derived `currentFrame()`,
  // so a cache miss followed by a multi-frame jump is detected as a frame gap, and generation changes wait for `shownCount`.
  let fpPlaying = true;
  let fpT = 0;
  let fpGen = 0;
  let fpShown = 0;
  let fpShownCount = 1;
  const fp = {
    fps: 30,
    n: 90,
    rate: 1,
    bitmaps: new Map(),
    get gen() { return fpGen; },
    get shown() { return fpShown; },
    get shownCount() { return fpShownCount; },
    isPlaying: () => fpPlaying,
    currentTime: () => fpT,
    currentFrame: () => Math.floor(fpT * 30),
    play: () => { fpPlaying = true; },
    pause: () => { fpPlaying = false; },
  };
  h.setPlayer(fp);
  h.probe.resetTelemetry();
  h.stepRaf(16.67); // baseline: shown=0
  // Clock advances through frames 1..4 while canvas stays frozen on 0 (cache miss).
  for (let k = 1; k <= 4; k++) {
    fpT = k / 30;
    h.stepRaf(33.33);
  }
  // Now frame 5 arrives and draws: canvas jumps 0 -> 5 (4 dropped frames).
  fpT = 5 / 30;
  fpShown = 5;
  fpShownCount++;
  h.stepRaf(33.33);
  tm = h.probe.telemetry();
  assert.equal(tm.frameGaps, 1, 'bitmap player cache-miss skip is detected via shown');
  assert.equal(tm.droppedFrames, 4);
  assert.equal(tm.maxFrameGap, 4);
  // Generation change on bitmap player waits for first post-seek draw (shownCount increment) before comparing.
  fpGen++;
  fpT = 0.03;
  h.stepRaf(16.67); // lingering pre-seek shown=5, shownCount unchanged
  fpShown = 1;
  fpShownCount++;
  h.stepRaf(16.67); // first post-seek draw: new baseline at shown=1
  fpT = 0.06;
  fpShown = 2;
  fpShownCount++;
  h.stepRaf(33.33);
  tm = h.probe.telemetry();
  assert.equal(tm.backwardFrames, 0, 'bitmap player gen change waits for first post-seek draw');
  assert.equal(tm.segments, 2);

  h.setPlayer(p);
  // Pausing stops the RAF loop cleanly on the next tick.
  h.sendDebug({ action: 'pause' });
  h.stepRaf(16.67);
  assert.equal(h.rafQueue.size, 0, 'RAF loop rests while paused');
  assert.equal(h.probe.telemetry().active, false);

  // Page errors and unhandled rejections are captured.
  h.win.emit('error', { message: 'ReferenceError: x is not defined', filename: 'player.js', lineno: 99 });
  h.win.emit('unhandledrejection', { reason: new Error('decode failed') });
  tm = h.askProbe('telemetry', { reset: true });
  assert.equal(tm.pageErrors.length, 2);
  assert.match(tm.pageErrors[0], /ReferenceError: x is not defined/);
  assert.match(tm.pageErrors[1], /decode failed/);
  assert.equal(h.probe.telemetry().pageErrors.length, 0, 'reset: true cleared telemetry after reading');

  // 4. Overlay children replaced by LifecycleOverlay's PageIsland after boot are still read live.
  h.el('overlay').hidden = false;
  h.el('message').textContent = 'Opening…';
  h.el('hint').textContent = '';
  h.el('action').hidden = true;
  const freshMsg = makeElem('message', 'DIV');
  freshMsg.textContent = 'This file could not be opened.';
  const freshHint = makeElem('hint', 'DIV');
  freshHint.textContent = 'It may be damaged or incomplete.';
  const freshAction = makeElem('action', 'BUTTON');
  freshAction.hidden = false;
  freshAction.textContent = 'Set up ffmpeg';
  h.elements.set('message', freshMsg);
  h.elements.set('hint', freshHint);
  h.elements.set('action', freshAction);
  const overlayState = h.askProbe('state');
  assert.equal(overlayState.message, 'This file could not be opened.');
  assert.equal(overlayState.hint, 'It may be damaged or incomplete.');
  assert.equal(overlayState.action, 'Set up ffmpeg');
  h.el('overlay').hidden = true;

  // 5. Idempotent teardown: cancels active RAF, interval, pending timeouts, and window listeners.
  h.sendDebug({ action: 'play' });
  h.sendDebug({ action: 'report', delay: 500 });
  assert.equal(h.rafQueue.size, 1);
  assert.equal(h.timeouts.size, 1);
  assert.equal(h.intervals.size, 1);

  h.probe.dispose();
  h.probe.dispose(); // idempotent second call
  assert.equal(h.rafQueue.size, 0, 'pending RAF cancelled on dispose');
  assert.equal(h.timeouts.size, 0, 'pending timeouts cancelled on dispose');
  assert.equal(h.intervals.size, 0, 'status interval cleared on dispose');
  assert.equal(h.winListeners.message.length, 0, 'message listener removed');
  assert.equal(h.winListeners.error.length, 0, 'error listener removed');
  assert.equal(h.winListeners.unhandledrejection.length, 0, 'unhandledrejection listener removed');

  const logsBefore = h.logs.length;
  h.sendDebug({ action: 'state', id: 999 });
  h.win.emit('error', { message: 'after dispose' });
  h.probe.wake();
  assert.equal(h.logs.length, logsBefore, 'no messages handled after dispose');
  assert.equal(h.rafQueue.size, 0, 'wake() is a no-op after dispose');
  assert.equal(h.probe.telemetry().pageErrors.length, 0, 'no errors recorded after dispose');

  finish('debug_probe_test: ok');
}).catch((e) => {
  console.error(e);
  process.exit(1);
});
