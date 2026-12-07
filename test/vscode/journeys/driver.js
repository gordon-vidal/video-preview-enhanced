'use strict';
// What a journey may do: what a user does (a visible, unoccluded control found by its accessible name and clicked,
// or a trusted key / mouse event through the hidden workbench) and observe (the page's state). Controls are found
// by aria-label, never by id, so one journey runs against the classic UI and the Svelte one (VPE_UI=svelte).
const assert = require('node:assert/strict');
const lib = require('../lib');
const input = require('./input');

const quote = (s) => JSON.stringify(s);

class Driver {
  constructor({ vs, h, ui }) {
    this.vs = vs;
    this.h = h;
    this.ui = ui;
    this.input = input;
  }

  /** The selector limited to the UI under test: the Svelte root, or everything outside it (the classic UI stays in the DOM, hidden). */
  scope(sel) {
    const shown = `${sel}:not([hidden]):not([hidden] *)`;
    return this.ui === 'svelte' ? `#vpe-svelte ${shown}` : `${shown}:not(#vpe-svelte *)`;
  }

  /** Clicks the visible control with this accessible name (exact, or a prefix with `{ prefix: true }`); the probe refuses hidden or covered ones. */
  async tap(P, label, { prefix = false, role = '', text } = {}) {
    const r = await this.tryTap(P, label, { prefix, role, text });
    assert.ok(r.found, `no visible, unobstructed control named "${label}" in the ${this.ui} UI${r.reason ? ` (${r.reason})` : ''}`);
    return r;
  }

  tryTap(P, label, { prefix = false, role = '', text } = {}) {
    const sel = this.scope(`${role}[aria-label${prefix ? '^' : ''}=${quote(label)}]`);
    return P.ask('click', { sel, ...(text ? { text } : {}) });
  }

  /** A control's visible text rather than its name (menu rows). */
  tapText(P, sel, text) {
    return P.ask('click', { sel: this.scope(sel), text });
  }

  /** Compare's own page answers to the compare hook, which clicks the first bar/panel button whose name starts with `label` (no reply, so callers wait for the effect). */
  tapCompare(label) {
    this.vs.send({ compare: true, action: 'click', text: label });
  }

  /** Opens a clip as a user would (`code <file>`), waits for the real picture, returns the player handle. */
  async open(file) {
    const P = await lib.open(this.vs, this.h, file);
    await P.waitFirstFrame();
    return P;
  }

  /** The frame shows real pixels: the 64x36 luma of the canvas is not one flat colour. */
  async picture(P) {
    const { y } = await P.thumb();
    let lo = 255; let hi = 0;
    for (const v of y) { if (v < lo) lo = v; if (v > hi) hi = v; }
    return { lo, hi, blank: hi - lo < 8 };
  }

  /** No page error since the journey's clip opened. */
  noPageErrors(P) {
    assert.equal(lib.pageError(this.vs, P.fromMark, P.name), null, 'the page logged an error');
  }

  async stageClick(P, dx = 0.5, dy = 0.5) {
    const [x, y, w, h] = (await P.state()).stageRect;
    await input.clickWebview(this.vs, x + w * dx, y + h * dy);
  }
}

module.exports = { Driver };
