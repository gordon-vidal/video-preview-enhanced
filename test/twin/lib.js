'use strict';
// What a twin spec gets: the real page and panel, plus reads of what a user sees (clock text, picture pixels).
const path = require('path');
const { ROOT } = require('./server');

class TwinAssertionError extends Error {}

function assert(cond, message) {
  if (!cond) throw new TwinAssertionError(message || 'assertion failed');
}

/** "1:02.50", "0:00.000 / 0:20.000", "01:02:03.04" -> seconds. */
function parseClock(text) {
  const m = /(-?)(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)/.exec(String(text || ''));
  if (!m) return NaN;
  const s = Number(m[2] || 0) * 3600 + Number(m[3]) * 60 + Number(m[4]);
  return m[1] ? -s : s;
}

class TwinTest {
  /**
   * @param {{ page: any, context: any, panel: any, server: any,
   *   ui: 'svelte' | 'legacy', id: string }} o
   */
  constructor({ page, context, panel, server, ui, id }) {
    this.page = page;
    this.context = context;
    this.panel = panel;
    this.server = server;
    this.ui = ui;
    this.id = id;
    this.svelte = ui === 'svelte';
  }

  assert(cond, message) { assert(cond, message); }

  near(actual, expected, tol, what) {
    assert(Math.abs(actual - expected) <= tol, `${what}: expected ${expected} ± ${tol}, got ${actual}`);
  }

  /** Polls `fn` until it returns a truthy value; throws with `message` and the last value on timeout. */
  async waitFor(fn, { timeout = 5000, interval = 50, message = 'condition' } = {}) {
    const t0 = Date.now();
    let last;
    for (;;) {
      last = await fn();
      if (last) return last;
      if (Date.now() - t0 > timeout) throw new TwinAssertionError(`timed out after ${timeout} ms waiting for ${message} (last: ${JSON.stringify(last)})`);
      await new Promise((r) => setTimeout(r, interval));
    }
  }

  /** Opens another file in a new panel of the same host and its page in a new tab: a TwinTest for both. */
  async openAnother(file) {
    const panel = await this.server.open(path.resolve(ROOT, file));
    const page = await this.context.newPage();
    const t = new TwinTest({ page, context: this.context, panel, server: this.server, ui: this.ui, id: this.id });
    await page.goto(panel.url);
    await t.opened();
    return t;
  }

  /** The button a user would click, by its accessible name. */
  button(name) { return this.page.getByRole('button', { name, exact: typeof name === 'string' }); }

  /** The visible player bar. */
  bar() { return this.page.locator(this.svelte ? '#vpe-svelte [data-player-bar]' : '#bar'); }

  /** The clock as the bar shows it, in seconds. */
  async clock() {
    if (this.svelte) {
      const text = await this.page.locator('#vpe-svelte [data-timecode]').innerText();
      const [now, dur] = text.split('/');
      return { now: parseClock(now), dur: parseClock(dur), text };
    }
    const now = await this.page.locator('#now').innerText();
    const dur = await this.page.locator('#dur').innerText();
    return { now: parseClock(now), dur: parseClock(dur), text: `${now} ${dur}` };
  }

  /** Waits until the page said ready to the real host and the bar knows the clip's duration. */
  async opened({ timeout = 10000 } = {}) {
    await this.waitFor(() => this.panel.received.some((m) => m && m.type === 'ready'), { timeout, message: "the page's ready message at the host" });
    await this.waitFor(async () => (await this.clock()).dur > 0, { timeout, message: 'the clip duration in the bar' });
  }

  /** The type of every message the page sent the host, in order. */
  sent() { return this.panel.received.map((m) => m && m.type); }

  /**
   * Pixel statistics of the largest visible canvas as the screen shows it (a screenshot, so WebGL and 2D canvases
   * read the same): mean luma, its spread and how much of it is not near-black.
   */
  async picture() {
    const box = await this.page.evaluate(() => {
      let best = null;
      for (const c of document.querySelectorAll('canvas')) {
        const r = c.getBoundingClientRect();
        const s = getComputedStyle(c);
        if (r.width < 8 || r.height < 8 || s.visibility === 'hidden' || s.display === 'none' || Number(s.opacity) === 0) continue;
        if (!best || r.width * r.height > best.width * best.height) best = { x: r.x, y: r.y, width: r.width, height: r.height };
      }
      if (!best) return null;
      const x = Math.max(0, best.x), y = Math.max(0, best.y);
      return { x, y, width: Math.min(innerWidth - x, best.width), height: Math.min(innerHeight - y, best.height) };
    });
    if (!box || box.width < 8 || box.height < 8) return null;
    const png = await this.page.screenshot({ clip: box, type: 'png' });
    return this.page.evaluate(async (b64) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const w = Math.min(img.width, 256), h = Math.max(1, Math.round(img.height * (w / img.width)));
      const c = new OffscreenCanvas(w, h);
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0, w, h);
      const d = g.getImageData(0, 0, w, h).data;
      let sum = 0, sum2 = 0, lit = 0;
      const n = w * h;
      for (let i = 0; i < d.length; i += 4) {
        const y = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
        sum += y; sum2 += y * y; if (y > 24) lit++;
      }
      const mean = sum / n;
      return { mean, stdev: Math.sqrt(Math.max(0, sum2 / n - mean * mean)), lit: lit / n, width: w, height: h };
    }, png.toString('base64'));
  }
}

module.exports = { TwinTest, ROOT };
