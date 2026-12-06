'use strict';
// node test/run.js unit --grep onboarding: the "no ffmpeg" prompt in the extension (src/notices/ffmpeg-prompt.js through
// src/extension.js, with the mock vscode): asked whenever a video opens while no ffmpeg is found, with "Set up ffmpeg"
// (runs the setup list) and "Don't Show Again" (final); closing it asks again on the next open, and so does each video
// opening while it is unanswered; the next video in a folder (a new tab) asks; SSH windows ask about the host; never in untrusted
// windows, nor when ffmpeg is found (VPE_FFMPEG or PATH; skipped without one), also when set up outside the extension
// after a miss; the setup guide's Skip declines it (in a remote window for that host); the player's own "Set up ffmpeg"
// offer follows the same answer; WSL has its own.
const { finish } = require('../lib/finish');
const assert = require('assert');
const path = require('path');
const setup = require('../../src/setup');
const ff = require('../../src/ffmpeg');
const ffprompt = require('../../src/notices/ffmpeg-prompt');
const { load } = require('./mock_vscode');

const clip = path.join(__dirname, '..', '..', 'media', 'probe', 'hevc_10_2160.mkv');
const none = { 'videoPreviewEnhanced.ffmpegPath': path.join(__dirname, 'no-such-ffmpeg.exe') }; // ffmpeg "not installed"
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const isPrompt = (a) => a[1] === ffprompt.SET_UP;
const offer = (s) => s.posted.find((m) => m.type === 'ffmpegState').offer;

async function start({ answer, hang = false, remote, trusted = true, settings = none, state } = {}) {
  const h = load({ settings, ...(state ? { state: new Map(Object.entries(state)) } : {}) });
  const shown = [];
  let setupRan = false;
  h.vscode.window.showInformationMessage = (...a) => {
    shown.push(a);
    return hang && isPrompt(a) ? new Promise(() => {}) : Promise.resolve(isPrompt(a) ? answer : undefined);
  };
  h.vscode.window.withProgress = (o) => { if (/checking (this computer|\S+)…/.test(o.title)) setupRan = true; return new Promise(() => {}); };
  h.vscode.env.remoteName = remote;
  h.vscode.workspace.isTrusted = trusted;
  // The prompt looks for ffmpeg again after a miss, so it may come a moment after the page is up.
  const openOne = async () => {
    const before = shown.filter(isPrompt).length;
    const s = h.open(clip);
    await s.send({ type: 'ready' });
    await s.until((p) => p.some((m) => m.type === 'sessionState'), 15000);
    for (let i = 0; i < 20 && shown.filter(isPrompt).length === before; i++) await wait(25);
    return s;
  };
  return { h, shown, openOne, setupRan: () => setupRan };
}

(async () => {
  // Before any extension loads: a disposed extension stops the runner ff.locateTools uses.
  const tools = await ff.locateTools(process.env.VPE_FFMPEG || '', '');

  // Every open: asked, with two choices; "Don't Show Again" is final.
  let x = await start({ answer: undefined });
  let s = await x.openOne();
  const q = x.shown.find(isPrompt);
  assert.strictEqual(q[0], "No ffmpeg found on this computer. With it, 4K, HDR, HEVC, AV1 and ProRes play "
    + `smoothly, on your GPU when available. Set up ffmpeg: optional download (about ${setup.downloadSizeMB()} MB) or one you have.`);
  assert.deepStrictEqual(q.slice(1), ['Set up ffmpeg', "Don't Show Again"]);
  s.panel.dispose();
  s = await x.openOne();
  assert.strictEqual(x.shown.filter(isPrompt).length, 2, 'closed with ×: asked again on the next video');
  assert.strictEqual(x.h.context.globalState.get(ffprompt.LOCAL_KEY).choice, 'dismissed');
  s.panel.dispose(); x.h.dispose();

  x = await start({ answer: ffprompt.NEVER });
  s = await x.openOne();
  assert.strictEqual(offer(s), true, 'the player offers "Set up ffmpeg" when playback is slow');
  s.panel.dispose();
  s = await x.openOne();
  assert.strictEqual(x.shown.filter(isPrompt).length, 1, "Don't Show Again: not again");
  assert.strictEqual(x.h.context.globalState.get(ffprompt.LOCAL_KEY).choice, 'builtin');
  assert.strictEqual(offer(s), false, "Don't Show Again: nor in the player");
  assert.ok(!x.setupRan());
  s.panel.dispose(); x.h.dispose();
  x = await start({ remote: 'wsl', state: { [ffprompt.LOCAL_KEY]: { at: 1, choice: 'builtin' } } });
  s = await x.openOne();
  assert.strictEqual(x.shown.filter(isPrompt).length, 1, 'WSL is asked on its own');
  assert.strictEqual(offer(s), true, 'WSL: the local answer does not hide the player offer');
  s.panel.dispose(); x.h.dispose();
  x = await start({ remote: 'wsl', answer: ffprompt.NEVER });
  s = await x.openOne();
  s.panel.dispose();
  s = await x.openOne();
  assert.strictEqual(x.shown.filter(isPrompt).length, 1, "WSL: Don't Show Again, not again there");
  assert.strictEqual(offer(s), false, "WSL: Don't Show Again, nor in the player");
  s.panel.dispose();
  x.h.vscode.env.remoteName = undefined;
  s = await x.openOne();
  assert.strictEqual(x.shown.filter(isPrompt).length, 2, 'this computer is still asked');
  assert.strictEqual(offer(s), true, 'and offered in the player');
  s.panel.dispose(); x.h.dispose();
  x = await start({ remote: 'wsl', answer: undefined });
  s = await x.openOne();
  assert.strictEqual(offer(s), true, 'WSL: offered in the player too');
  s.panel.dispose(); x.h.dispose();
  x = await start({ state: { [ffprompt.LOCAL_KEY]: { at: 1, choice: 'builtin' } } });
  s = await x.openOne();
  assert.strictEqual(x.shown.filter(isPrompt).length, 0, "an earlier Don't Show Again is kept");
  s.panel.dispose(); x.h.dispose();
  x = await start({ state: { [ffprompt.LOCAL_KEY]: { at: 1, choice: 'later' } } });
  s = await x.openOne();
  assert.strictEqual(x.shown.filter(isPrompt).length, 1, 'an earlier "Not now" is not');
  s.panel.dispose(); x.h.dispose();

  // Left unanswered (parked in the notification centre): each video asks again; real VS Code replaces the older one.
  x = await start({ hang: true });
  const tabs = [await x.openOne(), await x.openOne(), await x.openOne()];
  assert.strictEqual(x.shown.filter(isPrompt).length, 3, 'an unanswered prompt silences no video');
  for (const t of tabs) t.panel.dispose();
  x.h.dispose();

  // "Set up ffmpeg" runs the setup flow.
  x = await start({ answer: ffprompt.SET_UP });
  s = await x.openOne();
  for (let i = 0; i < 100 && !x.setupRan(); i++) await wait(20);
  assert.ok(x.setupRan(), 'Set up: the setup flow');
  assert.strictEqual(x.h.context.globalState.get(ffprompt.LOCAL_KEY).choice, 'ffmpeg');
  s.panel.dispose(); x.h.dispose();

  // Folder ›: the next video opens in a new tab of its own (vscode.openWith), which asks like any opened video.
  const FOLDER_NEXT_ASKS = true;
  x = await start({ answer: undefined });
  s = await x.openOne();
  const nextTabs = [];
  const execute = x.h.vscode.commands.executeCommand;
  x.h.vscode.commands.executeCommand = async (id, ...a) => {
    if (id !== 'vscode.openWith') return execute(id, ...a);
    const tab = x.h.open(a[0]);
    nextTabs.push(tab);
    return tab.send({ type: 'ready' });
  };
  await s.send({ type: 'neighbour', d: 1, rail: { open: true, width: 260, onEnd: 'next' } });
  for (let i = 0; i < 100 && !nextTabs.length; i++) await wait(20);
  await nextTabs[0].until((p) => p.some((m) => m.type === 'sessionState'), 15000);
  for (let i = 0; i < 40 && x.shown.filter(isPrompt).length < 2; i++) await wait(25);
  assert.strictEqual(x.shown.filter(isPrompt).length, FOLDER_NEXT_ASKS ? 2 : 1, 'folder ›: the next video');
  nextTabs[0].panel.dispose(); s.panel.dispose(); x.h.dispose();

  // An SSH window asks about the host; an untrusted one never asks.
  x = await start({ remote: 'ssh-remote' });
  s = await x.openOne();
  assert.match(x.shown.filter(isPrompt)[0][0], /^No ffmpeg found on .+\. With it, Live transcode streams .* as light H\.264/);
  s.panel.dispose(); x.h.dispose();
  x = await start({ trusted: false });
  s = await x.openOne();
  assert.strictEqual(x.shown.filter(isPrompt).length, 0, 'untrusted');
  s.panel.dispose(); x.h.dispose();

  // Fresh install (VS Code's default openOnInstall): the setup guide opens by itself once. People who close or
  // ignore it still get the prompt; only clicking Skip on the ffmpeg step declines it.
  x = await start({ settings: { ...none, 'workbench.welcomePage.walkthroughs.openOnInstall': true } });
  const guide = (h) => (h.vscode.executed || []).filter((c) => c[0] === 'videoPreviewEnhanced.openSetupGuide').length;
  assert.strictEqual(guide(x.h), 1, 'setup guide opened on the first start');
  assert.ok(x.h.context.globalState.get('videoPreviewEnhanced.setupGuideOpened'), 'remembered');
  s = await x.openOne();
  assert.strictEqual(x.shown.filter(isPrompt).length, 1, 'the prompt still comes if the user ignored the guide');
  s.panel.dispose(); x.h.dispose();

  // Explicitly skipping ffmpeg in the walkthrough declines the prompt too.
  x = await start({ settings: { ...none, 'workbench.welcomePage.walkthroughs.openOnInstall': true } });
  await x.h.vscode._commands['videoPreviewEnhanced.setupNext']('ffmpeg');
  assert.strictEqual(x.h.context.globalState.get(ffprompt.LOCAL_KEY).choice, 'builtin');
  s = await x.openOne();
  assert.strictEqual(x.shown.filter(isPrompt).length, 0, 'no prompt after skipping ffmpeg in the guide');
  s.panel.dispose(); x.h.dispose();
  x = await start({ remote: 'ssh-remote' });
  await x.h.vscode._commands['videoPreviewEnhanced.setupNext']('remote');
  assert.deepStrictEqual(Object.values(x.h.context.globalState.get(ffprompt.HOSTS_KEY)).map((r) => r.never), [true]);
  s = await x.openOne();
  assert.strictEqual(x.shown.filter(isPrompt).length, 0, 'no prompt for the host after skipping its step in the guide');
  s.panel.dispose(); x.h.dispose();

  // ffmpeg found: not asked.
  if (tools) {
    x = await start({ settings: { 'videoPreviewEnhanced.ffmpegPath': tools.ffmpeg } });
    s = await x.openOne();
    assert.strictEqual(x.shown.filter(isPrompt).length, 0, 'ffmpeg found');
    assert.strictEqual(x.h.context.globalState.get(ffprompt.LOCAL_KEY).choice, 'had-ffmpeg');
    s.panel.dispose(); x.h.dispose();

    // Set up outside the extension after a miss (no settings event, like an install on PATH): the next video finds it.
    const later = { ...none };
    x = await start({ settings: later });
    s = await x.openOne();
    assert.strictEqual(x.shown.filter(isPrompt).length, 1);
    later['videoPreviewEnhanced.ffmpegPath'] = tools.ffmpeg;
    const next = await x.openOne();
    assert.strictEqual(x.shown.filter(isPrompt).length, 1, 'found on the next open, not asked again');
    s.panel.dispose(); next.panel.dispose(); x.h.dispose();
  }
  await wait(10);
  finish(`onboarding: ok${tools ? '' : ' (ffmpeg-found part skipped)'}`);
})().catch((e) => { console.error(e); process.exit(1); });
