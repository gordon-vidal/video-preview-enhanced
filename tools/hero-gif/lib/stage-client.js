/* Runs in the stage page (the drawn VS Code window around the real player iframe). Node calls __stage.* over the DevTools protocol. */
(() => {
  const $ = (id) => document.getElementById(id);
  const hud = $('hud'), cap = $('cap'), fx = $('fx'), cur = $('cursor'), shot = $('shot'), flash = $('flash'), end = $('end');
  const rings = [], chips = [], marks = [];
  let capKey = '';
  const now = () => performance.now();

  window.__stage = {
    /** One captured frame's overlay: the cursor, rings, key chips, highlight boxes and the camera-compensating HUD. */
    frame({ mx, my, pressed, clip }) {
      cur.style.left = mx + 'px';
      cur.style.top = my + 'px';
      const t = now();
      let html = '';
      if (pressed) html += `<div class="ring" style="left:${mx - 22}px;top:${my - 22}px;width:44px;height:44px"></div>`;
      for (let i = rings.length - 1; i >= 0; i--) if (t - rings[i].t0 > 450) rings.splice(i, 1);
      for (const r of rings) {
        const k = (t - r.t0) / 450, d = 20 + 60 * k;
        html += `<div class="ring" style="opacity:${1 - k};left:${r.x - d / 2}px;top:${r.y - d / 2}px;width:${d}px;height:${d}px"></div>`;
      }
      for (let i = chips.length - 1; i >= 0; i--) if (t - chips[i].t0 > 600) chips.splice(i, 1);
      for (const c of chips) {
        const k = (t - c.t0) / 600;
        html += `<div class="chip" style="opacity:${Math.min(1, (1 - k) * 2.5)};left:${c.x - 17}px;top:${c.y - 20 - 14 * k}px">${c.text}</div>`;
      }
      for (let i = marks.length - 1; i >= 0; i--) if (t - marks[i].t0 > marks[i].d) marks.splice(i, 1);
      for (const m of marks) {
        const k = m.hold ? 0 : (t - m.t0) / m.d, big = m.w * m.h > 40000;
        html += `<div style="position:absolute;left:${m.x - 5}px;top:${m.y - 4}px;width:${m.w + 10}px;height:${m.h + 8}px;border-radius:6px;` +
          `border:${big ? 3 : 2}px solid rgba(56,189,248,${1 - k});background:rgba(56,189,248,${big ? 0 : 0.28 * (1 - k)})"></div>`;
      }
      fx.innerHTML = html;
      hud.style.transform = `translate(${clip.x}px,${clip.y}px) scale(${1 / clip.scale})`;
    },
    ring(x, y) { rings.push({ t0: now(), x, y }); },
    chip(text, x, y) { chips.push({ t0: now(), text, x, y }); },
    mark(x, y, w, h, d, hold) { marks.push({ t0: now(), x, y, w, h, d, hold }); },
    caption(main, sub) {
      const k = main + '|' + (sub || '');
      if (k === capKey) return;
      capKey = k;
      cap.innerHTML = main ? `<div class="m">${main}</div>${sub ? `<div class="s">${sub}</div>` : ''}` : '';
    },
    captionHtml(html) { capKey = ''; cap.innerHTML = html; },
    menu(items, x, y) {
      let m = $('ctx');
      if (!items) { if (m) m.remove(); return; }
      if (!m) { m = document.createElement('div'); m.id = 'ctx'; $('win').parentNode.appendChild(m); }
      m.innerHTML = items.map((i) => (i === '-' ? '<hr>' : `<div>${i}</div>`)).join('');
      m.style.left = x + 'px';
      m.style.top = y + 'px';
    },
    menuOn(i) { const m = $('ctx'); if (m) [...m.querySelectorAll('div')].forEach((d, j) => d.classList.toggle('on', j === i)); },
    menuRect(i) { const d = $('ctx').querySelectorAll('div')[i].getBoundingClientRect(); return { x: d.left, y: d.top, w: d.width, h: d.height }; },
    select(file) { document.querySelectorAll('#side .it').forEach((e) => e.classList.toggle('sel', e.dataset.f === file)); },
    rect(sel) { const r = document.querySelector(sel).getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; },
    title(text) { document.querySelector('#ttl .cc').textContent = text; },
    status(text) { const r = document.querySelector('#stb .r'); if (r) r.innerHTML = text; },
    editor(on) { $('vp').style.visibility = on ? 'visible' : 'hidden'; },
    flash(op) { flash.style.opacity = String(op); },
    shot(src, transform) {
      if (!src) { shot.style.display = 'none'; return; }
      shot.style.display = 'block';
      if (shot.firstChild.getAttribute('src') !== src) shot.firstChild.src = src;
      if (transform) shot.firstChild.style.transform = transform;
    },
    end(html) { end.innerHTML = html || ''; end.style.display = html ? 'grid' : 'none'; },
  };
})();
