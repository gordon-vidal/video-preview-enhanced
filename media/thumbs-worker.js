'use strict';

const AVMEDIA_TYPE_VIDEO = 0;
const AV_PKT_FLAG_KEY = 1;
const AV_PIX_FMT_RGBA = 26;
const SWS_BILINEAR = 2;
const BLOCK = 1 << 20;
const MAX_PACKETS = 400;
const MAX_BETWEEN = 3000;
const HW_QUEUE = 16;
const HW_FLUSH_MS = 10e3;

let libav = null;
let fmt = 0;
let pkt = 0;
const V = { idx: -1, c: 0, pkt: 0, frame: 0, tb: [1, 1], sws: 0, swsKey: '', dst: 0 };
const HW = { conf: null, why: '' };
const known = new Set(); // keyframe times main already has (main says when it drops one)
let cancelBelow = 0; // requests with a smaller id are stale

const post = (m, transfer) => self.postMessage(m, transfer || []);
const log = (msg) => post({ type: 'log', msg: `thumbs: ${msg}` });

let chain = Promise.resolve();
const serial = (fn) => (chain = chain.then(fn, fn));

self.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'block') {
    if (libav) libav.ff_block_reader_dev_send('in', m.pos, m.data.byteLength ? m.data : null);
    return;
  }
  // Acted on between libav calls so leaving the bar stops the scan.
  if (m.type === 'cancel') { cancelBelow = Math.max(cancelBelow, m.below); return; }
  if (m.type === 'forget') { known.delete(m.kt); return; }
  serial(async () => {
    try {
      switch (m.type) {
        case 'init': return await init(m);
        case 'open': return await open(m);
        case 'thumb': return await thumb(m);
        default: return undefined;
      }
    } catch (err) {
      post({ type: 'error', where: m.type, id: m.id, message: String(err && err.message || err) });
      return undefined;
    }
  });
};

// libav.js instantiates the wasm by URL: answer that one call from the page's shared Module (failure: the URL path).
function useSharedModule(mod) {
  if (!mod || typeof WebAssembly.instantiateStreaming !== 'function') return () => {};
  const orig = WebAssembly.instantiateStreaming;
  WebAssembly.instantiateStreaming = async function (source, imports) {
    WebAssembly.instantiateStreaming = orig;
    try { return { module: mod, instance: await WebAssembly.instantiate(mod, imports) }; } catch (e) { return orig.call(WebAssembly, source, imports); }
  };
  return () => { if (WebAssembly.instantiateStreaming !== orig) WebAssembly.instantiateStreaming = orig; };
}

async function init(m) {
  self.LibAV = {};
  importScripts(m.loader);
  const restore = useSharedModule(m.wasmModule);
  try {
    libav = await self.LibAV.LibAV({ noworker: true, nothreads: true, toImport: m.toImport, wasmurl: m.wasmurl, variant: m.variant });
  } finally { restore(); }
  post({ type: 'ready' });
}

const f64 = (lo, hi) => libav.i64tof64(lo || 0, hi || 0);
const noTs = (lo, hi) => lo === undefined || (lo === libav.AV_NOPTS_VALUE_LO && hi === libav.AV_NOPTS_VALUE_HI);

async function open(m) {
  libav.onblockread = (name, pos, len) => post({ type: 'read', pos, len: Math.max(len, BLOCK) });
  await libav.mkblockreaderdev('in', m.size);
  let streams;
  [fmt, streams] = await libav.ff_init_demuxer_file('in');
  pkt = await libav.av_packet_alloc();
  for (const s of streams) {
    if (s.codec_type !== AVMEDIA_TYPE_VIDEO || V.idx >= 0) continue;
    const cp = await libav.ff_copyout_codecpar(s.codecpar);
    const name = await libav.avcodec_get_name(s.codec_id);
    // Must match decoder-worker.js: cover art is not the video.
    const coverArt = /^(png|bmp|gif)$/.test(name) || (name === 'mjpeg' && s.duration_time_base <= 1);
    if (cp.width > 0 && !coverArt) { V.idx = s.index; V.tb = [s.time_base_num, s.time_base_den]; V.codec = name; }
  }
  if (V.idx < 0) { post({ type: 'opened', ok: false, why: 'no video stream' }); return; }
  for (const s of streams) {
    if (s.index === V.idx) continue;
    await libav.AVStream_discard_s(await libav.AVFormatContext_streams_a(fmt, s.index), 48); // AVDISCARD_ALL
  }
  const st = streams.find((s) => s.index === V.idx);
  [, V.c, V.pkt, V.frame] = await libav.ff_init_decoder(st.codec_id, { codecpar: st.codecpar, time_base: V.tb });
  const r = await libav.av_opt_set(V.c, 'skip_frame', 'nokey', 0);
  if (r < 0) log(`skip_frame not set (${r})`);
  V.dst = await libav.av_frame_alloc();
  const d = await libav.AVFormatContext_duration(fmt);
  const st0 = await libav.AVFormatContext_start_time(fmt);
  if (m.hw) await hwOpen(m.hw);
  post({ type: 'opened', ok: true, hw: !!HW.conf, hwWhy: HW.why, codec: V.codec, duration: d > 0 && d < 1e15 ? d / 1e6 : 0, start: st0 > 0 && st0 < 1e15 ? st0 / 1e6 : 0 });
}

async function hwOpen(conf) {
  if (typeof VideoDecoder !== 'function') { HW.why = 'no VideoDecoder in workers'; return; }
  const c = { ...conf, hardwareAcceleration: 'prefer-hardware' };
  try {
    const r = await VideoDecoder.isConfigSupported(c);
    if (r.supported) HW.conf = r.config || c; else HW.why = `${c.codec} not supported`;
  } catch (e) { HW.why = String(e && e.message || e); }
}

function packetTime(p) {
  if (!noTs(p.pts, p.ptshi)) return f64(p.pts, p.ptshi) * V.tb[0] / V.tb[1];
  if (!noTs(p.dts, p.dtshi)) return f64(p.dts, p.dtshi) * V.tb[0] / V.tb[1];
  return null;
}

async function seekTo(t, mode) {
  const [lo, hi] = libav.f64toi64(Math.max(0, Math.round(t * 1e6)));
  return mode === 'min' ? libav.avformat_seek_file_min(fmt, -1, lo, hi, 0) : libav.avformat_seek_file_max(fmt, -1, lo, hi, 0);
}

async function keyAfter(t) {
  const landed = await seekTo(t + 1e-6, 'min');
  if (landed < 0) return null;
  for (let n = 0; n < MAX_PACKETS; n++) {
    const [res, packets] = await libav.ff_read_frame_multi(fmt, pkt, { limit: 1 });
    const key = (packets[V.idx] || []).find((p) => p.flags & AV_PKT_FLAG_KEY);
    if (key) { const k = packetTime(key); return k !== null && k > t ? { p: key, t: k } : null; }
    if (res === libav.AVERROR_EOF || (res < 0 && res !== -libav.EAGAIN)) return null;
  }
  return null;
}

async function thumb(m) {
  if (m.mode === 'between') { await between(m); return; }
  if (m.mode === 'sweep') { await sweep(m); return; }
  const t0 = Date.now();
  const stale = () => m.id < cancelBelow;
  if (stale()) { post({ type: 'thumb', id: m.id, cancelled: true }); return; }
  let frames = [];
  let kt = null;
  let kp;
  let kn;
  let covered = false;
  let late = null;
  const decodeKey = async (p) => {
    if (kt !== null && known.has(kt)) { post({ type: 'thumb', id: m.id, kt, kp, kn, covered, known: true, ms: Date.now() - t0 }); return false; }
    frames = await libav.ff_decode_multi(V.c, V.pkt, V.frame, [p], { fin: true, ignoreErrors: true, copyoutFrame: 'ptr' });
    await libav.avcodec_flush_buffers(V.c);
    return true;
  };
  // Formats without an index (MPEG-PS/TS, some MKV) can land past the keyframe: step back, finally to the start.
  for (let back = 0, tries = 0; !frames.length && tries < 6; tries++) {
    const t = m.t - back;
    const landed = await seekTo(Math.max(0, t), t > 0 ? 'max' : 'min');
    if (landed < 0 && t > 0) await seekTo(t, 'min');
    await libav.avcodec_flush_buffers(V.c);
    for (let n = 0; n < MAX_PACKETS && !frames.length; n++) {
      if (stale()) { post({ type: 'thumb', id: m.id, cancelled: true }); return; }
      const [res, packets] = await libav.ff_read_frame_multi(fmt, pkt, { limit: 1 });
      const atEnd = res === libav.AVERROR_EOF || (res < 0 && res !== -libav.EAGAIN);
      const key = (packets[V.idx] || []).filter((p) => p.flags & AV_PKT_FLAG_KEY);
      if (key.length) {
        const p = key[0];
        const pt = packetTime(p);
        if (pt !== null && pt > m.t + 1e-6 && t > 0) {
          if (!late || pt < late.t) late = { p, t: pt };
          break;
        }
        kt = pt;
        covered = tries === 0 && landed >= 0 && kt !== null && kt <= m.t;
        let use = p;
        if (m.mode === 'near' && covered) {
          kp = kt;
          const after = await keyAfter(Math.max(kt, m.t));
          kn = after ? after.t : undefined;
          if (after && after.t - m.t < m.t - kt) { use = after.p; kt = after.t; }
        }
        if (!await decodeKey(use)) return;
      }
      if (atEnd) break;
    }
    if (t <= 0) break;
    back = back * 2 + 2;
  }
  if (!frames.length && late) {
    kt = late.t;
    if (!await decodeKey(late.p)) return;
  }
  if (!frames.length) { post({ type: 'thumb', id: m.id, kt: null, ms: Date.now() - t0 }); return; }
  try {
    const out = await scale(frames[0], m.w, m.h);
    if (kt === null) kt = out.t;
    if (kt !== null) known.add(kt);
    post({ type: 'thumb', id: m.id, kt, kp, kn, covered, w: out.w, h: out.h, data: out.data, ms: Date.now() - t0 }, [out.data.buffer]);
  } finally {
    for (const f of frames) await libav.av_frame_free_js(f);
  }
}

async function setCheap(on) {
  await libav.av_opt_set(V.c, 'skip_frame', on ? 'noref' : 'nokey', 0);
  await libav.av_opt_set(V.c, 'skip_loop_filter', on ? 'all' : 'default', 0);
  await libav.av_opt_set(V.c, 'flags2', on ? '+fast' : '-fast', 0);
}

async function frameTime(f) {
  const lo = await libav.AVFrame_pts(f);
  const hi = await libav.AVFrame_ptshi(f);
  return noTs(lo, hi) ? null : f64(lo, hi) * V.tb[0] / V.tb[1];
}

async function between(m) {
  const t0 = Date.now();
  const stale = () => m.id < cancelBelow;
  const cancelled = () => post({ type: 'thumb', id: m.id, cancelled: true });
  if (stale()) { cancelled(); return; }
  await setCheap(true);
  let keep = 0;
  let keepT = null;
  let kp;
  let n = 0;
  let past = false;
  const take = async (frames) => {
    for (const f of frames) {
      const ft = await frameTime(f);
      if (ft !== null && ft <= m.t + 1e-6 && (keepT === null || ft >= keepT)) {
        if (keep) await libav.av_frame_free_js(keep);
        keep = f;
        keepT = ft;
      } else {
        if (ft !== null && ft > m.t + 1e-6) past = true;
        await libav.av_frame_free_js(f);
      }
    }
  };
  try {
    // Formats without an index can land past the keyframe: step back.
    for (let back = 0, tries = 0; tries < 6; tries++) {
      const t = m.t - back;
      const landed = await seekTo(Math.max(0, t), t > 0 ? 'max' : 'min');
      if (landed < 0 && t > 0) await seekTo(t, 'min');
      await libav.avcodec_flush_buffers(V.c);
      kp = undefined;
      let missed = false;
      for (let i = 0; i < MAX_BETWEEN && !past && !missed; i++, n++) {
        if (stale()) { cancelled(); return; }
        const [res, packets] = await libav.ff_read_frame_multi(fmt, pkt, { limit: 1 });
        const atEnd = res === libav.AVERROR_EOF || (res < 0 && res !== -libav.EAGAIN);
        const vp = [];
        let pt = null;
        for (const p of packets[V.idx] || []) {
          pt = packetTime(p);
          if ((p.flags & AV_PKT_FLAG_KEY) && pt !== null && pt <= m.t + 1e-6) {
            if (kp !== undefined) { await libav.avcodec_flush_buffers(V.c); vp.length = 0; }
            kp = pt;
          } else if (kp === undefined) {
            if (pt !== null && pt > m.t + 1e-6) missed = true;
            continue;
          }
          vp.push(p);
        }
        // Packets 2 s past the target: any reordering is shorter, so the frame at the target is out.
        const end = atEnd || (kp !== undefined && pt !== null && pt > m.t + 2);
        if (vp.length || end) await take(await libav.ff_decode_multi(V.c, V.pkt, V.frame, vp, { fin: end, ignoreErrors: true, copyoutFrame: 'ptr' }));
        if (end) break;
      }
      if (kp !== undefined || !missed || t <= 0) break;
      back = back * 2 + 2;
    }
    if (!keep) { post({ type: 'thumb', id: m.id, kt: null, kp, exact: true, frames: n, ms: Date.now() - t0 }); return; }
    const out = await scale(keep, m.w, m.h);
    post({ type: 'thumb', id: m.id, kt: keepT, kp, exact: true, frames: n, w: out.w, h: out.h, data: out.data, ms: Date.now() - t0 }, [out.data.buffer]);
  } finally {
    if (keep) await libav.av_frame_free_js(keep);
    await libav.avcodec_flush_buffers(V.c);
    await setCheap(false);
  }
}

function picker(m) {
  const a = m.t - 0.001;
  let k = 0;
  const pk = {
    done: false,
    /** @param {number | null} ft */
    want(ft) {
      if (pk.done || ft === null || ft < a + k * m.step) return false;
      if (ft >= m.to) { pk.done = true; return false; }
      k = Math.floor((ft - a) / m.step) + 1;
      if (a + k * m.step >= m.to) pk.done = true;
      return true;
    },
  };
  return pk;
}

async function sweep(m) {
  const t0 = Date.now();
  if (m.id < cancelBelow) { post({ type: 'thumb', id: m.id, cancelled: true }); return; }
  let hwFailed;
  if (m.hw && HW.conf) {
    const r = await sweepWith(m, hwSink);
    if (!r.failed) { reply(m, r, t0, { gpu: 'webcodecs' }); return; }
    hwFailed = r.failed;
    HW.conf = null;
    log(`preview decoder failed (${hwFailed}); sweeps in software from now on`);
  }
  await setCheap(true);
  try { reply(m, await sweepWith(m, swSink), t0, hwFailed ? { hwFailed } : {}); } finally { await setCheap(false); }
}

function reply(m, r, t0, extra) {
  if (r.cancelled) { post({ type: 'thumb', id: m.id, cancelled: true }); return; }
  const ms = Date.now() - t0;
  const pics = r.pics;
  if (!pics.length) { post({ type: 'thumb', id: m.id, kt: null, frames: r.n, end: r.atEnd, ms, ...extra }); return; }
  const pic = (x) => (x.bmp ? { kt: x.kt, bmp: x.bmp } : { kt: x.kt, data: x.data });
  post({ type: 'thumb', id: m.id, ...pic(pics[0]), w: r.size.w, h: r.size.h, more: pics.slice(1).map(pic), frames: r.n, end: r.atEnd, ms, ...extra },
    pics.map((x) => x.bmp || x.data.buffer));
}

async function sweepWith(m, makeSink) {
  const pick = picker(m);
  const sink = makeSink(m, pick);
  const stale = () => m.id < cancelBelow;
  let n = 0;
  let atEnd = false;
  let ok = false;
  try {
    // Formats without an index can land past the keyframe: step back.
    for (let back = 0, tries = 0; tries < 6; tries++) {
      const t = m.t - back;
      const landed = await seekTo(Math.max(0, t), t > 0 ? 'max' : 'min');
      if (landed < 0 && t > 0) await seekTo(t, 'min');
      await sink.reset();
      let started = false;
      let missed = false;
      while (!pick.done && !missed) {
        if (stale()) return { cancelled: true };
        const [res, packets] = await libav.ff_read_frame_multi(fmt, pkt, { limit: 1 });
        atEnd = res === libav.AVERROR_EOF || (res < 0 && res !== -libav.EAGAIN);
        const vp = [];
        let pt = null;
        for (const p of packets[V.idx] || []) {
          pt = packetTime(p);
          if (!started) {
            const past = t > 0 && pt !== null && pt > m.t + 1e-6;
            if (past) { missed = true; break; }
            if (!(p.flags & AV_PKT_FLAG_KEY)) continue;
          }
          started = true;
          vp.push(p);
        }
        if (missed) break;
        n += vp.length;
        // Packets 2 s past the stretch: any reordering is shorter.
        const end = atEnd || (pt !== null && pt > m.to + 2);
        if (vp.length || end) await sink.push(vp, end);
        if (end) break;
      }
      if (!missed) break;
      back = back * 2 + 2;
    }
    await sink.finish();
    if (stale()) return { cancelled: true };
    ok = true;
    return { pics: sink.pics, size: sink.size, n, atEnd };
  } catch (e) {
    if (!sink.hw) throw e;
    return { failed: String(e && e.message || e) };
  } finally {
    await sink.close();
    if (!ok) for (const x of sink.pics) if (x.bmp) x.bmp.close();
  }
}

function swSink(m, pick) {
  const s = {
    hw: false, pics: [], size: null,
    reset: () => libav.avcodec_flush_buffers(V.c),
    async push(vp, end) {
      const frames = await libav.ff_decode_multi(V.c, V.pkt, V.frame, vp, { fin: end, ignoreErrors: true, copyoutFrame: 'ptr' });
      for (const f of frames) {
        try {
          const ft = pick.done ? null : await frameTime(f);
          if (!pick.want(ft)) continue;
          const out = await scale(f, m.w, m.h);
          s.size = { w: out.w, h: out.h };
          s.pics.push({ kt: ft, data: out.data });
        } finally { await libav.av_frame_free_js(f); }
      }
    },
    finish: async () => {},
    close: () => libav.avcodec_flush_buffers(V.c),
  };
  return s;
}

// The timeout covers decoders without a 'dequeue' event.
const dequeued = (dec) => new Promise((r) => {
  const tm = setTimeout(r, 20);
  dec.addEventListener('dequeue', () => { clearTimeout(tm); r(); }, { once: true });
});

const within = (p, ms, what) => {
  let tm;
  const late = new Promise((_, no) => { tm = setTimeout(() => no(new Error(`${what} took over ${ms} ms`)), ms); });
  return Promise.race([p, late]).finally(() => clearTimeout(tm));
};

// A VideoDecoder of its own per sweep (never playback's), closed after it, so nothing holds the GPU decoder.
function hwSink(m, pick) {
  let dec = null;
  let err = null;
  const pending = new Set();
  const close = () => { if (dec && dec.state !== 'closed') dec.close(); };
  const s = {
    hw: true, pics: [], size: null,
    async reset() {
      close();
      dec = new VideoDecoder({
        output: (vf) => {
          const ft = vf.timestamp / 1e6;
          if (err || !pick.want(ft)) { vf.close(); return; }
          const b = fit(vf.displayWidth, vf.displayHeight, m.w, m.h);
          const p = createImageBitmap(vf, { resizeWidth: b.w, resizeHeight: b.h, resizeQuality: 'low' }).then((bmp) => {
            s.pics.push({ kt: ft, bmp });
            s.size = b;
          }, (e) => { err = err || e; }).finally(() => { vf.close(); pending.delete(p); });
          pending.add(p);
        },
        error: (e) => { err = err || e; },
      });
      dec.configure(HW.conf);
    },
    async push(vp) {
      for (const p of vp) {
        const t = packetTime(p);
        if (t === null) throw new Error('a packet without a time');
        while (dec.decodeQueueSize >= HW_QUEUE && !err) await dequeued(dec);
        if (err) throw err;
        dec.decode(new EncodedVideoChunk({ type: p.flags & AV_PKT_FLAG_KEY ? 'key' : 'delta', timestamp: Math.round(t * 1e6), data: p.data }));
      }
      if (err) throw err;
    },
    async finish() {
      if (!pick.done && m.id >= cancelBelow) await within(dec.flush(), HW_FLUSH_MS, 'flush');
      await Promise.all([...pending]);
      if (err) throw err;
      s.pics.sort((x, y) => x.kt - y.kt);
    },
    async close() { close(); await Promise.all([...pending]); },
  };
  return s;
}

function fit(dw, dh, boxW, boxH) {
  const aspect = dw / dh;
  let w = boxW;
  let h = Math.round(w / aspect);
  if (h > boxH) { h = boxH; w = Math.round(h * aspect); }
  return { w: Math.max(2, w & ~1), h: Math.max(2, h & ~1) };
}

async function scale(src, boxW, boxH) {
  const sw = await libav.AVFrame_width(src);
  const sh = await libav.AVFrame_height(src);
  const sf = await libav.AVFrame_format(src);
  const sarN = await libav.AVFrame_sample_aspect_ratio_num(src);
  const sarD = await libav.AVFrame_sample_aspect_ratio_den(src);
  const sar = sarN > 0 && sarD > 0 ? sarN / sarD : 1;
  const { w, h } = fit(sw * sar, sh, boxW, boxH);
  const key = `${sw}x${sh}:${sf}>${w}x${h}`;
  if (key !== V.swsKey) {
    if (V.sws) await libav.sws_freeContext(V.sws);
    V.sws = await libav.sws_getContext(sw, sh, sf, w, h, AV_PIX_FMT_RGBA, SWS_BILINEAR, 0, 0, 0);
    V.swsKey = key;
    if (!V.sws) throw new Error(`no scaler for format ${sf}`);
  }
  await libav.av_frame_unref(V.dst);
  await libav.AVFrame_width_s(V.dst, w);
  await libav.AVFrame_height_s(V.dst, h);
  await libav.AVFrame_format_s(V.dst, AV_PIX_FMT_RGBA);
  const r = await libav.sws_scale_frame(V.sws, V.dst, src);
  if (r < 0) throw new Error(`scale failed (${r})`);
  const out = await libav.ff_copyout_frame_video_packed(V.dst);
  const lo = await libav.AVFrame_pts(src);
  const hi = await libav.AVFrame_ptshi(src);
  return { w, h, data: out.data, t: noTs(lo, hi) ? null : f64(lo, hi) * V.tb[0] / V.tb[1] };
}
