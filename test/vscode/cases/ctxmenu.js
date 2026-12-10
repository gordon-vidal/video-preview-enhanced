'use strict';
// The right-click menu in a real VS Code (ui/src/features/StageContextMenu.svelte): an HTML menu in the page,
// so it can be opened and clicked on the hidden desktop. The test hook opens it (ctxOpen, at a point) and picks an
// item by its label (ctxPick: a click on the item's button); the page state reports what the open menu shows.
const path = require('path');

const CLIP = 'h264_aac_anim_1080p.mp4';
const kv = (line) => Object.fromEntries([...line.matchAll(/(\w+)=(\S+)/g)].map((m) => [m[1], m[2]]));

module.exports = {
  name: 'ctxmenu',
  async run(vs, h) {
    const out = [];
    const t = (name) => {
      const r = { name, ok: true, problems: [] };
      out.push(r);
      return (cond, msg) => { if (!cond) { r.ok = false; r.problems.push(msg); } };
    };
    const tag = CLIP.replace(/\./g, '\\.');
    const from0 = await h.openClip(vs, path.join(h.MEDIA, CLIP));
    await vs.waitLog(new RegExp(`\\[${tag}\\] webview: first frame shown`), { from: from0, timeout: 45000, what: 'first frame' });
    const act = (o) => vs.send({ name: CLIP, ...o });
    const report = async () => {
      const from = vs.mark();
      act({ action: 'modesReport', delay: 400 });
      return kv(await vs.waitLog(/webview: modes report /, { from, timeout: 10000 }));
    };
    const state = async () => {
      const from = vs.mark();
      act({ action: 'state', id: 'ctx2' });
      const line = await vs.waitLog(/webview: state {/, { from, timeout: 10000 });
      return JSON.parse(/webview: state ({.*})/.exec(line)[1]);
    };
    // Polls read() until pred(value) holds (bounded); returns the last value either way so the assertion below names the miss.
    const until = async (read, pred, timeout = 6000) => {
      const t0 = Date.now();
      let v = await read();
      while (!pred(v) && Date.now() - t0 < timeout) { await h.sleep(100); v = await read(); }
      return v;
    };
    const menuOf = async () => (await until(state, (x) => !!x.ctxMenu)).ctxMenu;
    const item = (m, label) => m && m.items.find((i) => i.label === label);
    // Opens the menu the way a right-click does (at 60,60), clicks one item.
    const run = async (label) => {
      act({ action: 'ctxOpen', x: 60, y: 60 });
      const st = await until(state, (x) => !!item(x.ctxMenu, label));
      if (!item(st.ctxMenu, label)) throw new Error(`menu item ${label} not offered: ${JSON.stringify(st.ctxMenu)}`);
      act({ action: 'ctxPick', label });
    };
    act({ action: 'pause' });
    await until(report, (r) => r.playing === 'false');

    // What the menu shows: items, shortcuts on the right, separators between groups
    let ok = t('menu/items');
    act({ action: 'ctxOpen', x: 60, y: 60 });
    let m = await menuOf();
    const labels = m.items.map((i) => i.label).join();
    ok(/^Play,(Loop playback|Loop: On),Copy frame,Save frame as PNG…,Copy timestamp,Set A mark,Set B mark,Start Compare,(Show Tools & Folder|Hide sidebar),Player settings,Keyboard shortcuts$/.test(labels), `items: ${labels}`);
    ok(m.label === 'Player context menu', `menu name: ${m.label}`);
    ok(m.seps === 4, `separators: ${m.seps}`);
    ok(item(m, 'Play').key === 'Space' && item(m, 'Copy timestamp').key === 'T' && item(m, 'Set A mark').key === 'A', 'shortcuts on Play / Copy timestamp / Set A mark');
    ok(item(m, 'Player settings').key === '', 'Player settings has no shortcut');
    ok(m.left >= 0 && m.top >= 0 && m.left + m.width <= 4096, `placed: ${m.left},${m.top}`);
    // A click in the far corner keeps the menu inside the page
    act({ action: 'ctxOpen', x: 99999, y: 99999 });
    let st = await until(state, (x) => x.ctxMenu && x.ctxMenu.left > 60);
    ok(st.ctxMenu.left + st.ctxMenu.width <= st.viewport.w + 1 && st.ctxMenu.top + st.ctxMenu.height <= st.viewport.h + 1,
      `clamped: ${JSON.stringify([st.ctxMenu.left, st.ctxMenu.top, st.ctxMenu.width, st.ctxMenu.height, st.viewport.w, st.viewport.h])}`);
    // Escape closes it
    act({ action: 'ctxClose' });
    st = await until(state, (x) => !x.ctxMenu);
    ok(!st.ctxMenu, 'Escape did not close the menu');

    ok = t('commands/transport');
    await run('Play');
    ok((await until(report, (r) => r.playing === 'true')).playing === 'true', 'Play did not play');
    act({ action: 'ctxOpen', x: 60, y: 60 });
    m = await menuOf();
    ok(m.items[0].label === 'Pause', `while playing the first item is ${m.items[0].label}`);
    act({ action: 'ctxPick', label: 'Pause' });
    ok((await until(report, (r) => r.playing === 'false')).playing === 'false', 'Pause did not pause');
    act({ action: 'ctxOpen', x: 60, y: 60 });
    m = await menuOf();
    const loop0 = !!item(m, 'Loop: On');
    act({ action: 'ctxPick', label: loop0 ? 'Loop: On' : 'Loop playback' });
    act({ action: 'ctxOpen', x: 60, y: 60 });
    m = (await until(state, (x) => !!item(x.ctxMenu, loop0 ? 'Loop playback' : 'Loop: On'))).ctxMenu;
    ok(!!item(m, loop0 ? 'Loop playback' : 'Loop: On'), `loop did not flip (${loop0}): ${m && m.items.map((i) => i.label)}`);
    act({ action: 'ctxPick', label: loop0 ? 'Loop playback' : 'Loop: On' }); // back

    // Keyboard shortcuts and Player settings open the player's own sheet and panel.
    ok = t('commands/help');
    await run('Keyboard shortcuts');
    st = await until(state, (x) => !!x.sheet && /Playback/.test(x.sheet));
    ok(!!st.sheet && /Playback/.test(st.sheet), `keys: sheet ${String(st.sheet).slice(0, 60)}`);
    act({ action: 'panel' });
    await until(state, (x) => !x.sheet);
    await run('Player settings');
    st = await until(state, (x) => !x.sheet && x.panel && x.panel.view === 'settings');
    ok(!st.sheet && st.panel && st.panel.view === 'settings', `Player settings: panel ${JSON.stringify(st.panel && st.panel.view)}, sheet ${!!st.sheet}`);
    act({ action: 'panel' });

    ok = t('commands/ab-loop');
    act({ action: 'ctxOpen', x: 60, y: 60 });
    m = await menuOf();
    ok(!item(m, 'Clear A–B range'), 'Clear A–B range offered with nothing set');
    act({ action: 'ctxClose' });
    act({ action: 'seek', t: 0.5 });
    await until(state, (x) => Math.abs(x.t - 0.5) < 0.1);
    await run('Set A mark');
    st = await until(state, (x) => !x.abMarks.hidden);
    ok(!st.abMarks.hidden, `after Set A mark the marks show: ${JSON.stringify(st.abMarks)}`);
    act({ action: 'ctxOpen', x: 60, y: 60 });
    m = await menuOf();
    ok(!!item(m, 'Clear A–B range'), 'Clear A–B range not offered once A is set');
    act({ action: 'ctxClose' });
    await run('Set A mark'); // again: sets it again (the menu sets, the A key toggles)
    await h.sleep(400); // a negative window: nothing may clear it
    ok(!(await state()).abMarks.hidden, 'Set A mark twice cleared it');
    act({ action: 'seek', t: 1.2 });
    await until(state, (x) => Math.abs(x.t - 1.2) < 0.1);
    await run('Set B mark');
    st = await until(state, (x) => !x.abMarks.hidden && x.abRange);
    ok(!st.abMarks.hidden && !!st.abRange, `after Set B mark: marks ${JSON.stringify(st.abMarks)}, range ${JSON.stringify(st.abRange)}`);
    await run('Clear A–B range');
    st = await until(state, (x) => x.abMarks.hidden);
    ok(st.abMarks.hidden, 'Clear A–B range did not clear');

    ok = t('commands/frame');
    act({ action: 'seek', t: 1.0 });
    await until(state, (x) => Math.abs(x.t - 1.0) < 0.1);
    await run('Copy timestamp');
    st = await until(state, (x) => /Timestamp copied/.test(x.toast));
    ok(/Timestamp copied/.test(st.toast), `copy timestamp toast: ${st.toast}`);

    return out;
  },
};
