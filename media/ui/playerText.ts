export const SPEEDS: readonly number[] = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
export const PANEL_SPEEDS: readonly number[] = [0.5, 1, 1.5, 2];
export const SPEED_MIN = 0.25;
export const SPEED_MAX = 4;
export const SPEED_STEP = 0.05;

export type NavSize = 'frame' | number;
export type StepSize = 'frame' | 'frames5' | number;

export const NAV: readonly NavSize[] = ['frame', 1, 5, 10, 30];
export const STEP_SIZES: readonly StepSize[] = ['frame', 'frames5', 1, 5, 10];

export const speedText = (v: number | string): string => `${+Number(v).toFixed(2)}×`;
/** 0.25–4× in 0.05 steps: the range where timestretch.js keeps the pitch, so the sound never drops out. */
export const clampRate = (r: number | string): number => Math.min(SPEED_MAX, Math.max(SPEED_MIN, Math.round(Number(r) * 20) / 20));

export function presetRate(r: number | string, dir: number): number {
  const v = Number(r);
  if (dir > 0) return SPEEDS.find((p) => p > v + 1e-6) ?? SPEEDS[SPEEDS.length - 1]!;
  for (let i = SPEEDS.length - 1; i >= 0; i--) if (SPEEDS[i]! < v - 1e-6) return SPEEDS[i]!;
  return SPEEDS[0]!;
}

export const navName = (v: NavSize): string => (v === 'frame' ? '1 frame' : `${v} s`);
export const stepName = (v: StepSize): string => (v === 'frame' ? '1 frame' : v === 'frames5' ? '5 frames' : `${v} s`);
export const stepBadge = (v: StepSize): string => (v === 'frame' ? '1f' : v === 'frames5' ? '5f' : `${v}s`);

export interface StepPrefs {
  readonly stepSize?: StepSize | null;
  readonly stepButtons?: string;
  readonly jump: { readonly ctrl: NavSize };
}

export const stepSizeOf = (p: StepPrefs): StepSize =>
  (p.stepSize !== undefined && p.stepSize !== null ? p.stepSize : p.stepButtons === 'jump' ? p.jump.ctrl : 'frame');
export const stepAmount = (v: StepSize): { n: number } | { s: number } =>
  (v === 'frame' ? { n: 1 } : v === 'frames5' ? { n: 5 } : { s: Number(v) });

const isMac = (): boolean => /Mac/i.test((typeof navigator !== 'undefined' && navigator.platform) || '');

export interface StepTips {
  readonly back: string;
  readonly fwd: string;
  readonly backLabel: string;
  readonly fwdLabel: string;
}

export function stepTips(p: StepPrefs): StepTips {
  const ctrl = isMac() ? 'Cmd' : 'Ctrl';
  if (p.stepSize !== undefined && p.stepSize !== null && p.stepSize !== 'frame') {
    const what = stepName(p.stepSize);
    return {
      back: `Back ${what}  (size: badge above)`, fwd: `Forward ${what}  (size: badge above)`,
      backLabel: `Back ${what}`, fwdLabel: `Forward ${what}`,
    };
  }
  if (p.stepSize !== 'frame' && p.stepButtons === 'jump') {
    const n = p.jump.ctrl;
    const what = n === 'frame' ? 'one frame' : `${n} s`;
    return {
      back: `Back ${what}  (${ctrl}+←; size in settings)`, fwd: `Forward ${what}  (${ctrl}+→; size in settings)`,
      backLabel: `Back ${what}`, fwdLabel: `Forward ${what}`,
    };
  }
  return { back: 'Previous frame  ,', fwd: 'Next frame  .', backLabel: 'Previous frame', fwdLabel: 'Next frame' };
}

const VCODEC: Readonly<Record<string, string>> = {
  h264: 'H.264 (AVC)', hevc: 'HEVC (H.265)', av1: 'AV1', vp9: 'VP9', vp8: 'VP8', mpeg2video: 'MPEG-2', mpeg1video: 'MPEG-1',
  mpeg4: 'MPEG-4 Part 2', msmpeg4v3: 'MPEG-4 (DivX 3)', prores: 'Apple ProRes', dnxhd: 'Avid DNxHD / DNxHR', mjpeg: 'Motion JPEG',
  wmv1: 'Windows Media Video 7', wmv2: 'Windows Media Video 8', wmv3: 'Windows Media Video 9', vc1: 'VC-1', theora: 'Theora',
  ffv1: 'FFV1 (lossless)', h263: 'H.263', flv1: 'Sorenson Spark (FLV)', cfhd: 'GoPro CineForm', hap: 'HAP', png: 'PNG frames', rawvideo: 'uncompressed',
};
const ACODEC: Readonly<Record<string, string>> = {
  aac: 'AAC', mp3: 'MP3', mp2: 'MPEG audio layer 2', opus: 'Opus', vorbis: 'Vorbis', flac: 'FLAC (lossless)', alac: 'Apple Lossless',
  ac3: 'Dolby Digital (AC-3)', eac3: 'Dolby Digital Plus (E-AC-3)', truehd: 'Dolby TrueHD', dts: 'DTS', wmav2: 'Windows Media Audio',
  wmapro: 'Windows Media Audio Pro', pcm_s16le: 'PCM (uncompressed)', pcm_s24le: 'PCM 24-bit (uncompressed)', pcm_f32le: 'PCM float (uncompressed)', pcm_s16be: 'PCM (uncompressed)',
};
const plainV = (c: string | undefined): string => (c && VCODEC[c]) || (c ? String(c).toUpperCase() : 'unknown');
const plainA = (c: string | undefined): string => (c && ACODEC[c]) || (/^pcm_/.test(c || '') ? 'PCM (uncompressed)' : c ? String(c).toUpperCase() : 'unknown');
const CH: Readonly<Record<number, string>> = { 1: 'mono', 2: 'stereo', 3: '2.1', 6: '5.1 surround', 7: '6.1 surround', 8: '7.1 surround' };
const rateText = (bps: number): string =>
  (bps >= 1e6 ? `about ${bps >= 1e7 ? Math.round(bps / 1e6) : (bps / 1e6).toFixed(1)} Mb/s` : `about ${Math.round(bps / 1e3)} kb/s`);
const sizeText = (b: number): string =>
  (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b >= 1e6 ? `${(b / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1e3))} KB`);

function durText(t: number): string {
  if (!(t > 0)) return '';
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = Math.round(t % 60);
  if (h) return `${h} h ${m} min`;
  if (m) return `${m} min${s ? ` ${s} s` : ''}`;
  return t < 10 ? `${+t.toFixed(1)} s` : `${s} s`;
}

function resLabel(w: number, h: number): string {
  const big = Math.max(w, h * 16 / 9);
  if (big >= 7600) return '8K';
  if (big >= 3800) return '4K';
  if (big >= 2500) return '1440p';
  if (big >= 1900) return '1080p';
  if (big >= 1260) return '720p';
  if (big >= 840) return '480p';
  return '';
}

const fpsText = (f: number): string => `${+Number(f).toFixed(Math.abs(f - Math.round(f)) < 0.005 ? 0 : 2)} frames per second`;

export interface QualityVariant {
  readonly id: number;
  readonly width?: number;
  readonly height?: number;
  readonly bandwidth: number;
}

export interface QualityState {
  readonly variants: readonly QualityVariant[];
  readonly current: number | null;
  readonly pick: 'auto' | number;
}

export interface QualityRow {
  readonly id: 'auto' | number;
  readonly label: string;
  readonly sub: string;
  readonly checked: boolean;
}

const variantName = (v: QualityVariant): string =>
  (v.height ? `${v.height}p` : v.bandwidth ? rateText(v.bandwidth).replace(/^about /, '') : `Variant ${v.id + 1}`);

export function qualityRows(q: QualityState): QualityRow[] {
  const cur = q.variants.find((v) => v.id === q.current);
  const seen = new Set<string>();
  const list = [...q.variants].sort((a, b) => (b.height || 0) - (a.height || 0) || b.bandwidth - a.bandwidth).filter((v) => {
    const k = `${v.width}x${v.height}@${v.bandwidth}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const named = new Map<string, number>();
  for (const v of list) named.set(variantName(v), (named.get(variantName(v)) || 0) + 1);
  return [
    { id: 'auto', label: 'Auto', sub: cur && q.pick === 'auto' ? variantName(cur) : '', checked: q.pick === 'auto' },
    ...list.map((v) => ({
      id: v.id, label: variantName(v),
      sub: [(named.get(variantName(v)) || 0) > 1 || v.height ? rateText(v.bandwidth).replace(/^about /, '') : '',
        v.width && v.height ? `${v.width} × ${v.height}` : ''].filter(Boolean).join(' · '),
      checked: q.pick === v.id,
    })),
  ];
}

export function qualityLabel(q: QualityState): string {
  const cur = q.variants.find((v) => v.id === q.current);
  return q.pick === 'auto' ? `Auto${cur ? ` (${variantName(cur)})` : ''}` : cur ? variantName(cur) : '';
}

export interface DecoderStreamInfo {
  readonly video?: {
    readonly codec?: string; readonly width?: number; readonly height?: number; readonly sourceWidth?: number;
    readonly sourceHeight?: number; readonly depth?: number; readonly pixFmt?: string; readonly colorTrc?: number; readonly bitRate?: number;
  } | null;
  readonly audio?: {
    readonly codec?: string; readonly channels?: number; readonly sourceChannels?: number; readonly sampleRate?: number;
    readonly sourceRate?: number; readonly bitRate?: number;
  } | null;
  readonly transcode?: { readonly label?: string; readonly locked?: number } | null;
  readonly method?: string;
}

export interface FactsInput {
  readonly name: string;
  readonly size?: number;
  readonly duration?: number;
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
  readonly info?: DecoderStreamInfo | null;
  readonly vmode?: string;
  readonly amode?: string;
  readonly native?: boolean;
  readonly remoteStream?: boolean;
  readonly frames?: boolean;
  readonly hasSound?: boolean;
  readonly tracks?: { readonly audio?: number; readonly sub?: number };
  readonly subFiles?: number;
  readonly stream?: { readonly host: string; readonly live?: boolean; readonly variant?: { readonly width: number; readonly height: number; readonly bandwidth: number } | null } | null;
}

export interface Facts {
  readonly title: string;
  readonly sub: string;
  readonly rows: Array<[string, string]>;
}

/** What a decoder without its own facts (engine.facts) still tells: codec, rate, length and the view. */
export function basicFacts(c: { readonly name: string; readonly codec?: string; readonly fps?: number }, maxFrame: number, tiles: number,
  fmt: (frame: number) => string): Facts {
  const video = [c.codec, `${c.fps || 24} fps`].filter(Boolean);
  return {
    title: c.name, sub: video.join(' · '),
    rows: [['Video', video.join(', ')], ['Duration', `${fmt(maxFrame)} (${maxFrame + 1} frames)`], ['View', tiles > 1 ? `Compare (${tiles} videos)` : 'Single video']],
  };
}

export function facts(o: FactsInput): Facts {
  const info: DecoderStreamInfo = o.info || {};
  const v = info.video || null;
  const a = info.audio || null;
  const rows: Array<[string, string]> = [];
  const w = o.width || (v && (v.sourceWidth || v.width)) || 0;
  const h = o.height || (v && (v.sourceHeight || v.height)) || 0;
  if (w && h) {
    const rl = resLabel(w, h);
    rows.push(['Picture', `${w} × ${h}${rl ? ` (${rl})` : ''}${o.fps ? `, ${fpsText(o.fps)}` : ''}`]);
  }
  if (v) {
    const pix = v.pixFmt || '';
    const depth = v.depth || (/1[02]le|1[02]be|p010|p016/.test(pix) ? (/12/.test(pix) ? 12 : 10) : 8);
    const hdr = v.colorTrc === 16 ? 'HDR (PQ / HDR10)' : v.colorTrc === 18 ? 'HDR (HLG)' : 'standard range (SDR)';
    rows.push(['Quality', `${hdr}, ${depth}-bit colour`]);
    const total = o.size && o.duration ? (o.size * 8) / o.duration : 0;
    const br = v.bitRate && v.bitRate > 0 ? rateText(v.bitRate) : total > 0 ? `${rateText(total)} (whole file)` : '';
    rows.push(['Video', `${plainV(v.codec)}${br ? `, ${br}` : ''}`]);
  } else if (!o.frames) rows.push(['Video', 'none (sound only)']);
  if (a) {
    const ch = a.sourceChannels || a.channels;
    const sr = a.sourceRate || a.sampleRate;
    rows.push(['Sound', [plainA(a.codec), ch ? CH[ch] || `${ch} channels` : '', sr ? `${+(sr / 1000).toFixed(1)} kHz` : '',
      a.bitRate && a.bitRate > 0 ? rateText(a.bitRate) : ''].filter(Boolean).join(', ')]);
  } else if (!o.frames || o.hasSound === false) rows.push(['Sound', 'none']);
  const tr = o.tracks || {};
  const na = tr.audio !== undefined ? tr.audio : a ? 1 : 0;
  const ns = (tr.sub || 0) + (o.subFiles || 0);
  rows.push(['Tracks', `${na === 0 ? 'no sound' : na === 1 ? '1 audio' : `${na} audio`} · ${ns === 0 ? 'no subtitles' : ns === 1 ? '1 subtitle' : `${ns} subtitles`}`]);
  let by: string | undefined;
  if (info.transcode && info.transcode.label) {
    by = String(info.transcode.label);
    if (Number(info.transcode.locked) > 0) by += `, resolution fixed at ${Number(info.transcode.locked)}p for this video`;
  } else if (o.remoteStream) by = 'ffmpeg on the remote machine, sent as H.264 to your GPU';
  else if (o.native) by = info.method && info.method !== 'none' ? `your GPU (${info.method}), through ffmpeg` : 'ffmpeg, on the processor';
  else if (o.frames) by = 'the built-in image decoder';
  else if (o.vmode === 'webcodecs') by = 'your GPU (built into VS Code)';
  else if (o.vmode === 'soft') by = 'the built-in decoder (WebAssembly, on the processor)';
  else if (o.amode === 'webcodecs' || o.amode === 'soft') by = 'the built-in decoder';
  if (by) rows.push(['Played by', by]);
  const st = o.stream;
  const sub = st ? [st.host, st.live ? 'live stream' : 'stream', st.live ? '' : durText(o.duration || 0)] : [o.size ? sizeText(o.size) : '', durText(o.duration || 0)];
  if (st && st.variant) {
    rows.push(['Stream', `HLS variant ${st.variant.width && st.variant.height ? `${st.variant.width} × ${st.variant.height}, ` : ''}${rateText(st.variant.bandwidth)}`]);
  }
  return { title: o.name || '', sub: sub.filter(Boolean).join(' · '), rows };
}

export interface KeyGroup {
  readonly title: string;
  readonly rows: ReadonlyArray<readonly [string, string, string?]>;
}

export function keyGroups(p: { readonly compare?: unknown; readonly jump: { readonly arrow: NavSize; readonly shift: NavSize; readonly ctrl: NavSize } }): KeyGroup[] {
  const ctrlName = isMac() ? 'Cmd' : 'Ctrl';
  if (p.compare) {
    return [
      { title: 'Playback', rows: [['Play / pause (all)', 'Space', 'K'], ['Click a video', 'Play / pause'], [`Speed −/+ ${SPEED_STEP}`, 'Shift+<', 'Shift+>'], ['Loop', 'R'], ['A–B range start / end', 'A', 'B']] },
      { title: 'Seek', rows: [[`Back / forward ${navName(p.jump.arrow)}`, '←', '→'], [`Back / forward ${navName(p.jump.shift)}`, 'Shift+←', 'Shift+→'], [`Back / forward ${navName(p.jump.ctrl)}`, `${ctrlName}+←`, `${ctrlName}+→`], ['Back / forward 10 s', 'J', 'L'], ['Start / end', 'Home', 'End']] },
      { title: 'Frames', rows: [['Previous / next frame (all videos)', ',', '.'], ['Copy view', `${ctrlName}+C`], ['Time / timecode / frames', 'click the time']] },
      { title: 'Sound', rows: [['Volume ±5 %', '↑', '↓'], ['Mute', 'M']] },
      { title: 'Compare', rows: [['Nudge the video under the pointer', '−', '+'], ['Swap sides (2 videos)', 'X'], ['Add videos by clicking them in the Explorer', 'Shift+D']] },
      { title: 'View and help', rows: [['Fullscreen', 'F'], ['Picture size (all videos)', 'Z'], ['Zoom (all videos)', `${ctrlName}+wheel`], ['About these videos', 'I'], ['This list', '?'], ['Close menus', 'Esc']] },
    ];
  }
  return [
    { title: 'Playback', rows: [['Play / pause', 'Space', 'K'], ['Click the picture', 'Play / pause'], [`Speed −/+ ${SPEED_STEP}`, 'Shift+<', 'Shift+>'], ['Loop', 'R'], ['A–B range start / end', 'A', 'B'], ['Clear the A–B range', 'Backspace']] },
    { title: 'Seek', rows: [[`Back / forward ${navName(p.jump.arrow)}`, '←', '→'], [`Back / forward ${navName(p.jump.shift)}`, 'Shift+←', 'Shift+→'], [`Back / forward ${navName(p.jump.ctrl)}`, `${ctrlName}+←`, `${ctrlName}+→`], ['Back / forward 10 s', 'J', 'L'], ['Start / end', 'Home', 'End'], ['Jump to 0–90 %', '0…9']] },
    { title: 'Frames', rows: [['Previous / next frame', ',', '.'], ['Copy frame', `${ctrlName}+C`], ['Save frame as PNG', 'S'], ['Copy timestamp', 'T'], ['Go to frame or time', `${ctrlName}+G`], ['Time / timecode / frames', 'click the time']] },
    { title: 'Sound', rows: [['Volume ±5 %', '↑', '↓'], ['Mute', 'M'], ['Next audio track', 'Shift+A']] },
    { title: 'View', rows: [['Fullscreen', 'F'], ['Subtitles on / off', 'C'], ['About this video', 'I'], ['Picture size: Fit, Fill, Stretch, 100 %', 'Z'], ['Zoom in / out', '+', '-'], ['Zoom at the pointer', `${ctrlName}+wheel`]] },
    { title: 'Tools', rows: [['Scopes', 'W'], ['Pixel inspector', 'X'], ['Codec X-ray', 'Shift+X'], ['Stats', 'Shift+I'], ['Previous / next keyframe', '{', '}']] },
    { title: 'Files and help', rows: [['Next / previous video in folder', 'Shift+N', 'Shift+P'], ['Compare with the next video clicked in the Explorer', 'Shift+D'], ['Compare by dropping a video here', 'Shift+drag'], ['This list', '?'], ['Close menus', 'Esc']] },
  ];
}

export interface RemoteChipInput {
  readonly remote?: boolean;
  readonly active?: boolean;
  readonly height?: number;
  readonly transcode?: {
    readonly adaptingDir?: 'down' | 'up' | null;
    readonly h?: number;
    readonly maxKbps?: number;
    readonly locked?: number;
    readonly tier?: number;
    readonly label?: string;
  } | null;
}

export interface RemoteChipState {
  readonly visible: boolean;
  readonly text: string;
  readonly title: string;
  readonly ariaLabel: string;
  readonly adapting: boolean;
}

export function remoteChipState(o: RemoteChipInput | null | undefined): RemoteChipState {
  if (!o || !o.remote || !o.active) return { visible: false, text: '', title: '', ariaLabel: '', adapting: false };
  const tc = o.transcode || {};
  const dir = tc.adaptingDir === 'down' ? 'down' : tc.adaptingDir === 'up' ? 'up' : null;
  const h = Number(tc.h || o.height) || 0;
  const res = h > 0 ? `${h}p` : '';
  const kbps = Number(tc.maxKbps) || 0;
  const rate = kbps >= 1000 ? `${+(kbps / 1000).toFixed(1)} Mb/s` : kbps > 0 ? `${Math.round(kbps)} kb/s` : '';
  const locked = Number(tc.locked) > 0;
  const lowered = !locked && (tc.tier || 0) > 0;
  let text: string;
  let ariaLabel: string;
  if (dir && !locked) {
    text = `Live · Adapting ${dir === 'down' ? '↓' : '↑'}`;
    ariaLabel = `Live transcode adapting quality ${dir}. Open Live transcode settings`;
  } else {
    text = ['Live', res ? (lowered ? `${res} ↓` : res) : '', rate].filter(Boolean).join(' · ');
    ariaLabel = `Live transcode active${res ? `, ${res}` : ''}${lowered ? ' (adapted down)' : ''}${locked ? ' (fixed resolution)' : ''}${rate ? `, max ${rate}` : ''}. Open Live transcode settings`;
  }
  const fixed = locked ? `. Resolution fixed at ${Number(tc.locked)}p for this video` : '';
  const title = `${tc.label || 'Live transcode active'}${fixed}. Click to adjust resolution, mode or max bitrate`;
  return { visible: true, text, title, ariaLabel, adapting: !!((dir && !locked) || lowered) };
}

/** Must match src/transcode_policy.js RESOLUTIONS. */
export const TRANSCODE_HEIGHTS: readonly number[] = [2160, 1440, 1080, 720, 480, 360];

/** `source` 0: unknown; `current` 0: Auto. */
export function resolutionChoices(source: number, current: number): Array<{ h: number; label: string }> {
  const top = source > 0 ? source : 1080;
  const hs = TRANSCODE_HEIGHTS.filter((h) => h <= top || h === current);
  return [{ h: 0, label: 'Auto' }, ...hs.map((h) => ({ h, label: `${h}p` }))];
}
