(() => {
  const C = window.__heroCfg;
  const { W, H, HP, WIN, SEQ, NAMES, FPS } = C;
  const $ = (id) => document.getElementById(id);
  const M = globalThis.__vpeMockup, ui = M.ui, engine = M.engine, S = globalThis.VpePlayerState;

  let flashImg = null;
  const frames = {};
  let pending = 0;
  for (const id in SEQ) {
    const [dir, n] = SEQ[id];
    frames[id] = [];
    for (let i = 1; i <= n; i++) {
      const im = new Image();
      pending++;
      im.onload = im.onerror = () => { pending--; };
      im.src = 'seq/' + dir + '/' + String(i).padStart(4, '0') + '.jpg';
      frames[id].push(im);
    }
  }
  const frameImg = (id, f) => {
    const a = frames[id] || frames['clip-0'];
    return a[((Math.round(f) % a.length) + a.length) % a.length];
  };
  const origRect = engine.pictureRect.bind(engine);
  engine.draw = (canvas, clipId, frame, opts = {}) => {
    const dpr = devicePixelRatio || 1;
    const cw = opts.width > 0 ? opts.width : (canvas.clientWidth || 320), ch = opts.height > 0 ? opts.height : (canvas.clientHeight || 180);
    const w = Math.round(cw * dpr), h = Math.round(ch * dpr);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    const ctx = canvas.getContext('2d');
    ctx.save();
    ctx.clearRect(0, 0, w, h);
    const sx = typeof opts.splitClipX === 'number' ? opts.splitClipX * dpr : typeof opts.splitClipRatio === 'number' ? w * opts.splitClipRatio : null;
    if (sx !== null) { ctx.beginPath(); ctx.rect(sx, 0, w - sx, h); ctx.clip(); }
    const pr = origRect(clipId, cw, ch, opts.picMode || 'fit', opts.zoom || 1, opts.panX || 0, opts.panY || 0);
    ctx.imageSmoothingEnabled = (opts.zoom || 1) < 2;
    ctx.drawImage(flashImg && clipId === 'clip-0' ? flashImg : frameImg(clipId, frame), pr.x * dpr, pr.y * dpr, pr.w * dpr, pr.h * dpr);
    ctx.restore();
  };
  const origThumb = engine.thumbnail.bind(engine);
  engine.thumbnail = (clipId, seconds, cb, scrubbing) => {
    if (!cb || typeof cb.getContext !== 'function') return origThumb(clipId, seconds, cb, scrubbing);
    cb.width = 192;
    cb.height = 80;
    cb.getContext('2d').drawImage(frameImg(clipId, seconds * 24), 0, 0, 192, 80);
  };

  const cam = document.createElement('div');
  cam.id = 'cam';
  const wb = $('wb');
  wb.parentNode.insertBefore(cam, wb);
  const win = document.createElement('div');
  win.id = 'win';
  cam.appendChild(win);
  win.innerHTML = C.CHROME;
  $('slot').replaceWith(wb);
  const remoteBox = win.querySelector('#stb .r'), ccBox = win.querySelector('#ttl .cc');
  const fx = document.createElement('div');
  fx.id = 'fx';
  cam.appendChild(fx);
  fx.insertAdjacentHTML('beforeend', C.CURSOR);
  const cur = $('hero-cursor');
  const dyn = document.createElement('div');
  fx.appendChild(dyn);
  const hud = document.createElement('div');
  hud.id = 'hud';
  document.body.appendChild(hud);
  const shot = document.createElement('div');
  shot.id = 'shot';
  shot.innerHTML = '<img>';
  hud.appendChild(shot);
  const flash = document.createElement('div');
  flash.id = 'flash';
  hud.appendChild(flash);
  const end = document.createElement('div');
  end.id = 'end';
  hud.appendChild(end);
  const cap = document.createElement('div');
  cap.id = 'cap';
  hud.appendChild(cap);

  const ease = (x) => x < 0 ? 0 : x > 1 ? 1 : x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
  const lerp = (a, b, k) => a + (b - a) * k;
  const WIDE = { s: 1, x: W / 2, y: H / 2 };
  const CAM_FLOOR = WIN.y + WIN.h + 50;
  let camNow = { ...WIDE };
  function setCam(c) {
    camNow = c;
    const w = W / c.s, h = H / c.s;
    const x0 = Math.min(W - w, Math.max(0, c.x - w / 2)), y0 = Math.min(CAM_FLOOR - h, Math.max(0, c.y - h * 0.58));
    camNow.clip = { x: x0, y: y0, width: w, height: h, scale: c.s };
    hud.style.transform = 'translate(' + x0 + 'px,' + y0 + 'px) scale(' + (1 / c.s) + ')';
  }
  function el(sel, fx_ = 0.5, fy_ = 0.5) {
    const e = typeof sel === 'string' ? document.querySelector(sel) : sel;
    if (!e) return { x: W / 2, y: H / 2 };
    const r = e.getBoundingClientRect();
    return { x: r.left + r.width * fx_, y: r.top + r.height * fy_ };
  }
  const P = (fx_, fy_) => el('#wb', fx_, fy_);

  let mouse = { x: W + 40, y: H * 0.6 }, pressed = false, target = null, lastUnder = null;
  function fire(type, extra = {}) {
    const t = target || document.elementFromPoint(mouse.x, mouse.y);
    if (!t) return;
    const init = { bubbles: true, cancelable: true, composed: true, clientX: mouse.x, clientY: mouse.y, pointerId: 1, pointerType: 'mouse',
      isPrimary: true, button: 0, buttons: pressed ? 1 : 0, ...extra };
    const Ctor = type.startsWith('pointer') ? PointerEvent : type === 'wheel' ? WheelEvent : MouseEvent;
    t.dispatchEvent(new Ctor(type, init));
  }
  function moveTo(p) {
    mouse = p;
    const under = document.elementFromPoint(p.x, p.y);
    if (!pressed) target = null;
    if (lastUnder && lastUnder !== under && !lastUnder.contains(under)) {
      for (const ty of ['pointerleave', 'mouseleave', 'pointerout']) {
        lastUnder.dispatchEvent(new PointerEvent(ty, { bubbles: ty === 'pointerout', clientX: p.x, clientY: p.y, pointerId: 1, pointerType: 'mouse' }));
      }
    }
    lastUnder = under;
    fire('pointermove');
    fire('mousemove');
    if (!pressed && under) under.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, clientX: p.x, clientY: p.y, pointerId: 1, pointerType: 'mouse' }));
  }
  function down() { target = document.elementFromPoint(mouse.x, mouse.y); pressed = true; fire('pointerdown'); fire('mousedown'); }
  function up(click = true) { fire('pointerup'); fire('mouseup'); if (click) fire('click'); pressed = false; target = null; }

  let tNow = 0, waves = -1;
  const marks = [];
  const rings = [], chips = [];
  const ripple = () => rings.push({ t0: tNow, x: mouse.x, y: mouse.y });
  const chip = (text, p) => chips.push({ t0: tNow, text, x: p.x, y: p.y });
  let capKey = '';
  function caption(main, sub) {
    const k = main + '|' + (sub || '');
    if (k === capKey) return;
    capKey = k;
    cap.innerHTML = main ? '<div class="m">' + main + '</div>' + (sub ? '<div class="s">' + sub + '</div>' : '') : '';
  }
  function menu(items, p) {
    let m = document.getElementById('ctx');
    if (!items) { if (m) m.remove(); return null; }
    if (!m) { m = document.createElement('div'); m.id = 'ctx'; cam.insertBefore(m, fx); }
    m.innerHTML = items.map((i) => i === '-' ? '<hr>' : '<div>' + i + '</div>').join('');
    m.style.left = p.x + 'px';
    m.style.top = p.y + 'px';
    return m;
  }
  function captionHtml(html) { capKey = ''; cap.innerHTML = html; }
  function cmp(o) { ui.setState(S.createWorkspaceState({ capture: false, railOpen: false, ...o })); ui.render && ui.render(); }
  function scenario(k) { const sel = $('scenarioSel'); sel.value = k; sel.dispatchEvent(new Event('change')); }
  const isPlaying = () => !!S.getTab(ui.getState()).playing;
  function play(on) { if (isPlaying() !== on) $('play').click(); }
  function rename(name, title = name) {
    const c = engine.getClip('clip-0');
    engine.registerClip({ ...c, name });
    ui.render && ui.render();
    const tab = document.querySelector('.tab.active span:last-child');
    if (tab) tab.textContent = name;
    ccBox.textContent = title;
  }
  function setupClips() {
    for (const id in NAMES) {
      const c = engine.getClip(id);
      engine.registerClip({ ...c, name: NAMES[id], width: 1920, height: 800, fps: 24, frames: SEQ[id][1], codec: '' });
    }
  }

  const tracks = [], once = [];
  let SH = 0;
  const span = (a, b, fn) => { const sh = SH; tracks.push({ a: a + sh, b: b + sh, fn: (t) => fn(t - sh) }); };
  const at = (t, fn) => { const sh = SH; once.push({ t: t + sh, fn: (x) => fn(x - sh), done: false }); };
  const path = (a, b, from, to) => span(a, b, (t) => {
    const k = ease((t - a) / (b - a));
    const f = from(), g = to();
    moveTo({ x: lerp(f.x, g.x, k), y: lerp(f.y, g.y, k) });
  });
  let camGoal = 1, camFollow = false, camPoint = null;
  const focus = (t, s) => at(t, () => { camGoal = s; camFollow = s > 1; camPoint = null; });
  const look = (t, s, p) => at(t, () => { camGoal = s; camFollow = true; camPoint = typeof p === 'function' ? p : () => p; });
  let vel = { s: 0, x: 0, y: 0 }, lastCam = null;
  function camUpdate() {
    if (camNow !== lastCam) vel = { s: 0, x: 0, y: 0 };
    const aim = camPoint ? camPoint() : mouse;
    const gs = Math.log(camGoal), gx = camFollow ? aim.x : W / 2, gy = camFollow ? aim.y : H / 2;
    const cs = Math.log(camNow.s);
    const still = Math.abs(cs - gs) < 0.003 && Math.abs(camNow.x - gx) < 0.5 && Math.abs(camNow.y - gy) < 0.5 && Math.abs(vel.s) < 0.01;
    if (!camFollow && still) {
      if (camGoal === 1 && camNow.s !== 1) setCam({ ...WIDE });
      lastCam = camNow;
      return;
    }
    const dt = 1 / FPS, w = 6.5;
    const stepv = (c, g, v) => v + ((g - c) * w * w - 2 * w * v) * dt;
    vel.s = stepv(cs, gs, vel.s);
    vel.x = stepv(camNow.x, gx, vel.x);
    vel.y = stepv(camNow.y, gy, vel.y);
    setCam({ s: Math.exp(cs + vel.s * dt), x: camNow.x + vel.x * dt, y: camNow.y + vel.y * dt });
    lastCam = camNow;
  }

  function overlay(t) {
    cur.style.left = mouse.x + 'px';
    cur.style.top = mouse.y + 'px';
    let html = '';
    if (pressed) html += '<div class="ring" style="left:' + (mouse.x - 22) + 'px;top:' + (mouse.y - 22) + 'px;width:44px;height:44px"></div>';
    for (const r of rings) {
      const k = (t - r.t0) / 0.45;
      if (k < 0 || k > 1) continue;
      const d = 20 + 60 * k;
      html += '<div class="ring" style="opacity:' + (1 - k) + ';left:' + (r.x - d / 2) + 'px;top:' + (r.y - d / 2) + 'px;width:' + d + 'px;height:' + d + 'px"></div>';
    }
    for (const c of chips) {
      const k = (t - c.t0) / 0.6;
      if (k < 0 || k > 1) continue;
      html += '<div class="chip" style="opacity:' + Math.min(1, (1 - k) * 2.5) + ';left:' + (c.x - 17) + 'px;top:' + (c.y - 20 - 14 * k) + 'px">' + c.text + '</div>';
    }
    if (waves >= 0 && t >= waves && t < waves + 0.9) {
      const m = el('#mute');
      for (let j = 0; j < 3; j++) {
        const k = ((t - waves) / 0.45 + j / 3) % 1;
        const d = 26 + 46 * k;
        html += '<div class="ring" style="border-color:rgba(255,255,255,' + (0.9 * (1 - k)) + ');background:none;left:' + (m.x - d / 2) + 'px;top:' +
          (m.y - d / 2) + 'px;width:' + d + 'px;height:' + d + 'px"></div>';
      }
    }
    for (const m of marks) {
      if (t < m.t0 || t >= m.t0 + m.d) continue;
      const e = document.querySelector(m.sel);
      if (!e) continue;
      const r = e.getBoundingClientRect();
      const k = m.hold ? 0 : (t - m.t0) / m.d;
      const big = r.width * r.height > 40000;
      html += '<div style="position:absolute;left:' + (r.left - 5) + 'px;top:' + (r.top - 4) + 'px;width:' + (r.width + 10) + 'px;height:' +
        (r.height + 8) + 'px;border-radius:6px;border:' + (big ? 3 : 2) + 'px solid rgba(56,189,248,' + (1 - k) + ');background:rgba(56,189,248,' + (big ? 0 : 0.28 * (1 - k)) + ')"></div>';
    }
    dyn.innerHTML = html;
  }

  let t = 0;
  const api = {
    W, H, HP, WIN, NAMES, ui, engine, S, $, el, P, WIDE, lerp, ease,
    cap, shot, flash, end, remoteBox, ccBox, win,
    setCam, focus, look, at, span, path, moveTo, down, up, fire, ripple, chip, caption, captionHtml, menu, cmp, scenario, play, rename, setupClips,
    get mouse() { return mouse; },
    set mouse(p) { mouse = p; },
    get tNow() { return tNow; },
    set flashImg(im) { flashImg = im; },
    shift(sec) { SH = sec; },
    get shiftNow() { return SH; },
    waves() { waves = tNow; },
    highlightTime() { marks.push({ t0: tNow, sel: '#time', d: 0.35 }); },
    highlight(sel, d = 0.35, hold = false) { marks.push({ t0: tNow, sel, d, hold }); },
    duration: 0,
    ready: () => pending === 0,
    step(dt) {
      tNow = t;
      for (const o of once) if (!o.done && o.t <= t) { o.done = true; try { o.fn(t); } catch (e) { console.error('at', o.t, e); } }
      for (const s of tracks) if (t >= s.a && t <= s.b) { try { s.fn(t); } catch (e) { console.error('span', s.a, e); } }
      camUpdate();
      __vt.advance(dt * 1000);
      overlay(t);
      t += dt;
      return camNow.clip;
    },
  };
  setCam({ ...WIDE });
  window.__stage = api;
})();
