'use strict';
// The player's bar and panels in a real VS Code: names, roles and states of the bar's controls, the seek bar's
// time as aria-valuetext, the polite live region, a click on the picture closing a panel, Settings and the speed
// popover toggling, keyboard focus in Settings and the shortcuts sheet, loading a subtitle file, speed step and
// clamp, jump sizes (from the settings), and the Media info facts for a WebAssembly and a native file.
// Read through the VPE_LOG test hook: the `a11y` and `state` probes (media/debug-probe.js) and compare's
// `compare a11y` line (media/compare-debug.js).
const fs = require('fs');
const os = require('os');
const path = require('path');
const lib = require('../lib');

const CLIP = 'h264_aac_anim_1080p.mp4';
const CLIP_B = 'hevc_8_1080p.mp4';

/** The centre of the picture, for synthetic clicks. */


async function jumpChecks(P, ok, want) {
  const at = async (t) => { P.seek(t); return (await P.waitState((s) => Math.abs(s.t - t) < 0.06, { timeout: 8000, what: `seek ${t}` })).t; };
  const after = async (key, o, what) => {
    const s0 = await P.state();
    P.key(key, o);
    const s1 = await P.waitState((s) => Math.abs(s.t - s0.t) > 1e-3, { timeout: 8000, what });
    await lib.sleep(300);
    const s2 = await P.state();
    return { dt: s2.t - s0.t, df: s2.frame - s0.frame };
  };
  const fps = (await P.state()).fps || 30;
  for (const [key, o, size, name] of [['ArrowRight', {}, want.arrow, '→'], ['ArrowLeft', {}, want.arrow, '←'], ['ArrowRight', { shift: true }, want.shift, 'Shift+→'], ['ArrowLeft', { ctrl: true }, want.ctrl, 'Ctrl+←']]) {
    const dir = /Left/.test(key) ? -1 : 1;
    await at(dir > 0 ? 4 : 16); // 20 s clip: room for 10 s either way
    const r = await after(key, o, name);
    if (size === 'frame') ok(r.df === dir, `${name}: ${r.df} frames (${r.dt.toFixed(3)} s), expected one frame`);
    else ok(Math.abs(r.dt - dir * size) < 1.5 / fps + 0.02, `${name}: ${r.dt.toFixed(3)} s, expected ${dir * size} s`);
  }
}

module.exports = [{
  name: 'ui',
  settings: { 'videoPreviewEnhanced.autoplay': false },
  async run(vs, h) {
    const R = lib.recorder();
    const P = await lib.open(vs, h, path.join(h.MEDIA, CLIP));
    const a11y = (extra = {}) => P.ask('a11y', extra);
    const settle = (ms = 400) => h.sleep(ms);
    const click = (target, extra = {}) => P.ask('click', { target, ...extra });
    P.pause();
    await settle(600);

    await R.run('a11y/names', async (ok) => {
      const s = await a11y();
      const c = s.controls;
      ok(s.unnamed.length === 0, `buttons without a name in words: ${JSON.stringify(s.unnamed)}`);
      const want = { play: 'Play', prev: 'Previous frame', next: 'Next frame', full: 'Fullscreen', cog: 'Settings', seek: 'Seek', stage: 'Video', volume: 'Volume level', rate: 'Playback speed' };
      for (const [k, v] of Object.entries(want)) ok(c[k] && c[k]['aria-label'] === v, `${k}: aria-label ${JSON.stringify(c[k] && c[k]['aria-label'])}, expected ${v}`);
      ok(c.mute && /^(Mute|Unmute)$/.test(c.mute['aria-label']) && /^(true|false)$/.test(c.mute['aria-pressed']), `mute: ${JSON.stringify(c.mute)}`);
      ok(c.time && /^Time display/.test(c.time['aria-label']), `time: ${JSON.stringify(c.time)}`);
      ok(c.cog['aria-pressed'] === 'false' && c.rate['aria-expanded'] === 'false', `closed: cog ${JSON.stringify(c.cog)}, rate ${JSON.stringify(c.rate)}`);
      ok(/^\d+:\d\d\.\d+ of \d+:\d\d\.\d+$/.test(c.seek['aria-valuetext'] || ''), `seek aria-valuetext ${JSON.stringify(c.seek['aria-valuetext'])}`);
      ok(s.live && s.live.role === 'status' && s.live.polite === 'polite', `live region ${JSON.stringify(s.live)}`);
    });

    await R.run('a11y/states-and-live', async (ok) => {
      let s = await a11y();
      const loop0 = s.loop;
      P.key('r');
      await settle();
      s = await a11y();
      ok(s.loop === !loop0, `R: loop ${s.loop}`);
      ok(s.live.text === (s.loop ? 'Loop on' : 'Loop off'), `R: the live region says ${JSON.stringify(s.live.text)}`);
      P.key('r');
      await settle();
      const muted0 = (await a11y()).muted;
      P.key('m');
      await settle();
      s = await a11y();
      ok(s.muted === !muted0 && s.controls.mute['aria-pressed'] === String(!muted0) && s.controls.mute['aria-label'] === (s.muted ? 'Unmute' : 'Mute'), `M: muted ${muted0} -> ${s.muted}, ${JSON.stringify(s.controls.mute)}`);
      P.key('m');
      await settle();
      P.play();
      await settle(600);
      s = await a11y();
      ok(s.playing && s.controls.play['aria-label'] === 'Pause', `playing: play button label ${s.controls.play['aria-label']}`);
      P.pause();
      await settle(600);
      s = await a11y();
      ok(!s.playing && s.controls.play['aria-label'] === 'Play', `paused: play button label ${s.controls.play['aria-label']}`);
    });

    await R.run('keys/focused-controls', async (ok) => {
      // A synthetic keydown has no default action: this checks that the page leaves Space on a focused button alone.
      let s = await a11y({ focus: '#mute' });
      ok(/^(Mute|Unmute|Enable sound)$/.test(s.active) && s.focusVisible, `focus is on ${s.active} (focus-visible ${s.focusVisible})`);
      ok(s.outline && !/^none/.test(s.outline) && !/ 0px$/.test(s.outline), `no focus outline on the mute button (${s.outline})`);
      P.key(' ', { target: ':focus' });
      await settle(600);
      s = await a11y();
      ok(!s.playing, `Space on the keyboard-focused mute button started playback`);
      P.key(' ');
      await settle(600);
      s = await a11y();
      ok(s.playing, 'Space on the page did not start playback');
      P.pause();
      await settle(400);
    });

    await R.run('panels/toggle', async (ok) => {
      await click('cog');
      let s = await P.waitState((q) => !!q.panel, { what: 'Settings open' });
      ok(s.panel.view === 'settings' && s.panel.label === 'Player settings' && s.bar.settingsPressed === 'true', `cog: panel ${JSON.stringify(s.panel.view)}, pressed ${s.bar.settingsPressed}`);
      const labels = s.panel.rows.map((r) => r.label);
      for (const want of ['Fit', 'Fill', 'Stretch', 'Actual', 'Zoom in', 'Zoom out', 'Close']) ok(labels.includes(want), `Settings has no ${want}: ${JSON.stringify(labels)}`);
      for (const want of ['On end', 'Picture', 'Zoom', 'Play when opened']) ok(s.panel.text.includes(want), `Settings has no ${want} row: ${s.panel.text}`);
      await click('cog');
      s = await P.waitState((q) => !q.panel, { what: 'Settings closed' });
      ok(s.bar.settingsPressed === 'false', `cog again: pressed ${s.bar.settingsPressed}`);
      await click('rate');
      s = await P.waitState((q) => !!q.panel, { what: 'the speed popover open' });
      ok(s.panel.popover && s.panel.label === 'Playback speed' && s.bar.rateExpanded === 'true', `speed: ${JSON.stringify(s.panel.label)}, expanded ${s.bar.rateExpanded}`);
      await click('rate');
      s = await P.waitState((q) => !q.panel, { what: 'the speed popover closed' });
      ok(s.bar.rateExpanded === 'false', `speed again: expanded ${s.bar.rateExpanded}`);
      // A click on the picture closes the open panel and does not play.
      await click('cog');
      await P.waitState((q) => !!q.panel, { what: 'Settings open again' });
      P.act({ action: 'stageClick' });
      s = await P.waitState((q) => !q.panel, { what: 'a click on the picture closing Settings' });
      ok(!s.playing, 'the click that closed Settings started playback');
    });

    await R.run('panels/keyboard', async (ok) => {
      await click('cog');
      await P.waitState((q) => !!q.panel, { what: 'Settings open' });
      let s = await a11y();
      ok(s.panel.view === 'settings' && s.activeRole === 'dialog' && s.active === 'Player settings', `focus in the open panel: ${s.active} (${s.activeRole})`);
      P.key('Escape', { target: ':focus' });
      await settle(300);
      s = await a11y();
      ok(s.panel.hidden && !s.playing, `Escape: panel hidden=${s.panel.hidden}, playing ${s.playing}`);
      // The shortcuts sheet: ? opens it (a modal dialog), Escape closes it.
      P.key('?');
      await settle(400);
      s = await a11y();
      ok(!s.sheet.hidden && s.sheet.dialog && s.sheet.dialog.modal === 'true' && s.sheet.dialog.label === 'Keyboard shortcuts', `sheet: ${JSON.stringify(s.sheet)}`);
      for (const g of ['Playback', 'Frame & A–B', 'View & Tools']) ok(s.sheet.dialog && s.sheet.dialog.groups.includes(g), `sheet group ${g} missing: ${JSON.stringify(s.sheet.dialog && s.sheet.dialog.groups)}`);
      P.key('Escape', { target: ':focus' });
      await settle(300);
      s = await a11y();
      ok(s.sheet.hidden, `Escape: sheet hidden=${s.sheet.hidden}`);
    });

    await R.run('cc/load-subtitles', async (ok) => {
      await click('tracks');
      let s = await P.waitState((q) => q.panel && q.panel.label === 'Subtitles', { what: 'the Subtitles popover' });
      ok(/No subtitle tracks in this video/.test(s.panel.text), `without subtitles: ${JSON.stringify(s.panel.text)}`);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-ui-subtitles-'));
      const file = path.join(dir, 'loaded.srt');
      try {
        fs.writeFileSync(file, '1\n00:00:00,000 --> 00:00:02,000\nLoaded from the bar\n');
        const mark = vs.mark();
        vs.send({ name: CLIP, pickSubtitles: [file] });
        await vs.waitLog(/debug subtitles picker ready/, { from: mark, timeout: 10000 });
        await P.ask('click', { sel: '[data-popover-content] button', text: 'Load subtitle file…' });
        if (!(await P.state()).panel) await click('tracks');
        s = await P.waitState((q) => q.tracksMenu.items.some((x) => /loaded/.test(x)), { what: 'the loaded track in the Subtitles popover' });
        ok(s.tracksMenu.items.some((x) => /^\*.*loaded/.test(x)), `the loaded track is on: ${JSON.stringify(s.tracksMenu.items)}`);
        await P.ask('click', { sel: '[data-popover-content] [role="radio"]', text: 'Off' });
        if (!(await P.state()).panel) await click('tracks');
        s = await P.waitState((q) => q.tracksMenu.items.includes('*Off'), { what: 'Off disables the loaded track' });
        ok(s.tracksMenu.items.includes('*Off'), `Off: ${JSON.stringify(s.tracksMenu.items)}`);
        await click('tracks');
        await P.waitState((q) => !q.panel, { what: 'the Subtitles popover closed' });
      } finally {
        fs.rmSync(file, { force: true });
        fs.rmdirSync(dir);
      }
    });

    await R.run('speed/step-and-clamp', async (ok) => {
      const rateNow = async () => (await P.report()).rate;
      P.rate(1);
      await settle(300);
      P.key('>');
      await settle(300);
      ok(Math.abs(await rateNow() - 1.05) < 1e-6, 'Shift+> is not +0.05');
      P.key('<'); P.key('<');
      await settle(300);
      ok(Math.abs(await rateNow() - 0.95) < 1e-6, 'Shift+< twice is not 0.95');
      let s = await P.state();
      ok(s.bar.rate === '0.95×', `bar speed label ${s.bar.rate}`);
      P.rate(3.95);
      await settle(200);
      P.key('>'); P.key('>'); P.key('>');
      await settle(300);
      ok(await rateNow() === 4, 'speed is not clamped to 4×');
      P.rate(0.3);
      await settle(200);
      P.key('<'); P.key('<'); P.key('<');
      await settle(300);
      ok(await rateNow() === 0.25, 'speed is not clamped to 0.25×');
      // Wheel over the speed button: +0.25 per notch up; Shift+wheel: +0.05.
      P.act({ action: 'dom', ev: 'wheel', target: 'rate', deltaY: -100 });
      await settle(300);
      ok(await rateNow() === 0.5, 'wheel up over the speed button is not +0.25 (0.5×)');
      s = await P.state();
      ok(s.bar.rateReset === true, 'the reset badge is not shown at 0.5×');
      P.act({ action: 'dom', ev: 'wheel', target: 'rate', deltaY: -100, shift: true });
      await settle(300);
      ok(Math.abs(await rateNow() - 0.55) < 1e-6, 'Shift+wheel up over the speed button is not +0.05');
      await click('rateReset');
      await settle(300);
      s = await P.state();
      ok(await rateNow() === 1 && s.bar.rateReset === false, 'the reset badge did not go back to 1× and hide');
      P.rate(0.25);
      await settle(200);
      await click('rate');
      s = await P.waitState((q) => q.panel && q.panel.label === 'Playback speed', { what: 'the speed popover' });
      ok(JSON.stringify(s.panel.slider) === '["5","80"]', `speed slider (twentieths) ${JSON.stringify(s.panel.slider)}`);
      ok(['0.5×', '1×', '1.5×', '2×'].every((l) => s.panel.rows.some((r) => r.label === l)), `preset chips: ${JSON.stringify(s.panel.rows.map((r) => r.label))}`);
      await P.ask('click', { sel: '[data-popover-content] button', text: '2×' });
      await settle(300);
      ok(await rateNow() === 2, 'the 2× preset did not set 2×');
      await P.ask('click', { sel: '[data-popover-content] button[aria-label="Slower"]' });
      await settle(300);
      ok(Math.abs(await rateNow() - 1.95) < 1e-6, '− in the speed popover is not −0.05');
      await click('rate');
      P.rate(1);
      await settle(300);
    });

    await R.run('drag/seek-and-volume-wheel', async (ok) => {
      // The seek bar follows the pointer's x while pressed, wherever y is; release lands there.
      P.pause();
      let s = await P.state();
      const [sx, sy, sw, sh] = s.seekRect;
      P.act({ action: 'dom', ev: 'pointerdown', target: 'seek', x: sx + sw * 0.2, y: sy + sh / 2 });
      await settle(200);
      P.act({ action: 'dom', ev: 'pointermove', target: 'seek', x: sx + sw * 0.75, y: sy - 250 });
      await settle(300);
      s = await P.state();
      const want = Math.round(0.75 * s.seekMax);
      ok(s.drag.seek && Math.abs(s.seekValue - want) <= 1, `seek dragged above the bar: value ${s.seekValue}, expected ~${want} (dragging ${s.drag.seek})`);
      P.act({ action: 'dom', ev: 'pointerup', target: 'seek', x: sx + sw * 0.75, y: sy - 250 });
      s = await P.waitState((q) => !q.drag.seek && Math.abs(q.frame - want) <= 1, { timeout: 8000, what: `seek lands near frame ${want}` });
      ok(Math.abs(s.frame - want) <= 1, `after release: frame ${s.frame}, expected ~${want}`);
      // Wheel over the volume: +5 %.
      const v1 = s.volume;
      P.act({ action: 'dom', ev: 'wheel', target: 'volume', deltaY: -100 });
      await settle(200);
      ok(Math.abs((await P.state()).volume - Math.min(1, v1 + 0.05)) < 1e-6, 'wheel up over the volume is not +5 %');
      P.act({ action: 'dom', ev: 'wheel', target: 'volume', deltaY: 100 });
    });

    await R.run('time/formats', async (ok) => {
      P.pause();
      P.seek(1);
      await settle(800);
      let s = await P.state();
      ok(/^\d+:\d\d\.\d{2,3} \/ \d+:\d\d\.\d{2,3}$/.test(s.timeText), `time: ${s.timeText}`);
      P.play();
      await settle(500);
      s = await P.state();
      ok(/^\d+:\d\d\.\d{2,3} \/ \d+:\d\d\.\d{2,3}$/.test(s.timeText), `time while playing has the same detail: ${s.timeText}`);
      P.pause();
      await settle(300);
      await click('time');
      await settle(300);
      s = await P.state();
      ok(/^\d\d:\d\d:\d\d[:;]\d\d \/ \d\d:\d\d:\d\d[:;]\d\d$/.test(s.timeText), `timecode: ${s.timeText}`);
      await click('time');
      await settle(300);
      s = await P.state();
      ok(new RegExp(`^f${s.frame} / \\d+$`).test(s.timeText), `frame number: ${s.timeText} (frame ${s.frame})`);
      await click('time');
      await settle(200);
    });

    await R.run('info/media-facts', async (ok) => { // H.264 here is the GPU path: the WebAssembly file is in ui_info
      P.key('i');
      const s = await P.waitState((q) => q.info && q.info.facts.length > 0, { what: 'Media info in the sidebar' });
      const f = Object.fromEntries(s.info.facts);
      ok(/^1920 × 1080 \(1080p\), \d/.test(f.Picture || ''), `Picture: ${f.Picture}`);
      ok(/^H\.264 \(AVC\)/.test(f.Video || '') && /^AAC/.test(f.Sound || '') && /GPU/.test(f['Played by'] || ''), `facts: ${JSON.stringify(f)}`);
      ok(s.info.text.includes(CLIP), `the file name: ${s.info.text.slice(0, 80)}`);
      await P.checkTelemetry(ok, 'ui playback continuity');
      P.key('i');
    });
    await P.close();

    await R.run('compare', async (ok) => {
      const from1 = vs.mark();
      vs.send({ compareFiles: [path.join(h.MEDIA, CLIP), path.join(h.MEDIA, CLIP_B)] });
      await vs.waitLog(/\[compare [^\]]*\] opened/, { from: from1, timeout: 30000, what: 'compare opened' });
      const ask = async (o = {}) => {
        const from = vs.mark();
        vs.send({ compare: true, action: 'a11y', ...o });
        const line = await vs.waitLog(/webview: compare a11y \{/, { from, timeout: 10000 });
        return lib.probeReply(line, 'compare a11y');
      };
      let s = null;
      for (let i = 0; i < 40; i++) {
        s = await ask();
        if (s.ready && s.controls.seek && s.controls.seek.valuetext) break;
        await h.sleep(1000);
      }
      const c = s.controls;
      ok(s.ready, 'compare did not finish opening its tiles');
      ok(s.unnamed.length === 0, `buttons without a name in words: ${JSON.stringify(s.unnamed)}`);
      ok(/^\d+:\d\d\.\d+ of \d+:\d\d\.\d+$/.test(c.seek.valuetext || ''), `seek aria-valuetext ${JSON.stringify(c.seek.valuetext)}`);
      ok(c.mute && /^(true|false)$/.test(c.mute.pressed || ''), `mute: aria-pressed ${c.mute && c.mute.pressed}`);
      ok(c.cmpBtn && c.cmpBtn.label === 'Compare options', `the Compare chip ${JSON.stringify(c.cmpBtn)}`);
      ok(/^(Play|Pause)$/.test(c.play.label || ''), `play label ${c.play.label}`);
      const loop0 = s.loop;
      const announcement = loop0 ? 'Loop off' : 'Loop on';
      vs.send({ compare: true, action: 'key', key: 'r' });
      for (const end = Date.now() + 5000; Date.now() < end;) {
        s = await ask();
        if (s.loop === !loop0 && s.live === announcement) break;
        await h.sleep(100);
      }
      ok(s.loop === !loop0 && s.live === announcement, `R: loop ${loop0} -> ${s.loop}, live ${JSON.stringify(s.live)}`);
      vs.send({ compare: true, action: 'key', key: 'r' });
      await h.sleep(300);
      await h.closeClip(vs);
    });
    return R.out;
  },
}, {
  // Jump sizes: the defaults and values from the settings (VS Code's Settings only: the player's ⚙ has no page for them).
  name: 'ui_jumps',
  settings: { 'videoPreviewEnhanced.autoplay': false },
  async run(vs, h) {
    const R = lib.recorder();
    const P = await lib.open(vs, h, lib.clip('long_20s.mp4'));
    try {
      await R.run('defaults', async (ok) => jumpChecks(P, ok, { arrow: 5, shift: 1, ctrl: 'frame' }));
    } finally { await P.close(); }
    return R.out;
  },
}, {
  name: 'ui_jumps_settings',
  settings: { 'videoPreviewEnhanced.autoplay': false, 'videoPreviewEnhanced.jump.arrow': 'frame', 'videoPreviewEnhanced.jump.shift': 5, 'videoPreviewEnhanced.jump.ctrl': 1 },
  async run(vs, h) {
    const R = lib.recorder();
    const P = await lib.open(vs, h, lib.clip('long_20s.mp4'));
    try {
      await R.run('from-settings', async (ok) => {
        await jumpChecks(P, ok, { arrow: 'frame', shift: 5, ctrl: 1 });
      });
    } finally { await P.close(); }
    return R.out;
  },
}, {
  // "About this video": a WebAssembly file and, with ffmpeg, the same file through native ffmpeg.
  name: 'ui_info',
  settings: { 'videoPreviewEnhanced.autoplay': false },
  async run(vs, h) {
    const R = lib.recorder();
    await R.run('wasm', async (ok) => {
      const P = await lib.open(vs, h, path.join(h.MEDIA, CLIP_B));
      try {
        await P.waitFirstFrame();
        P.key('i');
        const s = await P.waitState((q) => q.info && q.info.facts.length > 0, { what: 'Media info in the sidebar' });
        const f = Object.fromEntries(s.info.facts);
        ok(f.Picture && f.Picture.startsWith('1920 × 1080 (1080p)'), `Picture: ${f.Picture}`);
        ok(f.Quality === 'standard range (SDR), 8-bit colour', `Quality: ${f.Quality}`);
        ok(/^HEVC \(H\.265\), about [\d.]+ [Mk]b\/s/.test(f.Video || ''), `Video: ${f.Video}`);
        ok(/built-in decoder \(WebAssembly/.test(f['Played by'] || ''), `Played by: ${f['Played by']}`);
        ok(/^(1 audio|no sound) · no subtitles$/.test(f.Tracks || ''), `Tracks: ${f.Tracks}`);
        ok(new RegExp(`${CLIP_B.replace('.', '\\.')}\\s*[\\d.]+ [KM]B · \\d+ s`).test(s.info.text), `name and size: ${s.info.text.slice(0, 80)}`);
      } finally { await P.close(); }
    });
    return R.out;
  },
}, {
  name: 'ui_info_native',
  settings: { 'videoPreviewEnhanced.autoplay': false },
  ffmpeg: true,
  async run(vs, h) {
    const R = lib.recorder();
    if (!h.ffmpeg) return [{ name: 'skipped', ok: true, skipped: 'no ffmpeg', problems: [] }];
    await R.run('native', async (ok) => {
      const P = await lib.open(vs, h, path.join(h.MEDIA, 'hevc_10_1080p.mp4'));
      try {
        await P.waitFirstFrame();
        P.key('i');
        const s = await P.waitState((q) => q.info && q.info.facts.length > 0, { what: 'Media info in the sidebar' });
        const f = Object.fromEntries(s.info.facts);
        ok(f.Picture && f.Picture.startsWith('1920 × 1080 (1080p)'), `Picture: ${f.Picture}`);
        ok(/10-bit colour$/.test(f.Quality || ''), `Quality: ${f.Quality}`);
        ok(/^HEVC \(H\.265\), about [\d.]+ [Mk]b\/s/.test(f.Video || ''), `Video: ${f.Video}`);
        ok(/through ffmpeg|ffmpeg, on the processor/.test(f['Played by'] || ''), `Played by: ${f['Played by']}`);
      } finally { await P.close(); }
    });
    return R.out;
  },
}];
