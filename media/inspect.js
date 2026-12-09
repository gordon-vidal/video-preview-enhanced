// @ts-check
'use strict';

/* exported VpeInspect */
// eslint-disable-next-line no-unused-vars
const VpeInspect = (() => {
  const gotoOf = (text) => (typeof VpePlayerUiInput !== 'undefined' ? VpePlayerUiInput : require('./player-ui-input')).parseGoto(text);

  function parseFragment(frag) {
    const out = {};
    for (const part of String(frag || '').replace(/^#/, '').split('&')) {
      const [k, v] = part.split('=');
      if (!v) continue;
      if (k === 'frame' && /^\d+$/.test(v)) out.frame = Number(v);
      if (k === 't') {
        let text = v;
        try { text = decodeURIComponent(v); } catch { /* a stray % (t=50%): use the raw text */ }
        const g = gotoOf(/^\d+(\.\d+)?$/.test(v) ? `${v}s` : text);
        if (g && g.kind === 'time') out.t = g.time;
      }
    }
    return out;
  }

  /** Must match GLRenderer's vertex-shader rotation. */
  function displayToSource(x, y, dw, dh, rot, sw, sh) {
    const dx = (x + 0.5) / dw;
    const dy = (y + 0.5) / dh;
    const [u, v] = rot === 90 ? [dy, 1 - dx] : rot === 180 ? [1 - dx, 1 - dy] : rot === 270 ? [1 - dy, dx] : [dx, dy];
    return [Math.min(sw - 1, Math.floor(u * sw)), Math.min(sh - 1, Math.floor(v * sh))];
  }

  /**
   * Null when the frame data is gone (transferred back to a worker).
   */
  function yuvAt(f, x, y) {
    if (!f || !f.data || !f.data.byteLength || !f.layout) return null;
    const deep = (f.depth || 8) > 8;
    const cw = f.cw === undefined ? 1 : f.cw;
    const ch = f.ch === undefined ? 1 : f.ch;
    const at = (i, px, py) => {
      const l = f.layout[i];
      if (deep) {
        const o = f.data.byteOffset + l.offset + py * l.stride + px * 2;
        if (o + 2 > f.data.byteOffset + f.data.byteLength) return NaN;
        return new DataView(f.data.buffer).getUint16(o, true);
      }
      const o = l.offset + py * l.stride + px;
      return o < f.data.length ? f.data[o] : NaN;
    };
    const v = [at(0, x, y), at(1, x >> cw, y >> ch), at(2, x >> cw, y >> ch)];
    return v.some(Number.isNaN) ? null : { y: v[0], u: v[1], v: v[2], depth: f.depth || 8 };
  }

  /** Pixel format name of a soft frame, e.g. yuv420p, yuv422p10. */
  function softFormat(f) {
    if (!f) return '';
    const cw = f.cw === undefined ? 1 : f.cw;
    const ch = f.ch === undefined ? 1 : f.ch;
    const sub = cw && ch ? '420' : cw ? '422' : '444';
    return `yuv${sub}p${(f.depth || 8) > 8 ? f.depth : ''}${f.fullRange ? ' full' : ''}`;
  }

  /** From VideoFrame.copyTo of a chroma-aligned 2×2 rect; dx, dy: the pixel inside it. */
  function vfSample(format, buf, layouts, dx, dy) {
    const fmt = String(format || '');
    const wide = /P1[02]|P16/.test(fmt);
    const rd = (o) => (wide ? buf[o] | (buf[o + 1] << 8) : buf[o]);
    const bps = wide ? 2 : 1;
    const l = layouts;
    const y = rd(l[0].offset + dy * l[0].stride + dx * bps);
    if (/^NV12/.test(fmt)) return { y, u: rd(l[1].offset), v: rd(l[1].offset + bps), depth: wide ? 10 : 8 };
    let cx = 0;
    let cy = 0;
    if (/^I444/.test(fmt)) { cx = dx; cy = dy; } else if (/^I422/.test(fmt)) cy = dy;
    if (!/^I4[24][024]/.test(fmt) || l.length < 3) return null;
    const depth = /P10/.test(fmt) ? 10 : /P12/.test(fmt) ? 12 : 8;
    return { y, u: rd(l[1].offset + cy * l[1].stride + cx * bps), v: rd(l[2].offset + cy * l[2].stride + cx * bps), depth };
  }

  /** fx, fy: 0..1 over the picture; rounded once. */
  const exactPixel = (fx, fy, w, h) => [Math.max(0, Math.min(w - 1, Math.floor(fx * w))), Math.max(0, Math.min(h - 1, Math.floor(fy * h)))];

  const mb = (b) => `${(b / 1e6).toFixed(b < 1e7 ? 1 : 0)} MB`;
  function formatStats(p, now, canvas, mark) {
    const L = [];
    const row = (k, v) => L.push(`${k.padEnd(9)}${v}`);
    const count = p.shownCount || 0;
    let nextMark = mark;
    if (!nextMark) nextMark = { at: now, n: count, fps: '-' };
    else if (now - nextMark.at >= 950) nextMark = { at: now, n: count, fps: ((count - nextMark.n) / ((now - nextMark.at) / 1000)).toFixed(1) };
    const shownFps = nextMark.fps;
    if (!p.queue) {
      row('decoder', 'browser images (MJPEG / sequence)');
      row('picture', `${(canvas && canvas.width) || 0}×${(canvas && canvas.height) || 0}`);
      row('fps', `${p.fps}`);
      row('cache', `${p.bitmaps.size} frames, ${p.inflight.size} loading`);
      row('rate', `${p.playing ? '' : 'paused '}${(p.audio && p.audio.playbackRate) || 1}×`);
      return { text: L.join('\n'), mark: nextMark };
    }
    const v = p.info && p.info.video;
    const a = p.info && p.info.audio;
    const wi = p.wcInfo;
    const path = p.cfg && p.cfg.native ? 'native ffmpeg'
      : p.vmode === 'webcodecs' ? `WebCodecs ${wi ? `${wi.codec} ` : ''}(GPU)`
        : p.vmode === 'soft' ? `WebAssembly (soft)${wi && wi.failed ? ` · WebCodecs failed: ${wi.failed}` : wi && wi.skipped ? ` · WebCodecs off: ${wi.skipped}` : ''}` : p.vmode || '-';
    const pool = p.worker && p.worker.extras ? ` · pool ${p.worker.mode} +${p.worker.extras.filter((x) => x.state === 'ready').length}` : '';
    row('decoder', `${path}${pool}`);
    row('video', v ? `${v.codec}${v.profile > 0 ? ` p${v.profile}` : ''} ${p.meta.width}×${p.meta.height}${p.gl && p.gl.rot ? ` turned ${p.gl.rot}°` : ''}` : 'none');
    const ls = p.lastShown;
    const fmt = ls && ls.yuv ? softFormat(ls.yuv) : p.shownFmt;
    row('pixels', fmt ? `${fmt} · ${p.shownMatrix()}` : '-');
    if (v && (v.colorTrc === 16 || v.colorTrc === 18)) {
      const tf = v.colorTrc === 16 ? 'PQ' : 'HLG';
      const out = p.hdrOutput && p.hdrOutput.on;
      row('HDR', out ? `${tf} · HDR output (Display P3, 203 nits = SDR white)`
        : `${tf} → SDR · HDR tone-mapped to SDR · ${v.colorTrc === 16 ? (p.gl && p.gl.hdrPeak > 203 ? `peak ${p.gl.hdrPeak} nits` : 'peak 1000 nits (assumed)') : '1000-nit display'} · BT.2390${p.hdrOutput && p.hdrOutput.why ? ` (${p.hdrOutput.why})` : ''}`);
    }
    row('fps', `${p.fps || '?'} file · ${shownFps} shown`);
    row('frames', `${p.dropped || 0} dropped · ${p.late || 0} late · ${p.skips || 0} skips`);
    const ratio = p.decodeRate && p.fps ? p.decodeRate / p.fps : null;
    row('decode', `${ratio ? `${ratio.toFixed(2)}× real time` : '-'}${p.decodeRate ? ` (${p.decodeRate.toFixed(1)} fps)` : ''}`);
    const q = p.queue;
    const ahead = q.length ? p.rel(q[q.length - 1].t) - p.currentTime() : 0;
    row('queue', `${q.length} frames · ${ahead.toFixed(2)} s · ${mb(p.queuedBytes())}${p.vdec ? ` · ${p.vdec.decodeQueueSize} in decoder` : ''}`);
    const master = p.audioMaster && p.audioMaster();
    const drift = master && p.shownT !== null && p.playing ? `${((p.now() - p.shownT) * 1000).toFixed(0)} ms` : '-';
    row('audio', a ? `${a.codec} ${a.sampleRate / 1000} kHz ${a.channels} ch · ${p.amode} · ${p.ac ? p.ac.state : '-'}` : 'none');
    row('clock', `${master ? 'audio' : 'timer'} · drift ${drift} · ${p.audio.length} chunks`);
    row('rate', `${p.rate}× ${p.playing ? 'playing' : 'paused'} · when slow: ${p.whenSlow}${p.autoEvery ? ' (auto every)' : ''}`);
    if (p.blocks) row('cache', `${p.blocks.size} × ${mb(p.blockSize)} = ${mb(p.blockBytes)} · ${p.inflight.size} in flight · ahead ${p.readAhead}${p.cfg.remote ? ' · remote' : ''}`);
    else row('cache', p.cfg && p.cfg.native ? 'native reader' : '-');
    const st = p.status && p.status();
    if (st) row('status', st.text);
    return { text: L.join('\n'), mark: nextMark };
  }

  return { formatStats, exactPixel, parseFragment, displayToSource, yuvAt, softFormat, vfSample };
})();

if (typeof module !== 'undefined') module.exports = VpeInspect;
