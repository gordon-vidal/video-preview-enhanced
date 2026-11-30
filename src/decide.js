'use strict';

const hwaccel = require('./hwaccel');

// The order's first method at least this much faster than the file needs wins over faster ones further down.
const COMFORT = 2;
// Below that, a method further down the order must be this much faster to replace an earlier one.
const HYSTERESIS = 1.3;
// postMessage: 140-180 MB/s measured (VS Code 1.146, busy Core Ultra laptop); the host spends ~5 ms per MB.
const TRANSPORT_BPS = 150e6;
// Frame server: 430-890 MB/s measured (VS Code 1.147, i7-9700K); playing 4K the webview takes 370-470 MB/s.
const FRAME_SERVER_BPS = 400e6;
// 4K 4:2:0 is 12.4 MB a frame: 30 fps fits FRAME_SERVER_BPS, 60 fps gets 1440p.
const FRAME_SERVER_HEIGHTS = [2160, 1440, 1080];
const FRAME_SERVER_HEIGHT = FRAME_SERVER_HEIGHTS[0];

function transportFps(v, maxHeight = 1080, transport = 'message') {
  const h = Math.min(v.height, maxHeight);
  const w = (v.width * h) / Math.max(1, v.height);
  return Math.round((transport === 'stream' ? FRAME_SERVER_BPS : TRANSPORT_BPS) / Math.max(1, w * h * 1.5));
}

function streamHeight(v) {
  if (!v || !(v.height > 0)) return FRAME_SERVER_HEIGHT;
  const fps = v.fps > 0 ? v.fps : 30;
  const last = FRAME_SERVER_HEIGHTS[FRAME_SERVER_HEIGHTS.length - 1];
  // (transportFps counts the size actually sent: a 1080p video at "2160" is sent at 1080p.)
  return FRAME_SERVER_HEIGHTS.find((h) => h === last || transportFps(v, h, 'stream') >= fps * 0.98);
}

function videoClass(v) {
  return hwaccel.classOf(v.codec, hwaccel.depthOf(v.pixFmt, v.codec), v.width, v.height);
}

function probeEntry(record, v) {
  if (!record || !record.results) return null;
  const cls = videoClass(v);
  const [fam, depth] = cls.split('/');
  const fams = [fam];
  if (/^(dnxhd|dnxhr|cfhd|hqx|v210)$/.test(fam)) fams.push('prores');
  const px = Math.max(1, v.width * v.height);
  const res = cls.split('/')[2];
  const other = res === '1080' ? '2160' : '1080';
  const candidates = [cls];
  for (const f of fams) for (const r of [res, other]) for (const d of [depth, depth === '8' ? '10' : '8']) candidates.push(`${f}/${d}/${r}`);
  for (const c of candidates) {
    const e = record.results[c];
    if (e && e.method) return { cls, from: c, scale: hwaccel.CLASS_PIXELS[c.split('/')[2]] / px, entry: e };
  }
  return null;
}

function nativeEstimate(record, v, gpu = true) {
  const p = probeEntry(record, v);
  if (!p) return null;
  const fps = v.fps || 30;
  const ok = p.entry.tried.filter((t) => t.ok && t.fps > 0 && (gpu || t.method === 'none'))
    .map((t) => ({ method: t.method, fps: t.fps * p.scale * hwaccel.bitrateFactor(t.method, p.entry.bpp, v) }));
  if (!ok.length) return null;
  let pick = ok.find((t) => t.fps >= fps * COMFORT);
  if (!pick) for (const t of ok) if (!pick || t.fps >= pick.fps * HYSTERESIS) pick = t;
  return { method: pick.method, fps: Math.round(pick.fps), factor: Math.round((pick.fps / fps) * 100) / 100, from: p.from };
}

// Not qsv: it can't fall back.
function defaultMethod(record, gpu = true) {
  if (!gpu) return 'none';
  if (!record || !record.results) return 'auto';
  const count = {};
  for (const [cls, r] of Object.entries(record.results)) {
    if (!r.method || !cls.endsWith('/1080')) continue;
    const m = r.method === 'qsv' ? (r.tried.find((t) => t.ok && t.method !== 'qsv') || {}).method : r.method;
    if (m) count[m] = (count[m] || 0) + 1;
  }
  const best = Object.entries(count).sort((a, b) => b[1] - a[1])[0];
  return best ? best[0] : 'none';
}

function builtinSpeed(speeds, v) {
  if (!speeds) return null;
  const s = speeds[videoClass(v)];
  return s && s.n > 0 ? s.ratio : null;
}

// VS Code allows only 8-bit 4:2:0 H.264 and VP8 in WebCodecs; 10-bit or 4:2:2 H.264 goes to WebAssembly.
function webcodecsPlays(v) {
  if (!v) return false;
  if (v.codec === 'vp8') return true;
  return v.codec === 'h264' && /^yuvj?420p$/.test(v.pixFmt || 'yuv420p');
}

// NVIDIA: cuda, scale_cuda converts on the GPU (4K HEVC 10-bit ~40 % of a core vs 115-135 % with dxva2/d3d11va).
function vendorMethod(hw) {
  if (!hw || !Array.isArray(hw.gpus)) return 'auto';
  const v = new Set(hw.gpus.map((g) => g.vendor));
  if (hw.os === 'win32' || hw.os === 'linux') {
    if (v.has('nvidia')) return 'cuda';
    if (hw.os === 'win32' && v.has('intel')) return 'qsv';
    // -hwaccel auto takes dxva2 here: 9-14 fps on the 4K PQ clip where d3d11va kept 30.
    if (hw.os === 'win32' && hw.gpus.length) return 'd3d11va';
  }
  return 'auto';
}

function nativeMethod(record, v, gpu, hw) {
  if (!gpu) return { method: 'none', est: null };
  if (!record || !record.results) return { method: vendorMethod(hw), est: null, guessed: true };
  const est = v ? nativeEstimate(record, v, gpu) : null;
  return { method: est ? est.method : defaultMethod(record, gpu), est };
}

function decide(ctx) {
  const builtin = (reason) => ({ use: 'builtin', method: null, reason });
  if (ctx.setting === 'builtin') return builtin('setting: built-in decoder');
  if (ctx.fullRes) return builtin('full resolution asked for (pixel tools)');
  if (!ctx.trusted) return builtin('Restricted Mode');
  if (!ctx.tools) return builtin('ffmpeg not installed');
  if (ctx.failed) return builtin('native ffmpeg failed on this file before');
  // Raw frames cross from the extension host: fine locally and in WSL, too much over SSH.
  if (ctx.remote && ctx.remote !== 'wsl') return builtin(`remote window (${ctx.remote}): raw frames would cross the network`);
  const gpu = ctx.gpu !== false;
  const v = ctx.video;
  if (ctx.setting === 'ffmpeg') {
    const n = nativeMethod(ctx.probe, v, gpu, ctx.hw);
    return { use: 'native', method: n.method, guessed: !!n.guessed, reason: 'setting: ffmpeg' };
  }
  if (!v) return builtin('no video stream');
  if (webcodecsPlays(v)) return builtin(`${v.codec === 'vp8' ? 'VP8' : '8-bit H.264'}: the editor's GPU decoder (WebCodecs)`);
  const { method, est, guessed } = nativeMethod(ctx.probe, v, gpu, ctx.hw);
  if (!est) {
    const why = !gpu ? 'gpuDecoding off' : !ctx.probe ? `GPU test not run yet: ${method === 'auto' ? "ffmpeg's own pick" : `${method} for this GPU`}` : `${videoClass(v)} not probed`;
    return { use: 'native', method, guessed: !!guessed, reason: `${videoClass(v)}: ffmpeg (${why})` };
  }
  const cap = transportFps(v, ctx.maxHeight, ctx.transport);
  const fps = Math.min(est.fps, cap);
  const capped = cap < est.fps ? `, capped by sending ${Math.min(v.height, ctx.maxHeight || 1080)}p frames to the editor` : '';
  return { use: 'native', method, reason: `${videoClass(v)}: ffmpeg ${method} ~${fps} fps (probe ${est.from}${capped})` };
}

const SPEED_KEY = 'videoPreviewEnhanced.builtinSpeed';

// Real-time samples count as 1: it kept up and may well be faster.
function recordSpeed(speeds, sample, now = Date.now()) {
  const cls = hwaccel.classOf(sample.codec, sample.depth, sample.width, sample.height);
  const ratio = sample.realtime ? Math.max(1, sample.ratio || 1) : sample.ratio;
  if (!(ratio > 0)) return speeds || {};
  const all = { ...(speeds || {}) };
  const prev = all[cls];
  const r = prev && prev.n > 0 ? prev.ratio * 0.7 + ratio * 0.3 : ratio;
  all[cls] = { ratio: Math.round(r * 1000) / 1000, n: Math.min(1000, (prev ? prev.n : 0) + 1), at: now };
  return all;
}

const HINT_KEY = 'videoPreviewEnhanced.setupHint';
const HINT_SLOW_SAMPLES = 2; // consecutive slow samples (about 3 s each) before the hint
// One sample this far below real time is enough: 4K HEVC/AV1/VP9 in WebAssembly run at 0.05-0.2x.
const HINT_HOPELESS = 0.5;
const SNOOZE_MS = 7 * 24 * 3600e3;

const BUILTIN_QUIET_MS = 30 * 24 * 3600 * 1000;

function shouldHint(ctx) {
  const h = ctx.hint || {};
  if (h.never) return false;
  if (h.snoozedUntil && ctx.now < h.snoozedUntil) return false;
  if (ctx.shownThisSession || ctx.toolsInstalled || ctx.remote || !ctx.trusted) return false;
  // "Don't Show Again" in the first-video popup is final (2026-11-20).
  const o = ctx.onboard;
  if (o && o.choice === 'builtin') return false;
  return ctx.slowRun >= HINT_SLOW_SAMPLES || (ctx.slowRun >= 1 && ctx.ratio > 0 && ctx.ratio < HINT_HOPELESS);
}

// Measured 2026-11-19 (i7-9700K, RTX 4070, ffmpeg 9.0.2, test/bench/run_bench.js); WASM is ~2x slower in VS Code.
const MEASURED_GAIN = {
  'hevc/8/1080': { cpu: 9.3, gpu: 11.4 },
  'hevc/10/1080': { cpu: 9.4, gpu: 15.3 },
  'hevc/10/2160': { cpu: 7.5, gpu: 27 },
  'av1/8/1080': { cpu: 16.5, gpu: 13.8 },
  'av1/10/1080': { cpu: 8.9, gpu: 7.3 },
  'av1/10/2160': { cpu: 10.3, gpu: 36 },
  'vp9/8/1080': { cpu: 13.8, gpu: 12 },
  'vp9/8/2160': { cpu: 14.1, gpu: 20.5 },
  'prores/10/1080': { cpu: 6.6, gpu: null },
  'mpeg2video/8/1080': { cpu: 8.6, gpu: 2.4 },
};

function measuredGain(sample) {
  const cls = hwaccel.classOf(sample.codec, sample.depth, sample.width, sample.height);
  if (MEASURED_GAIN[cls]) return { ...MEASURED_GAIN[cls], from: cls };
  const fam = cls.split('/')[0];
  const same = Object.entries(MEASURED_GAIN).filter(([c]) => c.split('/')[0] === fam);
  if (!same.length) return null;
  const low = (k) => Math.min(...same.map(([, g]) => g[k] || g.cpu));
  return { cpu: low('cpu'), gpu: low('gpu'), from: `${fam}, other sizes` };
}

function nativeGain(sample, probeRecord) {
  const fps = sample.fps || 30;
  const builtinFps = sample.ratio * fps;
  if (!(builtinFps > 0)) return null;
  const v = { codec: sample.codec, pixFmt: sample.depth > 8 ? 'yuv420p10le' : 'yuv420p', width: sample.width, height: sample.height, fps };
  const cap = transportFps(v);
  const est = probeRecord ? nativeEstimate(probeRecord, v) : null;
  if (est) { const f = Math.min(est.fps, cap); return { fps: f, gain: f / builtinFps, source: 'probe' }; }
  const g = measuredGain(sample);
  if (!g) return null;
  const best = Math.max(g.cpu, g.gpu || 0);
  // Real time is only claimed from the CPU number: which GPU decoders work differs per machine.
  return { fps: Math.min(builtinFps * g.cpu, cap), gain: best, cpu: g.cpu, gpu: g.gpu, source: 'table' };
}

const times = (x) => `${x >= 10 ? Math.round(x) : Math.round(x * 10) / 10}×`;

function hintText(sample, { mb, probeRecord } = {}) {
  const fps = sample.fps || 30;
  const shown = Math.max(0.1, sample.ratio * fps);
  const head = `${describe(sample)} plays at about ${shown >= 10 ? Math.round(shown) : shown.toFixed(1)} of ${Math.round(fps)} frames per second here.`;
  const size = `(≈${mb} MB, no admin needed)`;
  const g = nativeGain(sample, probeRecord);
  if (!g) return `${head} Set up ffmpeg ${size} to play it much faster on this computer.`;
  if (g.source === 'probe') {
    return g.fps >= fps ? `${head} Set up ffmpeg ${size}: plays smoothly here (about ${times(g.gain)} faster, tested on this computer).`
      : `${head} Set up ffmpeg ${size}: about ${times(g.gain)} faster here (tested on this computer).`;
  }
  const how = g.gpu && g.gpu > g.cpu * 1.2 ? `about ${times(g.gpu)} faster with a GPU (${times(g.cpu)} on CPU)` : `about ${times(g.cpu)} faster`;
  const rt = g.fps >= fps ? ', likely smooth here' : '';
  return `${head} Set up ffmpeg ${size}: ${how} on our test PC${rt}.`;
}

function afterHint(hint, answer, now = Date.now()) {
  const h = { ...(hint || {}), shownAt: now };
  if (answer === "Don't Show Again") h.never = true;
  else if (answer === 'Not now' || !answer) h.snoozedUntil = now + SNOOZE_MS;
  return h;
}

// The GPU test never runs by itself (docs/PRODUCT.md).
const PROBE_OFFER_KEY = 'videoPreviewEnhanced.gpuTestOffer';
const PROBE_OFFER_TEXT = 'This video is playing slower than normal. Test ffmpeg on this computer (about 20 seconds) to find the fastest way to play on your GPU?';
const PROBE_OFFER_RUN = 'Run test';
const PROBE_OFFER_LATER = 'Not now';
const PROBE_OFFER_NEVER = "Don't Show Again";

function shouldOfferProbe(ctx) {
  if (ctx.offer && ctx.offer.never) return false;
  if (ctx.shownThisSession || !ctx.toolsInstalled || ctx.probeRecord || ctx.gpu === false) return false;
  if (ctx.remote || !ctx.trusted || ctx.pending || ctx.running) return false;
  return ctx.slowRun >= HINT_SLOW_SAMPLES || (ctx.slowRun >= 1 && ctx.ratio > 0 && ctx.ratio < HINT_HOPELESS);
}

function afterProbeOffer(offer, answer, now = Date.now()) {
  const o = { ...(offer || {}), shownAt: now, answer: answer || 'dismissed' };
  if (answer === PROBE_OFFER_NEVER) o.never = true;
  return o;
}

function describe(s) {
  const names = { h264: 'H.264', hevc: 'HEVC', av1: 'AV1', vp9: 'VP9', vp8: 'VP8', prores: 'ProRes', mpeg2video: 'MPEG-2', vvc: 'VVC' };
  const px = s.width * s.height;
  const res = px > 2560 * 1440 ? '4K' : px > 1920 * 1088 ? `${s.height}p` : s.height >= 1000 ? '1080p' : `${s.height}p`;
  return `${names[s.codec] || String(s.codec).toUpperCase()} ${s.depth > 8 ? `${s.depth}-bit ` : ''}${res}`;
}

const ONBOARD_KEY = 'videoPreviewEnhanced.onboarding';
const ONBOARD_SETUP = 'Set up ffmpeg';
const ONBOARD_LATER = 'Not now';
const ONBOARD_BUILTIN = "Don't Show Again";
const ONBOARD_TEXT = 'Video Preview works best with ffmpeg: 4K, HDR, HEVC, AV1 and ProRes play smoothly on your GPU. Set it up now?';

function shouldOnboard(ctx) {
  if ((ctx.state && ctx.state.choice === 'builtin') || ctx.pending || ctx.shownThisSession) return false;
  if (!ctx.trusted || (ctx.remote && ctx.remote !== 'wsl')) return false;
  return !ctx.toolsInstalled;
}

function afterOnboard(answer, now = Date.now()) {
  const choice = answer === ONBOARD_SETUP ? 'ffmpeg' : answer === ONBOARD_BUILTIN ? 'builtin' : answer === ONBOARD_LATER ? 'later'
    : answer === 'had-ffmpeg' ? 'had-ffmpeg' : 'dismissed';
  return { at: now, choice };
}

// Earlier entries could include tool and spawn failures, so start with a fresh cache.
const FAILED_KEY = 'videoPreviewEnhanced.nativeRejectedMedia';

function failedBefore(list, file, st) {
  const e = list && list[file];
  return !!e && !!st && e.size === st.size && e.mtime === st.mtimeMs;
}

function addFailed(list, file, st, error, now = Date.now()) {
  const all = { ...(list || {}) };
  all[file] = { size: st.size, mtime: st.mtimeMs, at: now, error: String(error || '').slice(0, 300) };
  const keys = Object.keys(all).sort((a, b) => all[b].at - all[a].at);
  for (const k of keys.slice(100)) delete all[k];
  return all;
}

module.exports = {
  decide, webcodecsPlays, nativeEstimate, nativeMethod, vendorMethod, transportFps, streamHeight, FRAME_SERVER_HEIGHT, FRAME_SERVER_BPS, TRANSPORT_BPS, defaultMethod, probeEntry, videoClass, builtinSpeed,
  shouldOfferProbe, afterProbeOffer, PROBE_OFFER_KEY, PROBE_OFFER_TEXT, PROBE_OFFER_RUN, PROBE_OFFER_LATER, PROBE_OFFER_NEVER,
  recordSpeed, shouldHint, afterHint, describe, failedBefore, addFailed, nativeGain, hintText,
  BUILTIN_QUIET_MS, shouldOnboard, afterOnboard, ONBOARD_KEY, ONBOARD_SETUP, ONBOARD_LATER, ONBOARD_BUILTIN, ONBOARD_TEXT,
  SPEED_KEY, HINT_KEY, FAILED_KEY, HINT_SLOW_SAMPLES, HINT_HOPELESS, SNOOZE_MS, MEASURED_GAIN, measuredGain,
};
