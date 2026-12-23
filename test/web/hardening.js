#!/usr/bin/env node
'use strict';
// The assembled static web app (tools/build-web.js) in headless Chromium, hardened for a public page:
// - a browser that reports no navigator.deviceMemory (Safari, Firefox, hardened Chromium) or 0 sizes the page as a
//   small device and still opens, steps and plays, at 360x640 and 420x720 as at 1280x800, with no sideways scroll;
// - no extension-only action or wording (folder, Explorer, ffmpeg, Live transcode, settings, Compare) on any surface;
// - reserved browser shortcuts (Ctrl/Cmd+L, T, W, R, zoom, Alt+arrows) are never taken by the page;
// - real sound (an analyser on the page's own audio output) after Play, after a seek, across a loop and after a
//   replacement, which silences the first file's tone before the second's plays;
// - A -> B -> C picked faster than the decoders read leaves C alone on screen, with no late name, duration or error;
// - no file name and no file byte reaches a request, the console, web storage, IndexedDB, CacheStorage, a cookie or
//   the address.
//   npm ci && npm --prefix ui ci && npm run build && node test/web/hardening.js [--no-build] [--only <case name part>]

const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildWeb } = require('../../tools/build-web');
const { removeTempDir } = require('../lib/remove-temp-dir');
const { CLIPS, NUMBERED: VF, chooseFile, playwright, runCase } = require('./local-session');

const CANARY = /canary|9f3a/i;
const NUMBERED = CLIPS[0];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A numbered H.264 clip (test/web/local-session.js) with a sine tone at `hz`, or no sound. */
function makeClip(dir, name, { hz = 0, seconds = 4 } = {}) {
  const file = path.join(dir, name);
  const ff = process.env.VPE_FFMPEG || 'ffmpeg';
  const audio = hz ? ['-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=48000:duration=${seconds}`, '-c:a', 'aac', '-b:a', '128k'] : [];
  const r = spawnSync(ff, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=gray:s=320x180:r=30:d=${seconds}`, ...audio,
    '-vf', VF, ...NUMBERED.codec, '-shortest', file], { windowsHide: true, encoding: 'utf8' });
  if (r.error || r.status !== 0) throw new Error(`${ff} could not make ${name}: ${r.error ? r.error.message : r.stderr}`);
  return file;
}

/** Before any page script: an analyser on every connection to an audio output, read by `__vpeAudio()`. */
function audioTap() {
  const taps = new Map();
  const connect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (dest, ...rest) {
    const out = connect.call(this, dest, ...rest);
    if (dest instanceof AudioDestinationNode) {
      let a = taps.get(this.context);
      if (!a) {
        a = this.context.createAnalyser();
        a.fftSize = 8192;
        a.smoothingTimeConstant = 0;
        taps.set(this.context, a);
      }
      connect.call(this, a);
    }
    return out;
  };
  Object.defineProperty(window, '__vpeAudio', {
    value: () => [...taps].map(([ctx, a]) => {
      const t = new Float32Array(a.fftSize);
      a.getFloatTimeDomainData(t);
      const f = new Float32Array(a.frequencyBinCount);
      a.getFloatFrequencyData(f);
      let bin = 1;
      for (let i = 2; i < f.length; i++) if (f[i] > f[bin]) bin = i;
      const db = (hz) => f[Math.round((hz * a.fftSize) / ctx.sampleRate)];
      return { windowMs: (a.fftSize / ctx.sampleRate) * 1000, rms: Math.sqrt(t.reduce((s, x) => s + x * x, 0) / t.length), hz: (bin * ctx.sampleRate) / a.fftSize, db440: db(440), db880: db(880), state: ctx.state };
    }),
  });
}

/** Polls the page's sound until `ok(loudest, all)`. */
async function soundUntil(p, ok, what, timeout = 10000) {
  const t0 = Date.now();
  let all = [];
  for (;;) {
    all = await p.page.evaluate(() => window.__vpeAudio());
    const loudest = all.reduce((a, b) => (b.rms > a.rms ? b : a), { rms: 0, hz: 0, db440: -Infinity, db880: -Infinity });
    if (ok(loudest, all)) return loudest;
    if (Date.now() - t0 > timeout) assert.fail(`timed out waiting for ${what}: ${JSON.stringify(all)}`);
    await sleep(50);
  }
}
const tone = (hz) => (s) => s.rms > 0.01 && Math.abs(s.hz - hz) < 15;

/** The clock's frame (at 30 fps) until `ok`: a portrait stage letterboxes the picture above and below, which the
 * picture reader (test/web/local-session.js) does not look past. */
async function clockUntil(p, ok, what, timeout = 10000) {
  const t0 = Date.now();
  for (;;) {
    const { now, text } = await p.clock();
    if (ok(Math.round(now * 30))) return;
    if (Date.now() - t0 > timeout) assert.fail(`timed out waiting for ${what} (clock ${text})`);
    await sleep(50);
  }
}

function layoutChecks(viewport, memory) {
  return (p) => [
    [`deviceMemory ${String(memory)}: the page sizes itself from the canonical budget`, async () => {
      const mem = await p.page.evaluate(() => ({
        reported: navigator.deviceMemory,
        frames: VpeDecoderBoot.memFor({ mem: null }).frames,
        expected: VpeEngine.memBudget.fromDeviceMemory(navigator.deviceMemory).frames,
        unknown: VpeEngine.memBudget.budgets(VpeEngine.memBudget.UNKNOWN_DEVICE_GB).frames,
        desktop: VpeEngine.memBudget.budgets(null).frames,
      }));
      assert.strictEqual(mem.frames, mem.expected, JSON.stringify(mem));
      if (memory === 'hidden' || memory === 0) {
        assert.strictEqual(mem.frames, mem.unknown, `no usable report: the small-device budget ${JSON.stringify(mem)}`);
        assert.ok(mem.frames < mem.desktop, 'below the 32 GB frame budget');
      }
    }],
    [`${viewport.width}x${viewport.height}: opens, steps and plays with every bar control on screen`, async () => {
      await chooseFile(p, NUMBERED.file);
      await p.page.locator('canvas').first().waitFor({ timeout: 20000 });
      await clockUntil(p, (n) => n === 0, 'frame 0 after open');
      for (let i = 1; i <= 3; i++) {
        await p.button('Next frame').click();
        await clockUntil(p, (n) => n === i, `Next frame to ${i}`);
      }
      await p.button('Play').click();
      await clockUntil(p, (n) => n > 10, 'playback moving on', 15000);
      await p.button('Pause').click();
      await p.button('Play').waitFor({ timeout: 5000 });
      const off = await p.page.evaluate(() => {
        const names = ['Open video…', 'Previous frame', 'Play', 'Next frame', 'Settings'];
        const out = [];
        if (document.documentElement.scrollWidth > innerWidth) out.push(`page scrolls sideways: ${document.documentElement.scrollWidth} > ${innerWidth}`);
        for (const name of names) {
          const b = [...document.querySelectorAll('button')].find((x) => (x.getAttribute('aria-label') || x.textContent.trim()) === name);
          const r = b?.getBoundingClientRect();
          if (!r || r.width < 1 || r.left < 0 || r.right > innerWidth || r.bottom > innerHeight) out.push(`${name}: ${r ? `${r.left}..${r.right}, bottom ${r.bottom}` : 'missing'}`);
        }
        return out;
      });
      assert.deepStrictEqual(off, []);
    }],
    ['Tab reaches Open video… and the bar, with a visible focus', async () => {
      await p.page.evaluate(() => document.activeElement?.blur());
      const seen = [];
      for (let i = 0; i < 40; i++) {
        await p.page.keyboard.press('Tab');
        seen.push(await p.page.evaluate(() => {
          const el = document.activeElement;
          const s = el && getComputedStyle(el);
          const ring = !!s && (s.outlineStyle !== 'none' || s.boxShadow !== 'none');
          return { name: el?.getAttribute('aria-label') || el?.textContent?.trim() || '', ring };
        }));
      }
      for (const name of ['Open video…', 'Play', 'Next frame']) {
        const hit = seen.find((x) => x.name === name);
        assert.ok(hit, `Tab never reaches ${name}: ${seen.map((x) => x.name).join(', ')}`);
        assert.ok(hit.ring, `${name} has no visible focus`);
      }
    }],
  ];
}

/** Every visible text and accessible name under the player and its file bar: not the site header's links, nor the
 * reading sections and footer below the player, which name the extension and FFmpeg on purpose. */
function surfaceText(p) {
  return p.page.evaluate(() => {
    const out = [];
    for (const el of document.querySelectorAll('body *')) {
      if (el.closest('header.vpe-site, .vpe-page > .vpe-band, .vpe-page > .vpe-foot') || !el.getClientRects().length || getComputedStyle(el).visibility === 'hidden') continue;
      for (const a of ['title', 'aria-label']) if (el.getAttribute(a)) out.push(el.getAttribute(a));
      for (const n of el.childNodes) if (n.nodeType === 3 && n.textContent.trim()) out.push(n.textContent.trim());
    }
    return out;
  });
}

const EXTENSION_ONLY = /Explorer|VS ?Code|Live transcode|Extension settings|\bfolder\b|ffmpeg|Remote|system player|video URL|Compare/i;

function extensionChecks(broken) {
  return (p) => {
    const surfaces = async (what, open, close = 'Escape') => {
      await open();
      await sleep(400);
      // The sidebar's resize handle and close button keep their names until the protected parity ledger claims new ones.
      const texts = await surfaceText(p);
      assert.ok(texts.includes('Open video…'), `${what}: the player's own text was not read: the check would prove nothing`);
      const bad = texts.filter((t) => EXTENSION_ONLY.test(t) && t !== 'Folder width' && t !== 'Close folder');
      if (close) await p.page.keyboard.press(close);
      await sleep(200);
      assert.deepStrictEqual(bad, [], `${what} shows extension-only actions or wording`);
    };
    return [
      ['a file that cannot play, first: its message names no extension remedy', async () => {
        await chooseFile(p, broken);
        await p.page.getByText(/could not be opened/).first().waitFor({ timeout: 20000 });
        await surfaces('the error', async () => {}, null);
      }],
      ['the player, its context menu, quick actions, shortcuts, settings and Tools sidebar', async () => {
        await chooseFile(p, NUMBERED.file);
        await p.settledAt(0, 'after open');
        await surfaces('the player', async () => {}, null);
        await surfaces('the context menu', async () => {
          const c = await p.page.locator('canvas').first().boundingBox();
          await p.page.mouse.click(c.x + c.width / 2, c.y + c.height / 2, { button: 'right' });
        });
        await surfaces('quick actions', () => p.page.keyboard.press('/'));
        await surfaces('the shortcuts sheet', () => p.page.keyboard.press('?'));
        await surfaces('Player settings', () => p.button('Settings').click());
        await surfaces('the Tools sidebar', () => p.button('Open tools sidebar').click(), null);
        await surfaces('Media info', async () => {
          await p.page.keyboard.press('i');
          await p.page.getByText('Played by', { exact: true }).waitFor({ timeout: 5000 });
        }, null);
        await p.page.getByRole('button', { name: /A–B Loop/ }).first().click();
        await surfaces('the A–B tools', async () => {}, null);
      }],
      ['Shift+D starts no Compare add mode: nothing here can add a second video', async () => {
        await p.page.keyboard.press('Shift+D');
        await sleep(400);
        assert.strictEqual(await p.page.locator('[title^="Add mode active"]').count(), 0);
      }],
    ];
  };
}

const RESERVED = ['Control+L', 'Control+T', 'Control+W', 'Control+R', 'Control+Equal', 'Control+Minus', 'Control+0',
  'Meta+L', 'Meta+T', 'Meta+W', 'Meta+R', 'Meta+0', 'Alt+ArrowLeft', 'Alt+ArrowRight', 'F5'];

function shortcutChecks(p) {
  return [
    ['reserved browser shortcuts reach the browser: none is taken, none moves the picture', async () => {
      await chooseFile(p, NUMBERED.file);
      await p.settledAt(0, 'after open');
      for (let i = 1; i <= 5; i++) await p.button('Next frame').click();
      await p.settledAt(5, 'Next frame x5');
      await p.page.evaluate(() => {
        window.__vpeKeys = [];
        addEventListener('keydown', (e) => setTimeout(() => window.__vpeKeys.push({ key: e.key, taken: e.defaultPrevented })), true);
      });
      for (const combo of RESERVED) await p.page.keyboard.press(combo);
      await sleep(200);
      const keys = await p.page.evaluate(() => window.__vpeKeys);
      assert.ok(keys.length >= RESERVED.length, `the page saw ${keys.length} of ${RESERVED.length} keys`);
      assert.deepStrictEqual(keys.filter((k) => k.taken && !['Control', 'Meta', 'Alt'].includes(k.key)), [], 'a reserved shortcut was taken');
      await p.settledAt(5, 'after the reserved shortcuts');
    }],
  ];
}

function audioChecks(a, b) {
  return (p) => [
    ['paused, the page makes no sound; Play (a user activation) plays the 440 Hz tone', async () => {
      await chooseFile(p, a);
      await p.settledAt(0, 'A after open');
      const quiet = await p.page.evaluate(() => window.__vpeAudio());
      assert.ok(quiet.every((s) => s.rms < 0.005), `sound before Play: ${JSON.stringify(quiet)}`);
      await p.button('Play').click();
      await soundUntil(p, tone(440), '440 Hz after Play');
    }],
    ['after a seek to 50 % the tone plays on', async () => {
      await p.page.keyboard.press('5');
      await p.until((n) => n >= 58 && n < 100, 'the picture past 50 %', 10000);
      await sleep(300);
      await soundUntil(p, tone(440), '440 Hz after the seek');
    }],
    ['across a loop wrap the tone plays on', async () => {
      await p.page.keyboard.press('r');
      await p.page.keyboard.press('9');
      await p.until((n) => n >= 105, 'the picture near the end', 10000);
      await p.until((n) => n < 40, 'the picture wrapped to the start', 10000);
      await sleep(300);
      await soundUntil(p, tone(440), '440 Hz after the loop wrap');
    }],
    ['replacing it silences A; Play on B plays 880 Hz with no 440 Hz left', async () => {
      await chooseFile(p, b);
      await p.settledAt(0, 'B after replacing A');
      await soundUntil(p, (s, all) => all.every((x) => x.rms < 0.005), 'silence after the replacement', 5000);
      await p.button('Play').click();
      const s = await soundUntil(p, tone(880), '880 Hz after Play on B');
      assert.ok(s.db440 < s.db880 - 40, `A's 440 Hz still sounds under B: ${JSON.stringify(s)}`);
    }],
  ];
}

/** A, then B and C while every read waits: once reads go on, only C shows, with its own name and duration. */
function rapidChecks(a, b, c, cSeconds) {
  return (p) => [
    [`${path.basename(a)} -> ${path.basename(b)} -> ${path.basename(c)} faster than the decoders read`, async () => {
      await chooseFile(p, a);
      await p.settledAt(0, 'A after open');
      await p.page.evaluate(() => window.__vpeReads.hold());
      await chooseFile(p, b);
      await sleep(150);
      await chooseFile(p, c);
      await sleep(150);
      await p.page.evaluate(() => window.__vpeReads.release());
      await p.settledAt(0, 'C after the rapid picks');
      await sleep(1500);
      const shown = await p.page.evaluate(() => ({
        name: document.querySelector('.vpe-web-file-name')?.textContent,
        status: document.querySelector('.vpe-web-status-text')?.textContent,
        error: /could not be opened/.test(document.querySelector('#vpe-svelte')?.innerText || ''),
      }));
      assert.deepStrictEqual(shown, { name: path.basename(c), status: '', error: false });
      const { dur } = await p.clock();
      assert.strictEqual(dur, cSeconds, `the duration is C's (${cSeconds} s), not an earlier file's`);
      await p.button('Next frame').click();
      await p.settledAt(1, 'C steps');
    }],
  ];
}

/** Everything the page could keep or send a name in, read after the checks (`seen`: requests and console). */
function privacyCheck(p, seen) {
  return ['no file name or byte in a request, the console, storage, IndexedDB, CacheStorage, a cookie or the address', async () => {
    await p.page.evaluate(() => console.debug('the console listener hears the page'));
    const kept = await p.page.evaluate(async () => {
      const all = (s) => Array.from({ length: s.length }, (_, i) => `${s.key(i)}=${s.getItem(s.key(i))}`);
      const idb = [];
      for (const { name, version } of await indexedDB.databases()) {
        idb.push(name);
        const db = await new Promise((res, rej) => { const r = indexedDB.open(name, version); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
        for (const store of db.objectStoreNames) {
          const rows = await new Promise((res) => { const r = db.transaction(store).objectStore(store).getAll(); r.onsuccess = () => res(r.result); });
          idb.push(store, JSON.stringify(rows));
        }
        db.close();
      }
      const cached = [];
      for (const key of await caches.keys()) cached.push(key, ...(await (await caches.open(key)).keys()).map((r) => r.url));
      return { local: all(localStorage), session: all(sessionStorage), idb, cached, cookie: document.cookie, href: location.href };
    });
    assert.ok(kept.local.length > 0, 'the page stored nothing: the check would prove nothing');
    assert.ok(seen.requests.length > 0 && seen.console.length > 0, 'no request or console line seen: the check would prove nothing');
    const leaks = [
      ...seen.requests.filter((r) => CANARY.test(r)).map((r) => `request: ${r}`),
      ...seen.bodies.map((r) => `request body: ${r}`),
      ...seen.console.filter((t) => CANARY.test(t)).map((t) => `console: ${t}`),
      ...Object.entries(kept).flatMap(([k, v]) => [v].flat().filter((t) => CANARY.test(t)).map((t) => `${k}: ${t}`)),
    ];
    assert.deepStrictEqual(leaks, []);
  }];
}

function privacyCase(seen, files) {
  return {
    onPage: (page) => {
      page.on('console', (m) => seen.console.push(m.text()));
      page.on('request', (r) => {
        seen.requests.push(`${r.method()} ${r.url()} ${JSON.stringify(r.headers())}`);
        if (r.postDataBuffer()?.length) seen.bodies.push(r.url());
      });
    },
    checks: (p) => [
      ...rapidChecks(files.a, files.broken, files.c, 2)(p),
      ['the canary clip plays and steps', async () => {
        await chooseFile(p, files.a);
        await p.settledAt(0, 'A again');
        await p.button('Play').click();
        await p.until((n) => n > 15, 'playback moving on', 15000);
        await p.button('Pause').click();
      }],
      privacyCheck(p, seen),
    ],
  };
}

async function main() {
  if (!process.argv.includes('--no-build')) await buildWeb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-web-hardening-'));
  const { chromium } = playwright();
  const browser = await chromium.launch({ headless: true, args: ['--disable-audio-output'] });
  const problems = [];
  try {
    NUMBERED.file = makeClip(dir, NUMBERED.name);
    const files = {
      a: makeClip(dir, 'private-canary-clip-9f3a.mp4', { hz: 440 }),
      b: makeClip(dir, 'private-canary-other-9f3a.mp4', { hz: 880 }),
      c: makeClip(dir, 'private-canary-third-9f3a.mp4', { seconds: 2 }),
      broken: path.join(dir, 'private-canary-broken-9f3a.mp4'),
    };
    fs.writeFileSync(files.broken, Buffer.alloc(256 * 1024, 'not a video '));
    const hide = () => Object.defineProperty(Navigator.prototype, 'deviceMemory', { get: () => undefined, configurable: true });
    const zero = () => Object.defineProperty(Navigator.prototype, 'deviceMemory', { get: () => 0, configurable: true });
    const seen = { requests: [], bodies: [], console: [] };
    const privacy = privacyCase(seen, files);
    const cases = [
      ['360x640, no deviceMemory', layoutChecks({ width: 360, height: 640 }, 'hidden'), { viewport: { width: 360, height: 640 }, init: [hide] }],
      ['420x720, deviceMemory 0', layoutChecks({ width: 420, height: 720 }, 0), { viewport: { width: 420, height: 720 }, init: [zero] }],
      ['1280x800, the browser\'s deviceMemory', layoutChecks({ width: 1280, height: 800 }, 'reported'), { viewport: { width: 1280, height: 800 } }],
      ['no extension-only action or wording', extensionChecks(files.broken), {}],
      ['reserved browser shortcuts', shortcutChecks, {}],
      ['sound: Play, seek, loop, replacement', audioChecks(files.a, files.b), { init: [audioTap] }],
      ['A -> B -> C, B valid', rapidChecks(files.b, files.a, files.c, 2), {}],
      ['privacy across open, failure, A -> B -> C and playback', privacy.checks, { onPage: privacy.onPage }],
    ];
    const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : '';
    for (const [name, checks, options] of cases.filter(([name]) => name.includes(only))) {
      console.log(name);
      problems.push(...(await runCase(browser, null, null, checks, options)).map((n) => `${name}: ${n}`));
    }
  } finally {
    await browser.close();
    removeTempDir(dir);
  }
  console.log(problems.length ? `web hardening: ${problems.length} failed` : 'web hardening: all passed');
  return problems.length ? 1 : 0;
}

module.exports = { audioTap, soundUntil, tone };

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (e) => { console.error(`web hardening: ${e && e.stack || e}`); process.exitCode = 1; });
}
