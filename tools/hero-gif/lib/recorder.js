'use strict';
const fs = require('fs');
const path = require('path');
const { TwinServer } = require('../../../test/twin/server');
const { ROOT, CACHE } = require('./assets');
const { stageHtml, THEME_SCRIPT, W, H, WIN } = require('./window');

const DPR = 2;
const STAGE_PATH = '/__hero/';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ease = (x) => (x < 0 ? 0 : x > 1 ? 1 : x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);
const lerp = (a, b, k) => a + (b - a) * k;

function playwright() {
  return require(path.join(ROOT, 'ui', 'node_modules', 'playwright'));
}

/** Headless Edge or Chrome (they bring H.264 for WebCodecs, as VS Code does); the bundled Chromium decodes through WebAssembly and plays slower than real time. */
async function launchBrowser() {
  const { chromium } = playwright();
  const args = ['--disable-audio-output', '--hide-scrollbars'];
  if (process.env.HERO_BROWSER) return chromium.launch({ headless: true, executablePath: process.env.HERO_BROWSER, args });
  for (const channel of ['msedge', 'chrome']) {
    try { return await chromium.launch({ channel, headless: true, args }); } catch { /* not installed */ }
  }
  console.warn('No Edge or Chrome found: using the bundled Chromium, whose video plays slower than real time. Set HERO_BROWSER to a Chromium executable.');
  return chromium.launch({ headless: true, args });
}

/**
 * Drives the real player (the extension host plus its page, served by test/twin) inside a drawn VS Code window and records it
 * as JPEG frames on the wall clock. Each frame also carries the annotation overlay (cursor, key chips, captions) and the camera.
 */
class Recorder {
  /**
   * @param {{ file: string, settings?: Record<string, unknown>, env?: Record<string, string>, shots?: string, stage: Omit<Parameters<typeof stageHtml>[0], 'src'> }} o
   */
  static async open(o) {
    const saved = {};
    for (const [k, v] of Object.entries(o.env || {})) { saved[k] = process.env[k]; process.env[k] = v; }
    const server = await TwinServer.start({ settings: { 'videoPreviewEnhanced.autoplay': false, ...o.settings } });
    const panel = await server.open(path.resolve(o.file));
    const browser = await launchBrowser();
    const context = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: DPR });
    await context.addInitScript(THEME_SCRIPT);
    const html = stageHtml({ ...o.stage, src: panel.url });
    await context.route(server.origin + STAGE_PATH + '**', (route) => {
      const u = new URL(route.request().url());
      if (u.pathname === STAGE_PATH) return route.fulfill({ contentType: 'text/html', body: html });
      const file = path.join(CACHE, 'shots', path.basename(u.pathname));
      return fs.existsSync(file) ? route.fulfill({ path: file }) : route.fulfill({ status: 404 });
    });
    const page = await context.newPage();
    const problems = [];
    page.on('pageerror', (e) => problems.push(String(e)));
    await page.goto(server.origin + STAGE_PATH);
    const r = new Recorder({ server, panel, browser, context, page, problems });
    r.restoreEnv = () => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
    await r.ready();
    return r;
  }

  constructor({ server, panel, browser, context, page, problems }) {
    Object.assign(this, { server, panel, browser, context, page, problems });
    this.vp = page.frameLocator('#vp');
    this.frames = [];
    this.dir = null;
    this.t0 = 0;
    this.last = 0;
    this.mouse = { x: W + 60, y: H * 0.6 };
    this.pressed = false;
    this.camGoal = 1;
    this.camFollow = false;
    this.camPoint = null;
    this.cam = { s: 1, x: W / 2, y: H / 2 };
    this.vel = { s: 0, x: 0, y: 0 };
    this.floor = WIN.y + WIN.h + 40;
  }

  /** The bar button a user would click, by its exact accessible name. */
  btn(name) { return this.vp.getByRole('button', { name, exact: true }); }

  async ready() {
    this.cdp = await this.context.newCDPSession(this.page);
    const clock = this.vp.locator('[data-timecode]');
    const t0 = Date.now();
    while (Date.now() - t0 < 20000) {
      try {
        const text = await clock.innerText({ timeout: 500 });
        if (/\/\s*(?!0:00\.00)/.test(text)) return;
      } catch { /* loading */ }
      await sleep(100);
    }
    await this.page.screenshot({ path: path.join(CACHE, "ready-fail.png") }); console.error(this.problems, this.panel.received.map((m) => m && m.type).join(",")); throw new Error("The player did not open the clip");
  }

  /** The element's box in stage coordinates. */
  async box(locator) {
    const b = await locator.first().boundingBox();
    if (!b) throw new Error('no box for ' + locator);
    return { x: b.x, y: b.y, w: b.width, h: b.height };
  }

  /** A point inside an element (fractions of its box), measured now. */
  async at(locator, fx = 0.5, fy = 0.5) {
    const b = await this.box(locator);
    return { x: b.x + b.w * fx, y: b.y + b.h * fy };
  }

  start(dir) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    this.dir = dir;
    this.frames = [];
    this.t0 = performance.now();
    this.last = this.t0;
  }

  /** Runs `fn` without recording and closes the gap in the timeline (a jump cut). */
  async cut(fn) {
    const a = performance.now();
    await fn();
    const d = performance.now() - a;
    this.t0 += d;
    this.last = performance.now();
  }

  /** A DOM click on an element, without moving the pointer. */
  press(locator) { return locator.first().evaluate((e) => e.click()); }

  setCam(c) { this.cam = c; }

  /** Zoom to scale `s`, following the pointer (or `point`) when s > 1. */
  focus(s, point = null) { this.camGoal = s; this.camFollow = s > 1; this.camPoint = point; }

  clip() {
    const { s, x, y } = this.cam;
    const w = W / s, h = H / s;
    const x0 = Math.min(W - w, Math.max(0, x - w / 2)), y0 = Math.min(this.floor - h, Math.max(0, y - h * 0.58));
    return { x: x0, y: y0, width: w, height: h, scale: s };
  }

  camStep(dt) {
    const aim = this.camPoint || this.mouse;
    const gs = Math.log(this.camGoal), gx = this.camFollow ? aim.x : W / 2, gy = this.camFollow ? aim.y : H / 2;
    const w = 6.5;
    const sv = (c, g, v) => v + ((g - c) * w * w - 2 * w * v) * dt;
    const cs = Math.log(this.cam.s);
    this.vel.s = sv(cs, gs, this.vel.s);
    this.vel.x = sv(this.cam.x, gx, this.vel.x);
    this.vel.y = sv(this.cam.y, gy, this.vel.y);
    const still = Math.abs(cs - gs) < 0.003 && Math.abs(this.cam.x - gx) < 0.5 && Math.abs(this.cam.y - gy) < 0.5 && Math.abs(this.vel.s) < 0.01;
    if (!this.camFollow && still) { this.cam = { s: this.camGoal, x: W / 2, y: H / 2 }; return; }
    this.cam = { s: Math.exp(cs + this.vel.s * dt), x: this.cam.x + this.vel.x * dt, y: this.cam.y + this.vel.y * dt };
  }

  /** Captures one frame now (camera, pointer, overlay, screenshot). */
  async tick() {
    const nowT = performance.now();
    this.camStep(Math.min(0.1, (nowT - this.last) / 1000));
    this.last = nowT;
    await this.page.mouse.move(this.mouse.x, this.mouse.y);
    const clip = this.clip();
    await this.page.evaluate((a) => window.__stage.frame(a), { mx: this.mouse.x, my: this.mouse.y, pressed: this.pressed, clip });
    const t = performance.now() - this.t0;
    const r = await this.cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 92, clip, optimizeForSpeed: true });
    const file = path.join(this.dir, String(this.frames.length).padStart(5, '0') + '.jpg');
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    this.frames.push({ t, file });
  }

  /** Captures frames for `ms` of wall time, running `step(k)` (k from 0 to 1) before each. */
  async run(ms, step) {
    const a = performance.now();
    for (;;) {
      const k = Math.min(1, (performance.now() - a) / ms);
      if (step) await step(k);
      await this.tick();
      if (k >= 1) break;
    }
  }

  hold(ms) { return this.run(ms); }

  /** Moves the pointer to `to` (a point, or a function returning one) in `ms`. */
  async glide(to, ms) {
    const target = typeof to === 'function' ? await to() : to;
    const from = { ...this.mouse };
    await this.run(ms, (k) => { const e = ease(k); this.mouse = { x: lerp(from.x, target.x, e), y: lerp(from.y, target.y, e) }; });
  }

  async down() { this.pressed = true; await this.page.mouse.down(); await this.page.evaluate(([x, y]) => window.__stage.ring(x, y), [this.mouse.x, this.mouse.y]); }
  async up() { this.pressed = false; await this.page.mouse.up(); }

  /** A click with a visible ring; frames are captured while it is held. */
  async click(opts = {}) {
    await this.down();
    await this.hold(opts.hold ?? 90);
    await this.up();
    await this.hold(opts.after ?? 60);
  }

  async chip(text, point) { await this.page.evaluate(([t, x, y]) => window.__stage.chip(t, x, y), [text, point.x, point.y]); }
  async mark(locator, d = 400, hold = false) { const b = await this.box(locator); await this.page.evaluate(([x, y, w, h, dd, hh]) => window.__stage.mark(x, y, w, h, dd, hh), [b.x, b.y, b.w, b.h, d, hold]); }
  stage(fn, ...args) { return this.page.evaluate(([f, a]) => window.__stage[f](...a), [fn, args]); }
  caption(main, sub) { return this.stage('caption', main, sub); }

  async close() {
    await this.browser.close().catch(() => {});
    await this.server.close().catch(() => {});
    this.restoreEnv();
  }
}

module.exports = { Recorder, launchBrowser, ease, lerp, sleep, W, H, WIN };
