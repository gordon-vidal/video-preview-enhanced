'use strict';
// Picture size in a real VS Code: Z cycling Fit, Fill, Stretch, 100 % with a toast and the bar's picture chip
// (shown outside Fit, a click returns to Fit), zoomed in Z going back to Fit, the Settings Picture and Zoom rows,
// a drag that pans a 100 % picture larger than the area or a zoomed one while a click still plays / pauses, compare
// (one mode and one zoom / pan for every tile), and native ffmpeg frames sized to Fill and 100 %.
// Read through the VPE_LOG test hook: the player's `state` probe (picture, canvasRect) and compare's
// `compare ui` line (picture.tiles).
const path = require('path');
const lib = require('../lib');

const CLIP = 'h264_aac_anim_1080p.mp4'; // 1920x1080, 16:9
const CLIP_B = 'vp9_opus_anim_1080p.webm';
const near = (a, b, tol) => Math.abs(a - b) <= tol;
/**
 * The player's picture-size waits: reads `state` until pred(state) holds (bounded) and returns the last state either
 * way, so the assertion below names what was wrong instead of a timeout. `pred` is the layout the action must have
 * produced (mode and canvas rect), which replaces a fixed settle sleep.
 */
const picWait = (P, pred, timeout = 6000) => async () => {
  const t0 = Date.now();
  let s = await P.state();
  while (pred && !pred(s) && Date.now() - t0 < timeout) { await lib.sleep(100); s = await P.state(); }
  return s;
};

module.exports = [{
  name: 'picture_size',
  settings: { 'videoPreviewEnhanced.autoplay': false, 'videoPreviewEnhanced.decoder': 'builtin' },
  async run(vs, h) {
    const R = lib.recorder();
    const P = await lib.open(vs, h, path.join(h.MEDIA, CLIP));
    const AREA = [1000, 800]; // a shape that is not the picture's: Fit has bars, Fill crops
    try {
      await P.waitFirstFrame();
      P.pause();
      P.act({ action: 'stageSize', w: AREA[0], h: AREA[1] });
      const pic = (pred) => picWait(P, pred)();
      // What each mode looks like in AREA (the layout the action must have produced).
      const fitOk = (s) => s.picture.mode === 'fit' && s.picture.zoom === 1 && s.picture.chip === null && near(s.canvasRect[2], AREA[0], 2);
      const fillOk = (s) => s.picture.mode === 'fill' && s.canvasRect[3] >= AREA[1] - 2;
      const stretchOk = (s) => s.picture.mode === 'stretch' && near(s.canvasRect[2], AREA[0], 2) && near(s.canvasRect[3], AREA[1], 2);
      const actualOk = (s) => s.picture.mode === 'actual' && near(s.canvasRect[2], 1920 / s.dpr, 2);
      const modeOk = { fit: fitOk, fill: fillOk, stretch: stretchOk, actual: actualOk };

      await R.run('player/chip', async (ok) => {
        let s = await pic((x) => near(x.canvasRect[2], AREA[0], 2) && x.picture.mode === 'fit');
        ok(s.picture.mode === 'fit' && s.picture.chip === null, `starts in Fit without a picture chip: ${JSON.stringify(s.picture)}`);
        const [, , w, hh] = s.canvasRect;
        ok(near(w, AREA[0], 2) && near(hh, AREA[0] * 9 / 16, 2) && hh < AREA[1] - 100, `Fit shows the whole picture with bars: ${s.canvasRect}`);

        P.key('z');
        s = await pic((x) => fillOk(x) && x.toast === 'Fill');
        ok(s.picture.mode === 'fill' && s.picture.chip === 'Fill' && s.picture.chipLabel === 'Picture Fill (click to return to Fit)', `Fill: ${JSON.stringify(s.picture)}`);
        ok(s.toast === 'Fill', `Z toasts the mode: "${s.toast}"`);
        const r = s.canvasRect;
        ok(r[3] >= AREA[1] - 2 && r[2] > AREA[0] + 100 && near(r[2] / r[3], 16 / 9, 0.02), `Fill covers the area, shape kept, edges cropped: ${r}`);

        P.key('z');
        s = await pic(stretchOk);
        ok(s.picture.mode === 'stretch' && s.picture.chip === 'Stretch', `Stretch: ${JSON.stringify(s.picture)}`);
        ok(near(s.canvasRect[2], AREA[0], 2) && near(s.canvasRect[3], AREA[1], 2), `Stretch fills the area exactly: ${s.canvasRect}`);

        P.key('z');
        s = await pic(actualOk);
        const k = 1 / s.dpr;
        ok(s.picture.mode === 'actual' && s.picture.chip === '100%', `100 %: ${JSON.stringify(s.picture)}`);
        ok(near(s.canvasRect[2], 1920 * k, 2) && near(s.canvasRect[3], 1080 * k, 2), `100 % is one video pixel per device pixel: ${s.canvasRect} at ratio ${s.dpr}`);
        ok(s.picture.pct === 100, `100 % reads 100: ${s.picture.pct}`);

        await P.ask('click', { target: 'picBtn' });
        s = await pic(fitOk);
        ok(fitOk(s), `the chip goes back to Fit and hides: ${JSON.stringify(s.picture)}`);
      });

      await R.run('player/z-cycle', async (ok) => {
        const modes = [];
        const expect = ['fill', 'stretch', 'actual', 'fit'];
        for (let i = 0; i < 4; i++) { P.key('z'); modes.push((await pic(modeOk[expect[i]])).picture.mode); }
        ok(modes.join() === 'fill,stretch,actual,fit', `Z cycles: ${modes}`);
        // Zoomed in, Z is back to Fit first (what Z always did), not the next mode.
        P.key('z'); await pic(fillOk); // Fill
        P.key('+');
        let s = await pic((x) => x.picture.mode === 'fill' && x.picture.zoom > 1);
        ok(s.picture.mode === 'fill' && s.picture.zoom > 1 && /^\d+%$/.test(s.picture.chip || ''), `+ zooms in and the chip shows the zoom: ${JSON.stringify(s.picture)}`);
        P.key('z');
        s = await pic(fitOk);
        ok(fitOk(s), `Z when zoomed: back to Fit: ${JSON.stringify(s.picture)}`);
        P.key('-');
        await lib.sleep(450); // a negative window: zoom must stay 1 (nothing changes to wait for)
        s = await P.state();
        ok(s.picture.zoom === 1, `- at Fit does not zoom out past it: ${s.picture.zoom}`);
      });

      await R.run('player/ctrl-wheel-any-mode', async (ok) => {
        P.key('z'); // Fill
        let s = await pic(fillOk);
        const r = s.canvasRect;
        const pt = [r[0] + r[2] * 0.5, r[1] + r[3] * 0.5];
        for (let i = 0; i < 3; i++) { P.dom('wheel', pt[0], pt[1], { ctrl: true, deltaY: -200 }); await lib.sleep(120); }
        s = await pic((x) => x.picture.zoom > 1.5 && x.canvasRect[2] > r[2] * 1.5);
        ok(s.picture.mode === 'fill' && s.picture.zoom > 1.5 && s.canvasRect[2] > r[2] * 1.5, `Ctrl+wheel zooms from Fill: ${JSON.stringify(s.picture)} ${s.canvasRect}`);
        P.key('z'); // back to Fit
        await pic(fitOk);
      });

      await R.run('player/drag-pans', async (ok) => {
        let s = await P.state();
        const x = s.stageRect[0] + s.stageRect[2] / 2, y = s.stageRect[1] + s.stageRect[3] / 2;
        const drag = async (what) => {
          const r0 = (await P.state()).canvasRect;
          const playing0 = s.playing;
          P.dom('pointerdown', x, y); P.dom('pointermove', x - 50, y - 30); P.dom('pointermove', x - 120, y - 70); P.dom('pointerup', x - 120, y - 70);
          P.dom('click', x - 120, y - 70);
          s = await pic((q) => Math.abs(q.canvasRect[0] - r0[0]) > 40 || Math.abs(q.canvasRect[1] - r0[1]) > 30);
          ok(Math.abs(s.canvasRect[0] - r0[0]) > 40 || Math.abs(s.canvasRect[1] - r0[1]) > 30, `${what}: the drag moved the picture: ${r0} -> ${s.canvasRect}`);
          ok(s.playing === playing0, `${what}: a drag does not play or pause (${playing0} -> ${s.playing})`);
        };

        P.key('z'); P.key('z'); P.key('z'); // 100 %
        s = await pic(actualOk);
        ok(s.picture.mode === 'actual' && s.picture.zoom === 1, `100 %: ${JSON.stringify(s.picture)}`);
        ok(s.canvasRect[2] > AREA[0], `the 100 % picture is larger than the area: ${s.canvasRect}`);
        await drag('100 %');
        P.key('z');
        await pic(fitOk);

        P.key('z'); // Fill
        await pic(fillOk);
        P.key('+'); P.key('+');
        s = await pic((q) => q.picture.mode === 'fill' && q.picture.zoom > 1.2);
        ok(s.picture.zoom > 1.2, `zoomed in: ${JSON.stringify(s.picture)}`);
        await drag('zoomed Fill');

        // A click without movement still toggles play / pause.
        const playing0 = s.playing;
        await lib.sleep(350);
        P.dom('pointerdown', x, y); P.dom('pointerup', x, y); P.dom('click', x, y);
        s = await pic((q) => q.playing !== playing0);
        ok(s.playing !== playing0, `a click without movement toggles play / pause (${playing0} -> ${s.playing})`);
        P.pause();
        P.key('z');
        await pic((q) => !q.playing && fitOk(q));
      });

      await R.run('player/settings-picture', async (ok) => {
        const press = async (o) => { // retried until actionable: the panel fades in
          let r = null;
          for (let i = 0; i < 30 && !(r && r.found); i++) { r = await P.ask('click', o); if (!r.found) await lib.sleep(100); }
          ok(r && r.found, `click ${JSON.stringify(o)}: ${JSON.stringify(r)}`);
        };
        P.act({ action: 'stageSize' }); // the panel sits at the page's edge: a 1000x800 stage can push it out of the hidden window
        await press({ target: 'cog' });
        let s = await pic((x) => x.panel && x.panel.view === 'settings');
        const seg = (q) => q.panel.rows.filter((r) => ['Fit', 'Fill', 'Stretch', 'Actual'].includes(r.label));
        ok(seg(s).length === 4 && seg(s).find((r) => r.state === 'on').label === 'Fit', `Picture row: four segments, Fit on: ${JSON.stringify(seg(s))}`);
        ok(/Zoom/.test(s.panel.text) && /100%/.test(s.panel.text), `the Zoom row shows 100%: ${s.panel.text}`);
        await press({ sel: '[data-vpe-panel] button', text: 'Fill' });
        s = await pic((x) => x.picture.mode === 'fill');
        ok(s.picture.mode === 'fill', `Fill picked in Settings: ${s.picture.mode}`);
        await press({ sel: '[data-vpe-panel] button[aria-label="Zoom in"]' });
        s = await pic((x) => x.picture.zoom > 1 && x.panel && /1\d\d%/.test(x.panel.text));
        ok(s.picture.zoom > 1 && /1\d\d%/.test(s.panel.text), `Zoom in zooms and shows it: ${JSON.stringify(s.picture)} | ${s.panel.text}`);
        await press({ sel: '[data-vpe-panel] button', text: 'Reset' });
        s = await pic((x) => x.picture.zoom === 1 && x.picture.mode === 'fill');
        ok(s.picture.zoom === 1 && s.picture.mode === 'fill', `Reset puts the zoom back, the mode stays: ${JSON.stringify(s.picture)}`);
        await press({ sel: '[data-vpe-panel] button', text: 'Fit' });
        await pic((x) => x.picture.mode === 'fit');
        await press({ target: 'cog' });
        await pic((x) => !x.panel);
      });

    } finally { await P.close(); }

    // ---- compare: one mode for every tile, zoom and pan in lockstep ----
    const files = [CLIP, CLIP_B].map((c) => path.join(h.MEDIA, c));
    const tagA = CLIP.replace(/\./g, '\\.');
    const act = (o) => vs.send({ compare: true, ...o });
    let uiId = 0;
    const ui1 = async (delay = 60) => {
      const id = ++uiId;
      const from = vs.mark();
      act({ action: 'ui', id, delay });
      const line = await vs.waitLog(new RegExp(`webview: compare ui \\{"id":${id},`), { from, timeout: 10000 });
      return lib.probeReply(line, 'compare ui');
    };
    // Reads compare's ui until pred(u) holds (bounded) and returns the last one either way: the assertion names the miss.
    const ui = async (pred, timeout = 6000) => {
      const t0 = Date.now();
      let u = await ui1();
      while (pred && !pred(u) && Date.now() - t0 < timeout) { await h.sleep(100); u = await ui1(); }
      return u;
    };
    const click = async (o) => { act({ action: 'click', ...o }); };
    const fitU = (u) => u.picture.mode === 'fit' && u.picture.zoom === 1 && u.picture.factor === 1;
    const fillU = (u) => u.picture.mode === 'fill' && u.picture.tiles.length === 2 && u.picture.tiles.every((t) => t.full[2] >= t.box[2] - 1 && t.full[3] >= t.box[3] - 1);
    const rel = (t) => { // the picture point at the middle of the cell, as fractions of the picture
      const [bx, by, bw, bh] = t.box, [fx, fy, fw, fh] = t.full;
      return [(bx + bw / 2 - fx) / fw, (by + bh / 2 - fy) / fh];
    };
    let ok = null;
    try {
      const from = await h.openClip(vs, files[0]);
      await vs.waitLog(new RegExp(`\\[${tagA}\\] webview: first frame shown`), { from, timeout: 45000, what: 'first frame' });
      const f2 = vs.mark();
      vs.send({ compareWith: [files[1]], name: CLIP, t: 0.5 });
      await vs.waitLog(/\[compare [^\]]*\] (?:opened, .*, |tiles: )2(?: tiles)?\b/, { from: f2, timeout: 30000, what: 'compare opened' });
      await ui((x) => x.picture.tiles.length === 2 && x.picture.tiles.every((t) => t.box[2] > 0));
      act({ action: 'stageSize', w: 1000, h: 600 });

      ok = R.t('compare/button-and-mode');
      let u = await ui((x) => near(x.stage[2], 1000, 2) && near(x.stage[3], 600, 2) && fitU(x));
      ok(u.picture.mode === 'fit' && u.picture.chip === null, `starts in Fit without a picture chip: ${JSON.stringify({ ...u.picture, tiles: undefined })}`);
      ok(u.picture.factor === 1, `Fit asks for the plain frame size: factor ${u.picture.factor}`);
      act({ action: 'key', key: 'z' });
      u = await ui((x) => fillU(x) && x.picture.factor >= 1 && x.toast === 'Fill' && x.live === 'Fill');
      ok(u.picture.mode === 'fill' && u.picture.chip === 'Fill' && u.picture.factor >= 1, `Z: Fill for both tiles: ${JSON.stringify({ ...u.picture, tiles: undefined })}`);
      ok(u.toast === 'Fill' && u.live === 'Fill', `Z toasts Fill and says it in the live region: "${u.toast}", "${u.live}"`);
      ok(u.picture.tiles.length === 2 && u.picture.tiles.every((t) => t.full[2] >= t.box[2] - 1 && t.full[3] >= t.box[3] - 1), `every tile fills its cell: ${JSON.stringify(u.picture.tiles)}`);
      act({ action: 'key', key: 'z' });
      u = await ui((x) => x.picture.mode === 'stretch' && x.picture.tiles.every((t) => near(t.full[2], t.box[2], 1) && near(t.full[3], t.box[3], 1)));
      ok(u.picture.mode === 'stretch' && u.picture.tiles.every((t) => near(t.full[2], t.box[2], 1) && near(t.full[3], t.box[3], 1)), `Z: Stretch fills each cell exactly: ${JSON.stringify(u.picture)}`);
      act({ action: 'key', key: 'z' });
      u = await ui((x) => x.picture.mode === 'actual' && x.picture.factor > 1 && x.picture.tiles.every((t) => t.full[2] > t.box[2]));
      ok(u.picture.mode === 'actual' && u.picture.factor > 1 && u.picture.chip === '100%', `Z: 100 % asks for larger frames (factor ${u.picture.factor}): chip ${u.picture.chip}`);
      ok(u.picture.pct === 100 && u.picture.tiles.every((t) => t.full[2] > t.box[2]), `100 % tiles show the file's own pixels (${u.picture.pct} %), larger than their cells: ${JSON.stringify(u.picture.tiles)}`);
      act({ action: 'click', target: 'picBtn' });
      u = await ui(fitU);
      ok(u.picture.mode === 'fit' && u.picture.factor === 1 && u.picture.chip === null, `the chip: back to Fit: ${JSON.stringify({ ...u.picture, tiles: undefined })}`);

      ok = R.t('compare/lockstep');
      act({ action: 'key', key: 'z' }); // Fill
      u = await ui(fillU);
      const t0 = u.picture.tiles[0].box;
      const px = u.stage[0] + t0[0] + t0[2] * 0.75, py = u.stage[1] + t0[1] + t0[3] * 0.3;
      for (let i = 0; i < 3; i++) { act({ action: 'dom', ev: 'wheel', x: px, y: py, ctrl: true, deltaY: -200 }); await h.sleep(150); }
      u = await ui((x) => x.picture.zoom > 1.5 && x.picture.tiles.every((t) => t.full[2] > t.box[2] * 1.4));
      ok(u.picture.zoom > 1.5, `Ctrl+wheel on tile A zooms: ${u.picture.zoom}`);
      let [a, b] = u.picture.tiles.map(rel);
      ok(near(a[0], b[0], 0.01) && near(a[1], b[1], 0.01), `both tiles show the same part of their picture: ${a} vs ${b}`);
      ok(u.picture.tiles.every((t) => t.full[2] > t.box[2] * 1.4), `both tiles are zoomed: ${JSON.stringify(u.picture.tiles)}`);
      ok(u.picture.pannable, 'a zoomed picture can be dragged');
      const before = u.picture.tiles.map((t) => t.full.slice());
      const px2 = u.stage[0] + t0[0] + t0[2] / 2, py2 = u.stage[1] + t0[1] + t0[3] / 2;
      act({ action: 'dom', ev: 'pointerdown', x: px2, y: py2 });
      act({ action: 'dom', ev: 'pointermove', x: px2 - 40, y: py2 - 20 });
      act({ action: 'dom', ev: 'pointermove', x: px2 - 90, y: py2 - 50 });
      act({ action: 'dom', ev: 'pointerup', x: px2 - 90, y: py2 - 50 });
      u = await ui((x) => x.picture.tiles.some((t, i) => Math.abs(t.full[0] - before[i][0]) > 20));
      [a, b] = u.picture.tiles.map(rel);
      ok(near(a[0], b[0], 0.01) && near(a[1], b[1], 0.01), `after a drag on A the tiles still match: ${a} vs ${b}`);
      ok(u.picture.tiles.some((t, i) => Math.abs(t.full[0] - before[i][0]) > 20), `the drag moved the pictures: ${JSON.stringify(before)} -> ${JSON.stringify(u.picture.tiles.map((t) => t.full))}`);
      ok = R.t('compare/pan-paused');
      act({ action: 'stageSize', w: 700, h: 450 }); // inside the hidden window: elementFromPoint is null outside the viewport
      await ui((x) => near(x.stage[2], 700, 2) && near(x.stage[3], 450, 2));
      // A drag pans a zoomed picture also while paused, after a step and after a seek, at several zoom levels,
      // starting from the middle of either tile and near its corners (regression: a paused drag was sometimes ignored).
      act({ action: 'pause' });
      const dragOnce = async (tile, fx, fy, dx, dy) => {
        const t = (await ui()).picture.tiles[tile].box;
        const x = u.stage[0] + t[0] + t[2] * fx, y = u.stage[1] + t[1] + t[3] * fy;
        act({ action: 'dom', ev: 'pointerdown', x, y });
        act({ action: 'dom', ev: 'pointermove', x: x + dx / 2, y: y + dy / 2 });
        act({ action: 'dom', ev: 'pointermove', x: x + dx, y: y + dy });
        act({ action: 'dom', ev: 'pointerup', x: x + dx, y: y + dy });
        await h.sleep(250); // a drag that hits an edge moves nothing: there is no result to wait for
      };
      const panWorks = async (label, tile, fx, fy) => {
        for (const sign of [-1, 1]) { // one direction can be against the edge: the other must move
          const b = (await ui()).picture.tiles.map((q) => q.full.slice());
          await dragOnce(tile, fx, fy, 60 * sign, 30 * sign);
          const n = (await ui()).picture.tiles.map((q) => q.full.slice());
          if (n.some((q, i) => Math.abs(q[0] - b[i][0]) > 10)) return true;
        }
        ok(false, `${label}: the drag did not move the pictures`);
        return false;
      };
      for (const zoomSteps of [2, 6]) {
        act({ action: 'key', key: 'z' }); // back to Fit
        u = await ui(fitU);
        const c0 = u.picture.tiles[0].box;
        for (let i = 0; i < zoomSteps; i++) { act({ action: 'dom', ev: 'wheel', x: u.stage[0] + c0[0] + c0[2] / 2, y: u.stage[1] + c0[1] + c0[3] / 2, ctrl: true, deltaY: -200 }); await h.sleep(120); }
        u = await ui((x) => x.picture.zoom > 1 && x.picture.pannable);
        ok(u.picture.zoom > 1 && u.picture.pannable, `zoomed (${zoomSteps}): ${u.picture.zoom}`);
        for (const phase of ['paused', 'after a step', 'after a seek']) {
          if (phase === 'after a step' || phase === 'after a seek') {
            const time0 = (await ui()).bar.time;
            act(phase === 'after a step' ? { action: 'step', d: 1 } : { action: 'seek', t: 0.8 });
            await ui((x) => x.bar.time !== time0, 4000);
          }
          // Top-left name/grip pill is now a tile-reorder handle even while zoomed in; pan starts anywhere else on the picture.
          for (const [tile, fx, fy] of [[0, 0.5, 0.5], [1, 0.5, 0.5], [0, 0.15, 0.85], [1, 0.9, 0.1]]) {
            await panWorks(`zoom x${u.picture.zoom.toFixed(2)} ${phase}, tile ${tile} at ${fx},${fy}`, tile, fx, fy);
          }
        }
      }
      act({ action: 'key', key: 'z' }); // zoomed: back to Fit
      u = await ui(fitU);
      ok(u.picture.mode === 'fit' && u.picture.zoom === 1 && u.picture.factor === 1, `Z when zoomed: back to Fit: ${JSON.stringify({ ...u.picture, tiles: undefined })}`);

      ok = R.t('compare/settings-picture');
      act({ action: 'panel', view: 'settings' });
      u = await ui((x) => x.panel && x.panel.view === 'settings');
      ok(/Picture/.test(u.panel.text) && /Stretch/.test(u.panel.text) && /Zoom/.test(u.panel.text), `Settings in compare has the Picture and Zoom rows: ${u.panel.text}`);
      await click({ text: 'Stretch' });
      u = await ui((x) => x.picture.mode === 'stretch');
      ok(u.picture.mode === 'stretch', `Stretch from the panel: ${u.picture.mode}`);
      await click({ text: 'Fit' });
      await ui((x) => x.picture.mode === 'fit');
      act({ action: 'panel' });
    } catch (e) {
      if (ok) ok(false, `interrupted: ${e.message}`);
      R.abort('compare/error', e.message);
    }
    await h.closeClip(vs);
    return R.out;
  },
}, {
  // Fit enlarges a small video (like object-fit: contain): 640x360 in a 1000x800 and a 400x800 area fills the width.
  name: 'picture_size_small',
  settings: { 'videoPreviewEnhanced.autoplay': false, 'videoPreviewEnhanced.decoder': 'builtin' },
  async run(vs, h) {
    const R = lib.recorder();
    const P = await lib.open(vs, h, lib.clip('bars75_sd_709.mp4'));
    try {
      await P.waitFirstFrame();
      P.pause();
      const pic = (pred) => picWait(P, pred)();
      await R.run('small/fit-fills', async (ok) => {
        P.act({ action: 'stageSize', w: 1000, h: 800 });
        let s = await pic((x) => near(x.canvasRect[2], 1000, 2) && near(x.canvasRect[3], 562.5, 2));
        let [, , w, hh] = s.canvasRect;
        ok(s.picture.mode === 'fit' && near(w, 1000, 2) && near(hh, 562.5, 2), `a 640x360 clip in Fit fills the width of a 1000x800 area: ${s.canvasRect}`);
        P.act({ action: 'stageSize', w: 1600, h: 400 });
        s = await pic((x) => near(x.canvasRect[3], 400, 2) && near(x.canvasRect[2], 711.1, 2));
        [, , w, hh] = s.canvasRect;
        ok(near(hh, 400, 2) && near(w, 711.1, 2), `... and the height of a wide, short area: ${s.canvasRect}`);
        ok(s.picture.pct > 100 && s.picture.zoom === 1, `Fit shows it enlarged (${s.picture.pct} %), zoom 1: ${JSON.stringify(s.picture)}`);
        P.act({ action: 'stageSize', w: 400, h: 800 });
        s = await pic((x) => near(x.canvasRect[2], 400, 2) && near(x.canvasRect[3], 225, 2));
        ok(near(s.canvasRect[2], 400, 2) && near(s.canvasRect[3], 225, 2), `a small area shrinks it as before: ${s.canvasRect}`);
      });
      await R.run('small/actual-and-zoom', async (ok) => {
        P.act({ action: 'stageSize', w: 1000, h: 800 });
        await pic((x) => near(x.canvasRect[2], 1000, 2));
        P.key('z'); P.key('z'); P.key('z'); // 100 %
        let s = await pic((x) => x.picture.mode === 'actual' && near(x.canvasRect[2], 640 / x.dpr, 2));
        const k = 1 / s.dpr;
        ok(s.picture.mode === 'actual' && near(s.canvasRect[2], 640 * k, 2) && s.picture.pct === 100, `100 % stays pixel for pixel: ${s.canvasRect} ${JSON.stringify(s.picture)}`);
        P.key('z'); // Fit
        await pic((x) => x.picture.mode === 'fit' && near(x.canvasRect[2], 1000, 2));
        P.key('+');
        s = await pic((x) => x.picture.zoom > 1 && x.canvasRect[2] > 1000);
        ok(s.picture.zoom > 1 && s.canvasRect[2] > 1000, `+ zooms the enlarged Fit further: ${JSON.stringify(s.picture)} ${s.canvasRect}`);
        P.key('z');
        s = await pic((x) => x.picture.mode === 'fit' && near(x.canvasRect[2], 1000, 2));
        ok(s.picture.mode === 'fit' && near(s.canvasRect[2], 1000, 2), `Z: back to the enlarged Fit: ${s.canvasRect}`);
      });
    } finally { await P.close(); }
    return R.out;
  },
}, {
  // Native ffmpeg: frames follow the picture, a crop or 100 % included (docs/PRODUCT.md "Multi-view", ui-simple.md).
  name: 'picture_size_native',
  ffmpeg: true,
  settings: { 'videoPreviewEnhanced.autoplay': false, 'videoPreviewEnhanced.decoder': 'ffmpeg' },
  async run(vs, h) {
    const file = 'hevc_10_2160p.mp4'; // 3840x2160
    const tag = `[${file}]`;
    const problems = [];
    const from = await h.openClip(vs, path.join(h.MEDIA, file));
    await vs.waitLog(new RegExp(`${h.esc(tag)} webview: first frame shown`), { from, timeout: 45000 });
    vs.send({ action: 'pause', name: file });
    const sizes = () => vs.lines.slice(from).filter((l) => l.includes(tag) && /native decode from/.test(l)).map((l) => /: (\d+x\d+) /.exec(l.replace(/^.*native decode from [\d.]+ s/, ''))?.[1]);
    // A square area: Fit needs a 450-high picture (540 p frames), Fill a 800-high one (1080 p), 100 % the file's own 2160 p.
    vs.send({ action: 'stageSize', name: file, w: 800, h: 800 });
    await h.sleep(1500);
    vs.send({ action: 'seek', name: file, t: 0.4 });
    await h.sleep(1500);
    const fit = sizes().slice(-1)[0];
    const key = (k) => vs.send({ action: 'key', name: file, key: k });
    if (!fit || Number(fit.split('x')[1]) > 720) problems.push(`Fit frames are ${fit}, expected 540p-720p for an 800x800 area`);

    let m = vs.mark();
    key('z'); // Fill
    const fill = await vs.waitLog(new RegExp(`${h.esc(tag)} native decode from [\\d.]+ s: 1920x1080`), { from: m, timeout: 30000 }).catch(() => null);
    if (!fill) problems.push(`Fill did not grow the frames to 1920x1080 (sizes ${JSON.stringify(sizes())})`);
    key('z'); // Stretch: the same picture height, the whole area
    m = vs.mark();
    key('z'); // 100 %
    const actual = await vs.waitLog(new RegExp(`${h.esc(tag)} native decode from [\\d.]+ s: 3840x2160`), { from: m, timeout: 30000 }).catch(() => null);
    if (!actual) problems.push(`100 % did not grow the frames to 3840x2160 (sizes ${JSON.stringify(sizes())})`);
    m = vs.mark();
    key('z'); // Fit: smaller frames wait for the next seek
    const back = await vs.waitLog(new RegExp(`${h.esc(tag)} native: picture \\d+x\\d+: frames 3840x2160 -> ${fit} at the next seek`), { from: m, timeout: 8000 }).catch(() => null);
    if (!back) problems.push('back to Fit was not noted for the next seek');
    const errs = vs.lines.slice(from).filter((l) => l.includes(tag) && /(error:|unhandled rejection)/.test(l));
    if (errs.length) problems.push(`errors: ${errs.slice(0, 2).join(' | ')}`);
    await h.closeClip(vs);
    return [{ name: `native-frames/${file}`, ok: problems.length === 0, problems, sizes: sizes() }];
  },
}];
