// @ts-check
'use strict';
/* exported VpeControls */
const VpeControls = (() => {
  const PIC = typeof VpePicture !== 'undefined' ? VpePicture : require('./picture');
  const SVG = (body, o = {}) => `<svg width="${o.size || 18}" height="${o.size || 18}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${o.sw || 1.6}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  const ICON = {
    speed: SVG('<circle cx="12" cy="13" r="8"></circle><path d="M12 13l4-4M12 3v2"></path>'),
    loop: SVG('<path d="M17 2l3 3-3 3M3 11V9a4 4 0 0 1 4-4h13M7 22l-3-3 3-3M21 13v2a4 4 0 0 1-4 4H4"></path>'),
    subs: SVG('<rect x="3" y="5" width="18" height="14" rx="2"></rect><path d="M10.5 10h-2A1.5 1.5 0 0 0 7 11.5v1A1.5 1.5 0 0 0 8.5 14h2M17 10h-2a1.5 1.5 0 0 0-1.5 1.5v1A1.5 1.5 0 0 0 15 14h2"></path>'),
    audio: SVG('<path d="M4 9h4l5-4v14l-5-4H4z"></path><path d="M16.5 8.5a5 5 0 0 1 0 7"></path>'),
    camera: SVG('<rect x="3" y="7" width="18" height="13" rx="2"></rect><circle cx="12" cy="13.5" r="3.5"></circle><path d="M8 7l1.5-3h5L16 7"></path>'),
    keys: SVG('<rect x="2.5" y="6" width="19" height="12" rx="2"></rect><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"></path>'),
    chev: SVG('<path d="M9 6l6 6-6 6"></path>', { size: 16, sw: 1.8 }),
    back: SVG('<path d="M15 6l-6 6 6 6"></path>', { size: 16, sw: 1.8 }),
    close: SVG('<path d="M6 6l12 12M18 6L6 18"></path>', { size: 16, sw: 2 }),
    gear: SVG('<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"></path><circle cx="16" cy="6" r="2"></circle><circle cx="10" cy="12" r="2"></circle><circle cx="18" cy="18" r="2"></circle>'),
    external: SVG('<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"></path>', { size: 16, sw: 1.8 }),
    globe: SVG('<circle cx="12" cy="12" r="9"></circle><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"></path>'),
    inspect: SVG('<circle cx="11" cy="11" r="6.5"></circle><path d="M16 16l4.5 4.5M11 8v6M8 11h6"></path>'),
    picture: SVG('<rect x="3" y="5" width="18" height="14" rx="1.5"></rect><rect x="8" y="9" width="8" height="6" rx="0.8"></rect>'),
    quality: SVG('<rect x="3" y="5" width="18" height="14" rx="2"></rect><path d="M7 15v-3M11 15V9M15 15v-5M19 15V8" stroke-width="1.4"></path>'),
  };
  /** media/ui/playerText.ts: media/dist/webview-ui.js loads after this file, so read it when a panel is built. */
  const PEEK_MS = 1500, FADE_MS = 200;
  const text = () => /** @type {any} */ (globalThis).VpeWebviewUi || require('./dist/webview-ui');

  /**
   * @param {{
   *   panel: HTMLElement, sheet: HTMLElement, bar: HTMLElement,
   *   buttons: { cog: HTMLElement, info: HTMLElement, rate: HTMLElement, tracks: HTMLElement, keys: HTMLElement, remoteLive?: HTMLElement },
   *   get: () => any, act: Record<string, (...a: any[]) => void>, signal?: AbortSignal,
   * }} env
   */
  function create(env) {
    const { panel, sheet, bar, buttons, onShow, onHide } = env;
    const { speedText, SPEED_STEP, SPEED_MIN, SPEED_MAX, PANEL_SPEEDS, clampRate, qualityLabel, qualityRows, STEP_SIZES, stepName,
      resolutionChoices, keyGroups } = text();
    const life = { signal: env.signal };
    /** @type {null|'main'|'autoplay'|'speed'|'ab'|'inspect'|'picture'|'transcode'|'subs'|'audio'|'quality'|'info'|'step'} */
    let view = null;
    /** @type {HTMLElement|null} */
    let opener = null;
    /** @type {HTMLElement|null} */
    let sheetOpener = null;
    let speedDrag = null;

    const el = (tag, cls, text) => {
      const e = document.createElement(tag);
      if (cls) e.className = cls;
      if (text !== undefined) e.textContent = text;
      return e;
    };
    const kbd = (t) => el('kbd', '', t);
    const btn = (cls, label, onClick, o = {}) => {
      const b = el('button', cls);
      b.type = 'button';
      if (o.icon) b.insertAdjacentHTML('beforeend', o.icon);
      if (label !== null) b.appendChild(el('span', 'grow', label));
      if (o.value !== undefined) b.appendChild(el('span', 'val', o.value));
      if (o.kbd) { const k = kbd(o.kbd); k.setAttribute('aria-hidden', 'true'); b.appendChild(k); b.setAttribute('aria-keyshortcuts', o.kbd.replace('Ctrl', 'Control')); }
      if (o.chev) b.insertAdjacentHTML('beforeend', ICON.chev);
      if (o.aria) for (const [k, v] of Object.entries(o.aria)) b.setAttribute(k, v);
      b.dataset.nav = '1';
      b.addEventListener('click', (e) => { e.stopPropagation(); onClick(e); });
      return b;
    };
    const head = (title, to = 'main') => btn('row head', title, () => show(to), { icon: ICON.back, aria: { 'aria-label': `Back from ${title}` } });
    /**
     * @param {{ name: string, value: string, minus: () => void, plus: () => void, reset?: () => void, showName?: boolean, down?: string, up?: string }} o
     */
    const stepper = (o) => {
      const r = el('div', 'jrow');
      r.setAttribute('role', 'group');
      r.setAttribute('aria-label', o.name);
      if (o.showName !== false) {
        const n = el('span', 'grow', o.name);
        n.setAttribute('aria-hidden', 'true');
        r.appendChild(n);
      }
      const v = o.reset ? btn('chip', o.value, () => { o.reset(); render(); }, { aria: { 'aria-label': `${o.name} ${o.value}, reset` } })
        : el('span', o.showName === false ? 'zval grow' : 'zval', o.value);
      r.append(btn('chip', '−', () => { o.minus(); render(); }, { aria: { 'aria-label': o.down || `${o.name} down` } }), v,
        btn('chip', '+', () => { o.plus(); render(); }, { aria: { 'aria-label': o.up || `${o.name} up` } }));
      return r;
    };
    const heading = (t) => { const h = el('div', 'phead', t); h.setAttribute('aria-hidden', 'true'); return h; };

    function renderMain(s) {
      const f = document.createDocumentFragment();
      f.appendChild(heading('Playback'));
      if (s.autoplay) {
        f.appendChild(btn('row', 'Autoplay', () => show('autoplay'), { icon: ICON.loop, value: s.autoplay.label, chev: true, aria: { 'aria-label': `Autoplay, ${s.autoplay.label}` } }));
      } else {
        const loop = btn('row', 'Repeat video', () => { env.act.loop(); render(); }, { icon: ICON.loop, aria: { role: 'switch', 'aria-checked': String(!!s.loop) } });
        loop.appendChild(sw(!!s.loop));
        f.appendChild(loop);
      }
      f.appendChild(btn('row', 'Speed', () => show('speed'), { icon: ICON.speed, value: speedText(s.rate), chev: true }));
      if (s.compare) {
        f.appendChild(btn('row', 'Sound', () => show('cmp', buttons.cmp), { icon: ICON.audio, value: s.compare.soundLabel, chev: true }));
      } else {
        f.appendChild(btn('row', 'Subtitles', () => show('subs'), { icon: ICON.subs, value: s.subsLabel, chev: true }));
        f.appendChild(btn('row', 'Audio track', () => show('audio'), { icon: ICON.audio, value: s.audioLabel, chev: true }));
        if (s.quality) f.appendChild(btn('row', 'Quality', () => show('quality'), { icon: ICON.quality, value: qualityLabel(s.quality), chev: true }));
      }
      if (s.picture) f.appendChild(btn('row', 'Picture size', () => show('picture'), { icon: ICON.picture, value: `${PIC.name(s.picture.mode)}${s.picture.pct !== null ? ` · ${s.picture.pct}%` : ''}`, chev: true, aria: { 'aria-label': `Picture size, ${PIC.name(s.picture.mode)}` } }));
      if (s.transcode) {
        const tm = s.transcode.mode || 'auto';
        const res = s.transcode.active && s.transcode.resolution > 0 ? ` · ${s.transcode.resolution}p` : '';
        const mbps = s.transcode.maxBitrateMbps > 0 ? ` · ${s.transcode.maxBitrateMbps} Mb/s` : '';
        const modeName = tm === 'auto' ? 'Auto' : tm === 'always' ? 'Always' : 'Off';
        f.appendChild(btn('row', 'Live transcode', () => show('transcode'), { icon: ICON.quality, value: `${modeName}${res}${mbps}`, chev: true, aria: { 'aria-label': `Live transcode, ${modeName}${res}${mbps}` } }));
      }
      for (const t of (s.tools || []).filter((x) => !x.group)) {
        const b = btn('row', t.title || t.label, () => { if (!t.keepOpen) close(false); t.run(); }, { value: t.note, chev: !!t.keepOpen });
        if (t.ariaLabel) b.setAttribute('aria-label', t.ariaLabel);
        b.dataset.tool = t.label;
        f.appendChild(b);
      }
      f.appendChild(btn('row', s.compare ? 'Copy view' : 'Copy frame', () => { close(false); env.act.copyFrame(); }, { icon: ICON.camera, kbd: 'Ctrl+C' }));
      f.append(el('div', 'sep'), heading('Tools'));
      if (env.act.cycleAB) {
        const ab = btn('row', 'A–B Range', () => show('ab'), { value: s.abLabel, chev: true, aria: { 'aria-label': `A–B Range, ${s.abLabel}` } });
        ab.insertBefore(el('span', 'abicon', 'A-B'), ab.firstChild);
        /** @type {any} */ (ab.firstChild).setAttribute('aria-hidden', 'true');
        f.appendChild(ab);
      }
      const insp = inspectTools(s);
      if (insp.length) f.appendChild(btn('row', 'Inspection', () => show('inspect'), { icon: ICON.inspect, value: insp.map((t) => t.key).join(' '), chev: true, aria: { 'aria-label': `Inspection: ${insp.map((t) => { const n = t.title || t.label; return n.charAt(0).toLowerCase() + n.slice(1); }).join(', ')}` } }));
      f.appendChild(el('div', 'sep'));
      if (env.act.openUrl) f.appendChild(btn('row', 'Open video URL…', () => { close(false); env.act.openUrl(); }, { icon: ICON.globe }));
      if (s.canExternal && env.act.external) f.appendChild(btn('row', 'Open in system player', () => { close(false); env.act.external(); }, { icon: ICON.external }));
      f.appendChild(btn('row', 'Keyboard shortcuts', () => openSheet(buttons.cog), { icon: ICON.keys, kbd: '?', aria: { 'aria-haspopup': 'dialog' } }));
      const xs = btn('row', 'Extension settings', () => { close(false); env.act.extSettings(); }, { icon: ICON.gear, aria: { 'aria-label': 'Extension settings (opens VS Code Settings)' } });
      xs.insertAdjacentHTML('beforeend', ICON.external);
      f.appendChild(xs);
      return f;
    }

    const inspectTools = (s) => (s.tools || []).filter((t) => t.group === 'inspect');

    function renderAB(s) {
      const f = document.createDocumentFragment();
      f.appendChild(head('A–B Range'));
      const ab = btn('row', 'Set A / B / clear', () => { env.act.cycleAB(); render(); }, { value: s.abLabel });
      ab.insertBefore(el('span', 'abicon', 'A-B'), ab.firstChild);
      /** @type {any} */ (ab.firstChild).setAttribute('aria-hidden', 'true');
      f.appendChild(ab);
      const items = (s.ab && s.ab.items) || [];
      if (items.length) f.appendChild(el('div', 'sep'));
      for (const it of items) {
        const b = btn('row', it.label, () => { close(false); it.run(); });
        if (it.ariaLabel) b.setAttribute('aria-label', it.ariaLabel);
        b.dataset.tool = it.label;
        f.appendChild(b);
      }
      const note = el('div', 'pnote');
      note.append('Keys ', kbd('A'), ' and ', kbd('B'), ' mark the start and end; the range loops and is what the exports use.');
      f.appendChild(note);
      return f;
    }

    function renderInspect(s) {
      const f = document.createDocumentFragment();
      f.appendChild(head('Inspection'));
      for (const t of inspectTools(s)) {
        const b = btn('row', t.title || t.label, () => { if (!t.keepOpen) close(false); t.run(); }, { kbd: t.key });
        b.dataset.tool = t.label;
        f.appendChild(b);
      }
      return f;
    }

    function renderSpeed(s) {
      const f = document.createDocumentFragment();
      if (!popover()) f.appendChild(head('Speed'));
      const top = stepper({ name: 'Speed', showName: false, value: speedText(s.rate), minus: () => env.act.stepRate(-1), plus: () => env.act.stepRate(1),
        down: `Slower by ${SPEED_STEP}`, up: `Faster by ${SPEED_STEP}` });
      const read = /** @type {HTMLElement} */ (top.querySelector('.zval'));
      const sl = el('div', 'slider');
      const input = /** @type {HTMLInputElement} */ (el('input', 'range'));
      input.type = 'range'; input.min = String(SPEED_MIN); input.max = String(SPEED_MAX); input.step = String(SPEED_STEP); input.value = String(s.rate);
      input.id = 'speedSlider';
      input.setAttribute('aria-label', 'Speed');
      input.setAttribute('aria-valuetext', speedText(s.rate));
      input.dataset.nav = '1';
      sl.appendChild(input);
      f.append(top, sl);
      const box = el('div', 'jbox');
      const presets = el('div', 'jopts one-row');
      presets.setAttribute('role', 'group');
      presets.setAttribute('aria-label', 'Preset speeds');
      for (const v of PANEL_SPEEDS) {
        presets.appendChild(btn('chip', speedText(v), () => env.act.pickRate(v), { aria: { 'aria-pressed': String(Math.abs(v - s.rate) < 1e-6), 'aria-label': `Speed ${speedText(v)}` } }));
      }
      box.appendChild(presets);
      f.appendChild(box);
      // No render() while the slider owns the pointer: rebuilding the panel would end the drag.
      speedDrag = VpeRangeDrag.bind(input);
      VpeRangeDrag.wheelStep(input, (dir) => { env.act.stepRate(dir); render(); });
      input.addEventListener('input', () => {
        const rate = clampRate(Number(input.value));
        env.act.setRate(rate);
        read.textContent = speedText(rate);
        input.setAttribute('aria-valuetext', read.textContent);
        for (const [i, b] of [...presets.children].entries()) {
          b.setAttribute('aria-pressed', String(Math.abs(PANEL_SPEEDS[i] - rate) < 1e-6));
        }
      });
      return f;
    }

    function renderPicture(s) {
      const f = document.createDocumentFragment();
      f.appendChild(head('Picture size'));
      const pc = s.picture;
      f.appendChild(radios('Picture size', PIC.MODES.map((m) => ({ label: PIC.name(m), sub: PIC.SHORT[m], checked: pc.mode === m, pick: () => env.act.setPicture(m) }))));
      f.appendChild(el('div', 'sep'));
      const r = stepper({ name: 'Zoom', value: pc.pct === null ? '—' : `${pc.pct}%`, minus: () => env.act.zoomPicture(-1), plus: () => env.act.zoomPicture(1), down: 'Zoom out', up: 'Zoom in' });
      r.appendChild(btn('chip', 'Reset', () => { env.act.resetPicture(); render(); }, { aria: { 'aria-label': 'Reset zoom' } }));
      f.appendChild(r);
      const note = el('div', 'pnote');
      note.append(kbd('Z'), ' cycles the sizes (zoomed in: back to Fit). Ctrl+wheel zooms, drag moves the picture', s.compare ? '. All videos follow together.' : '.');
      f.appendChild(note);
      return f;
    }

    function renderAutoplay(s) {
      const f = document.createDocumentFragment();
      f.appendChild(head('Autoplay'));
      const a = s.autoplay || { mode: 'off', next: false };
      const modes = [['off', 'Off', 'Stop on the last frame'], ...(a.next ? [['next', 'Play next in folder', 'Then stop at the last video']] : []), ['loop', 'Loop', 'Start over']];
      const onOpen = s.autoplay?.onOpen !== false;
      const row = btn('row', 'Play when opened', () => env.act.setPlayOnOpen(!onOpen), {
        aria: { role: 'switch', 'aria-checked': String(onOpen) },
      });
      row.appendChild(sw(onOpen));
      f.appendChild(row);
      f.appendChild(el('div', 'pnote', 'At the end'));
      f.appendChild(radios('At the end', modes.map(([m, label, sub]) => ({ label, sub, checked: a.mode === m, pick: () => env.act.setAutoplay(m) }))));
      const note = el('div', 'pnote');
      note.append(kbd('R'), ' turns Loop on and off. An A–B range always repeats.');
      f.appendChild(note);
      return f;
    }

    function renderStep(s) {
      const f = document.createDocumentFragment();
      const cur = s.stepSize;
      const sizes = STEP_SIZES.includes(cur) ? STEP_SIZES : [...STEP_SIZES, cur];
      const g = radios('Step size', sizes.map((v) => ({ label: stepName(v), checked: v === cur, pick: () => { env.act.stepSize(v); close(true); } })));
      f.appendChild(g);
      return f;
    }

    function radios(name, list) {
      const g = el('div', 'radios');
      g.setAttribute('role', 'radiogroup');
      g.setAttribute('aria-label', name);
      for (const it of list) {
        const b = btn('row radio', it.label, () => { it.pick(); render(); }, { value: it.sub || undefined, aria: { role: 'radio', 'aria-checked': String(!!it.checked) } });
        const mark = el('span', 'mark', it.checked ? '●' : '');
        mark.setAttribute('aria-hidden', 'true');
        b.insertBefore(mark, b.firstChild);
        g.appendChild(b);
      }
      return g;
    }

    function renderAudio(s) {
      const f = document.createDocumentFragment();
      f.appendChild(head('Audio track'));
      const a = s.tracks.audio;
      if (!a.length) { f.appendChild(el('div', 'ptext', s.hasSound ? 'This file has one sound track.' : 'This file has no sound.')); return f; }
      f.appendChild(radios('Audio track', a.map((x) => ({ label: x.main, sub: x.sub, checked: x.checked, pick: () => env.act.selectAudio(x.id) }))));
      return f;
    }

    function renderQuality(s) {
      const f = document.createDocumentFragment();
      f.appendChild(head('Quality'));
      if (!s.quality) { f.appendChild(el('div', 'ptext', 'This video has one quality.')); return f; }
      f.appendChild(radios('Quality', qualityRows(s.quality).map((x) => ({ label: x.label, sub: x.sub, checked: x.checked, pick: () => { if (!x.checked) { close(false); env.act.setQuality(x.id); } } }))));
      const note = el('div', 'pnote', 'Auto picks the smallest picture that fills the player at the measured download rate, once when the stream opens.');
      f.appendChild(note);
      return f;
    }

    const TRANSCODE_RATES = [0, 2, 5, 10, 20, 40];
    function renderTranscode(s) {
      const f = document.createDocumentFragment();
      f.appendChild(head('Live transcode'));
      f.appendChild(el('div', 'pnote', 'Default for all videos on this machine. Switching can reload the current tab.'));
      const tc = s.transcode || { mode: 'auto', maxBitrateMbps: 0, active: false };
      f.appendChild(radios('Live transcode mode', [
        { label: 'Auto', sub: 'Switch automatically', checked: tc.mode === 'auto', pick: () => env.act.setTranscode('auto') },
        { label: 'Always', sub: 'Start transcoded', checked: tc.mode === 'always', pick: () => env.act.setTranscode('always') },
        { label: 'Off', sub: 'Never transcode', checked: tc.mode === 'off', pick: () => env.act.setTranscode('off') },
      ]));
      f.appendChild(el('div', 'sep'));
      if (tc.active && env.act.setTranscodeResolution) {
        const cur = Number(tc.resolution) || 0;
        const rbox = el('div', 'jbox');
        const rtitle = el('div', 'jtitle', 'Resolution (this video)');
        rtitle.setAttribute('aria-hidden', 'true');
        const rg = el('div', 'jopts');
        rg.setAttribute('role', 'radiogroup');
        rg.setAttribute('aria-label', 'Resolution for this video');
        for (const o of resolutionChoices(Number(tc.sourceHeight) || 0, cur)) {
          rg.appendChild(btn('chip', o.label, () => { env.act.setTranscodeResolution(o.h); render(); }, {
            aria: { role: 'radio', 'aria-checked': String(cur === o.h) },
          }));
        }
        rbox.append(rtitle, rg);
        f.appendChild(rbox);
        const saved = Number(tc.defaultResolution) || 0;
        if (cur !== saved && env.act.saveTranscodeResolution) {
          const name = cur ? `${cur}p` : 'Auto';
          const row = el('div', 'ibtns');
          row.appendChild(btn('secondary vpe-btn', `Save ${name} as default`, () => { env.act.saveTranscodeResolution(cur); render(); }, {
            aria: { 'aria-label': `Save ${name} as the default Live transcode resolution for new videos` },
          }));
          const pad = el('div', 'jbox');
          pad.appendChild(row);
          f.appendChild(pad);
        }
        f.appendChild(el('div', 'sep'));
      }
      const box = el('div', 'jbox');
      const title = el('div', 'jtitle', 'Max bitrate (best quality up to cap)');
      title.setAttribute('aria-hidden', 'true');
      const g = el('div', 'jopts');
      g.setAttribute('role', 'radiogroup');
      g.setAttribute('aria-label', 'Max bitrate');
      const rates = tc.maxBitrateMbps > 0 && !TRANSCODE_RATES.includes(tc.maxBitrateMbps)
        ? [...TRANSCODE_RATES, tc.maxBitrateMbps].sort((a, b) => a - b) : TRANSCODE_RATES;
      for (const r of rates) {
        const label = r === 0 ? 'Auto' : `${r} Mb/s`;
        g.appendChild(btn('chip', label, () => { env.act.setTranscodeMaxBitrate(r); render(); }, {
          aria: { role: 'radio', 'aria-checked': String(Number(tc.maxBitrateMbps || 0) === r) },
        }));
      }
      box.append(title, g);
      f.appendChild(box);
      if (env.act.setTranscodeSplitBitrate) {
        const split = !!tc.splitBitrate;
        const row = btn('row', 'Split bitrate', () => env.act.setTranscodeSplitBitrate(!split), {
          aria: { role: 'switch', 'aria-checked': String(split) },
        });
        row.appendChild(sw(split));
        f.appendChild(row);
      }
      const note = el('div', 'pnote', 'Copy Frame, Save Frame, Pixel Inspector and Scopes automatically fetch '
        + 'full-resolution source frames when available. The inspector and scopes fetch them while paused. '
        + '100% live zoom uses the playback picture.');
      f.appendChild(note);
      return f;
    }

    function renderInfo(s) {
      const f = document.createDocumentFragment();
      const d = s.facts;
      if (s.infoTabs) {
        const tabs = el('div', 'seg');
        tabs.setAttribute('role', 'tablist');
        s.infoTabs.keys.forEach((k, i) => tabs.appendChild(btn('', k, () => { s.infoTabs.pick(i); render(); }, { aria: { role: 'tab', 'aria-selected': String(i === s.infoTabs.sel), 'aria-pressed': String(i === s.infoTabs.sel), 'aria-label': `About ${k}` } })));
        f.appendChild(tabs);
      }
      const top = el('div', 'itop');
      top.append(el('div', 'iname', d.title), el('div', 'isub', d.sub));
      f.appendChild(top);
      const grid = el('dl', 'igrid');
      for (const [k, v] of d.rows) grid.append(el('dt', '', k), el('dd', '', v));
      f.appendChild(grid);
      const row = el('div', 'ibtns');
      row.append(btn('secondary vpe-btn', 'Copy details', () => env.act.copyInfo(d)));
      if (s.canUseOriginal && env.act.useOriginal) row.append(btn('secondary vpe-btn', 'Use original video', () => { close(false); env.act.useOriginal(); }));
      if (env.act.copyLink) row.append(btn('secondary vpe-btn', 'Copy link to this frame', () => { close(false); env.act.copyLink(); }, { aria: { 'aria-keyshortcuts': 'Shift+C' } }));
      f.appendChild(row);
      return f;
    }

    const POPOVERS = { step: ['stepPrev', 'stepNext'], speed: ['rate'], subs: ['tracks'] };
    const popover = () => !!opener && !!view && (POPOVERS[view] || []).some((k) => buttons[k] === opener);
    let peeking = false, peekTimer = 0, fading = false;
    env.signal?.addEventListener('abort', () => { if (peekTimer) window.clearTimeout(peekTimer); peekTimer = 0; }, { once: true });
    const setFading = (on) => { fading = on; panel.className = panel.className.replace(/ fading/g, '') + (on ? ' fading' : ''); };
    function stopPeek() {
      peeking = false;
      if (peekTimer) window.clearTimeout(peekTimer);
      peekTimer = 0;
      if (fading) setFading(false);
    }
    function peek(v, from) {
      if (view === v && !peeking) return;
      if (view !== v) show(v, from, false);
      stopPeek();
      peeking = true;
      peekTimer = window.setTimeout(() => {
        setFading(true);
        peekTimer = window.setTimeout(() => { const was = peeking; stopPeek(); if (was) close(false); }, FADE_MS);
      }, PEEK_MS);
    }
    if (panel.addEventListener) for (const ev of ['pointerenter', 'pointerdown', 'focusin']) panel.addEventListener(ev, () => { if (peeking) stopPeek(); }, life);
    const LABEL = { main: 'Player settings', autoplay: 'Autoplay', speed: 'Speed', ab: 'A–B Range', inspect: 'Inspection', picture: 'Picture size', transcode: 'Live transcode', subs: 'Subtitles', audio: 'Audio track', quality: 'Quality', info: 'About this video', step: 'Step size' };
    /** env.views pages: { label, render(s, kit), parent? (where Esc goes), button? (env.buttons key shown open) }. */
    const VIEWS = env.views || {};
    const sw = (on) => { const x = el('span', `switch${on ? ' on' : ''}`); x.appendChild(el('span', 'knob')); return x; };
    const kit = { el, btn, kbd, head, heading, sw, ICON, show: (v) => show(v), close: (r) => close(r), render: () => render(), popover: () => popover() };
    function render() {
      if (!view) return;
      speedDrag?.stop();
      speedDrag = null;
      const s = env.get();
      const nav = [...panel.querySelectorAll('[data-nav]')];
      const fi = nav.indexOf(/** @type {any} */ (document.activeElement));
      panel.textContent = '';
      panel.className = `panel ${view}${popover() ? ' popover' : ''}${fading ? ' fading' : ''}`;
      const custom = VIEWS[view];
      panel.setAttribute('aria-label', custom ? (typeof custom.label === 'function' ? custom.label(s) : custom.label) : view === 'info' && s.infoTabs ? 'About these videos' : LABEL[view]);
      const body = custom ? custom.render(s, kit) : view === 'main' ? renderMain(s) : view === 'autoplay' ? renderAutoplay(s) : view === 'speed' ? renderSpeed(s) : view === 'ab' ? renderAB(s) : view === 'inspect' ? renderInspect(s) : view === 'picture' ? renderPicture(s) : view === 'transcode' ? renderTranscode(s) : view === 'subs' ? document.createDocumentFragment() : view === 'audio' ? renderAudio(s) : view === 'quality' ? renderQuality(s) : view === 'step' ? renderStep(s) : renderInfo(s);
      panel.appendChild(body);
      const after = /** @type {HTMLElement[]} */ ([...panel.querySelectorAll('[data-nav]')]);
      if (fi >= 0 && after.length) after[Math.min(fi, after.length - 1)].focus();
      place();
      sync();
    }
    function place() {
      const r = bar.getBoundingClientRect();
      panel.style.bottom = `${Math.max(8, window.innerHeight - r.top + 8)}px`;
      panel.style.maxHeight = `${Math.max(120, r.top - 16)}px`;
      if (popover() && opener) {
        const o = opener.getBoundingClientRect();
        const w = panel.offsetWidth;
        panel.style.left = `${Math.round(Math.max(8, Math.min(window.innerWidth - w - 8, o.left + o.width / 2 - w / 2)))}px`;
        panel.style.right = 'auto';
        // axis 'x': the bar's bottom edge keeps the vertical position.
        if (engine() && !follow) follow = engine().positionAnchored(opener, panel, { placement: 'top', padding: 8, axis: 'x' });
      } else { unfollow(); panel.style.left = ''; panel.style.right = ''; }
    }
    const engine = () => /** @type {any} */ (globalThis).VpeWebviewUi?.showTopLayer ? /** @type {any} */ (globalThis).VpeWebviewUi : null;
    let follow = null;
    function unfollow() { if (follow) follow(); follow = null; }
    function sync() {
      const set = (b, on) => { if (b) { b.setAttribute('aria-expanded', String(on)); b.classList.toggle('open', on); } };
      const own = view && VIEWS[view] ? VIEWS[view].button : null;
      set(buttons.cog, view === 'main' || view === 'autoplay' || view === 'audio' || view === 'quality' || view === 'ab' || view === 'inspect' || view === 'picture' || (view === 'transcode' && opener !== buttons.remoteLive) || (view === 'subs' && opener !== buttons.tracks) || (view === 'speed' && opener !== buttons.rate));
      for (const [k, b] of Object.entries(buttons)) if (!['cog', 'info', 'rate', 'tracks', 'stepPrev', 'stepNext', 'remoteLive'].includes(k)) set(b, !!own && own === k);
      set(buttons.remoteLive, view === 'transcode' && opener === buttons.remoteLive);
      set(buttons.stepPrev, view === 'step' && opener === buttons.stepPrev);
      set(buttons.stepNext, view === 'step' && opener === buttons.stepNext);
      set(buttons.info, view === 'info');
      set(buttons.rate, view === 'speed' && opener === buttons.rate);
      set(buttons.tracks, view === 'subs' && opener === buttons.tracks);
    }
    function show(v, from, focus = true) {
      const leavingSubs = view === 'subs' && (v !== view || (from !== undefined && from !== opener));
      if (from !== undefined) { opener = from; unfollow(); }
      if (onShow) onShow();
      closeSheet(false);
      view = v;
      panel.hidden = false;
      engine()?.showTopLayer(panel);
      render();
      if (leavingSubs && onHide) onHide();
      const selected = v === 'subs' || v === 'audio' || v === 'quality' || v === 'step' || v === 'autoplay'
        ? panel.querySelector('[role="radio"][aria-checked="true"]')
        : v === 'speed' && popover() ? panel.querySelector('#speedSlider') : null;
      const first = /** @type {HTMLElement|null} */ (selected || panel.querySelector('[data-nav]'));
      if (first && focus) first.focus();
    }
    function toggle(v, from) {
      if (view === v && peeking) { stopPeek(); show(v, from); return; }
      if (view === v) { close(true); return; }
      show(v, from);
    }
    function close(refocus) {
      if (!view) return;
      stopPeek();
      const back = opener;
      view = null;
      speedDrag?.stop();
      speedDrag = null;
      unfollow();
      engine()?.hideTopLayer(panel);
      panel.hidden = true;
      panel.textContent = '';
      sync();
      if (onHide) onHide();
      if (refocus && back) back.focus();
    }
    function openSheet(from = view ? opener : document.activeElement) {
      if (onShow) onShow();
      close(false);
      sheetOpener = from instanceof HTMLElement && from !== document.body ? from : buttons.cog;
      sheet.textContent = '';
      const dlg = el('div', 'sheet');
      dlg.setAttribute('role', 'dialog');
      dlg.setAttribute('aria-modal', 'true');
      dlg.setAttribute('aria-label', 'Keyboard shortcuts');
      const top = el('div', 'stop');
      const hint = el('span', 'shint');
      hint.append('Press ', kbd('?'), ' any time');
      const x = btn('x', null, () => closeSheet(true), { icon: ICON.close, aria: { 'aria-label': 'Close' } });
      top.append(el('span', 'stitle', 'Keyboard shortcuts'), hint, x);
      dlg.appendChild(top);
      const grid = el('div', 'sgrid');
      for (const g of keyGroups(env.get())) {
        const col = el('div', 'sgroup');
        col.setAttribute('role', 'group');
        col.setAttribute('aria-label', g.title);
        const h = el('div', 'phead', g.title);
        h.setAttribute('aria-hidden', 'true');
        col.appendChild(h);
        for (const [what, k1, k2] of g.rows) {
          const r = el('div', 'srow');
          r.append(el('span', 'grow', what), kbd(k1));
          if (k2) r.appendChild(kbd(k2));
          col.appendChild(r);
        }
        grid.appendChild(col);
      }
      dlg.appendChild(grid);
      dlg.addEventListener('click', (e) => e.stopPropagation());
      sheet.appendChild(dlg);
      sheet.hidden = false;
      sync();
      x.focus();
    }
    function closeSheet(refocus) {
      if (sheet.hidden) return;
      sheet.hidden = true;
      sheet.textContent = '';
      sync();
      if (refocus) (sheetOpener?.isConnected ? sheetOpener : buttons.cog).focus();
      sheetOpener = null;
    }
    sheet.addEventListener('click', (e) => { e.stopPropagation(); closeSheet(true); }, life);
    sheet.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape' || e.key === '?') { e.preventDefault(); closeSheet(true); }
      if (e.key === 'Tab') { e.preventDefault(); const x = sheet.querySelector('button'); if (x) /** @type {any} */ (x).focus(); }
    }, life);
    panel.addEventListener('click', (e) => e.stopPropagation(), life);
    panel.addEventListener('keydown', (e) => {
      const nav = /** @type {HTMLElement[]} */ ([...panel.querySelectorAll('[data-nav]')]);
      const i = nav.indexOf(/** @type {any} */ (document.activeElement));
      const onSlider = /** @type {any} */ (document.activeElement) && /** @type {any} */ (document.activeElement).type === 'range';
      let handled = true;
      switch (e.key) {
        case 'ArrowDown': if (onSlider) { handled = false; break; } nav[(i + 1) % nav.length].focus(); break;
        case 'ArrowUp': if (onSlider) { handled = false; break; } nav[(i - 1 + nav.length) % nav.length].focus(); break;
        case 'Home': if (onSlider) { handled = false; break; } nav[0].focus(); break;
        case 'End': if (onSlider) { handled = false; break; } nav[nav.length - 1].focus(); break;
        case 'Escape': {
          const parent = view && VIEWS[view] ? VIEWS[view].parent : null;
          if (parent) show(parent);
          else if (view !== 'main' && opener === buttons.cog) show('main');
          else close(true);
          break;
        }
        default: handled = false;
      }
      if (handled) e.preventDefault();
      // Enter / Space click the focused button and the slider keeps its keys; other keys (letters, ?) reach the player.
      if (handled || e.key === 'Enter' || e.key === ' ' || (onSlider && /^Arrow|^Home$|^End$|^Page/.test(e.key))) e.stopPropagation();
    }, life);
    window.addEventListener('resize', () => { if (view) place(); }, life);

    // A press in the picture only dismisses: consumeDismiss() keeps its click from playing / pausing.
    let dismissedAtPress = false;
    document.addEventListener('pointerdown', (e) => {
      dismissedAtPress = false;
      if (!view) return;
      const t = /** @type {Node|null} */ (e.target);
      if (!t || panel.contains(t)) return;
      if (Object.values(buttons).some((b) => b && b.contains(t))) return;
      dismissedAtPress = !bar.contains(t);
      close(false);
    }, { capture: true, signal: env.signal });

    return {
      toggle, show, peek, close, render, openSheet, closeSheet,
      consumeDismiss: () => { const d = dismissedAtPress; dismissedAtPress = false; return d; },
      toggleSheet: () => { if (sheet.hidden) openSheet(); else closeSheet(true); },
      view: () => view, sheetOpen: () => !sheet.hidden,
      anyOpen: () => !!view || !sheet.hidden,
      closeAll: (refocus) => { close(refocus); closeSheet(refocus); },
      refresh: () => { if (view) render(); else sync(); },
    };
  }

  return { create };
})();

if (typeof module !== 'undefined') module.exports = VpeControls;
