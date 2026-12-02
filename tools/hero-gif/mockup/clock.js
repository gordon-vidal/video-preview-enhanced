(() => {
  let now = 0, rafId = 0, tid = 0;
  const raf = new Map();
  const timers = [];
  performance.now = () => now;
  const D0 = Date.now();
  Date.now = () => D0 + now;
  window.requestAnimationFrame = (cb) => { raf.set(++rafId, cb); return rafId; };
  window.cancelAnimationFrame = (id) => { raf.delete(id); };
  window.setTimeout = (cb, ms = 0, ...a) => { const id = ++tid; timers.push({ id, at: now + Math.max(0, +ms || 0), cb, a }); return id; };
  window.clearTimeout = (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); };
  window.setInterval = (cb, ms = 0, ...a) => {
    const id = ++tid;
    const every = Math.max(4, +ms || 0);
    timers.push({ id, at: now + every, cb, a, every });
    return id;
  };
  window.clearInterval = window.clearTimeout;
  window.__vt = {
    now: () => now,
    advance(ms) {
      const end = now + ms;
      for (let guard = 0; guard < 5000; guard++) {
        timers.sort((x, y) => x.at - y.at);
        const t = timers[0];
        if (!t || t.at > end) break;
        now = Math.max(now, t.at);
        if (t.every) t.at += t.every; else timers.shift();
        try { if (typeof t.cb === 'function') t.cb(...t.a); } catch (e) { console.error(e); }
      }
      now = end;
      const cbs = [...raf.values()];
      raf.clear();
      for (const cb of cbs) { try { cb(now); } catch (e) { console.error(e); } }
    },
  };
})();
