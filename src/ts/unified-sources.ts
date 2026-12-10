import * as fs from 'node:fs';
import type { HostToPage } from '../../media/wire/hostToPage';
import type { SubtitleFileWire } from '../../media/wire/hostToPage';
import { fireAndLog } from './best-effort';
import { messageOf } from './activation/errors';
import { fpsOr } from './frame-rate';

export const MAX_FRAME_REQUEST = 125;
const MAX_BLOCK = 8 * 1024 * 1024;

type Rec = Readonly<Record<string, unknown>>;
const recordOf = (x: unknown): Rec => (x && typeof x === 'object' ? (x as Rec) : {});
const field = (x: unknown, key: string): unknown => recordOf(x)[key];

/** The page connection a source posts to and logs through. */
export interface SourceIo {
  post(m: unknown): void;
  postRaw(m: HostToPage): void;
  log(m: string): void;
  onFail(err: unknown): void;
  readonly hidden?: boolean;
  readonly origin?: string | null;
  readonly transport?: string;
}

export interface ImageSequenceFiles {
  readonly files: string[];
  readonly dir: string;
  readonly name: string;
}

export interface SequenceFacts {
  readonly fps: number;
  readonly frames: number;
  readonly duration: number;
  readonly size: number;
}

export async function sequenceFacts(
  seq: ImageSequenceFiles,
  fps: number,
  stat: (f: string) => Promise<{ size: number }> = (f) => fs.promises.stat(f),
): Promise<SequenceFacts> {
  const rate = fpsOr(fps);
  const sample = seq.files.slice(0, 50);
  const sizes = await Promise.all(
    sample.map((f) =>
      stat(f).then(
        (s) => s.size,
        () => 0,
      ),
    ),
  );
  const size = sample.length ? Math.round((sizes.reduce((a, b) => a + b, 0) / sample.length) * seq.files.length) : 0;
  return { fps: rate, frames: seq.files.length, duration: seq.files.length / rate, size };
}

export interface SequenceDecoder {
  handle(m: unknown): Promise<void> | undefined;
  dispose(): void;
}

// Answer every index, empty when unreadable, or the frame player keeps the request in flight forever.
export function createSequenceDecoder(
  c: { readonly source?: unknown },
  io: SourceIo,
  o: { readonly readFile?: (f: string) => Promise<Uint8Array> } = {},
): SequenceDecoder {
  const listed = field(c.source, 'files');
  const files: string[] = Array.isArray(listed) ? listed : [];
  const readFile = o.readFile || ((f: string) => fs.promises.readFile(f));
  let disposed = false;
  let chain = Promise.resolve();
  return {
    handle(raw) {
      const m = recordOf(raw);
      const indices = m['indices'];
      if (disposed || !raw || m['type'] !== 'frames' || !Array.isArray(indices) || indices.length > MAX_FRAME_REQUEST)
        return undefined;
      const want: unknown[] = indices;
      const req = m['req'];
      const tag = typeof req === 'number' && Number.isSafeInteger(req) ? { req } : {};
      // Every slot, holes too (every() skips a sparse array's holes).
      for (let k = 0; k < want.length; k++) {
        const i = want[k];
        if (typeof i !== 'number' || !Number.isSafeInteger(i) || i < 0) return undefined;
      }
      const indexes = want as number[];
      const run = async () => {
        for (const i of indexes) {
          if (disposed) return;
          let data: Uint8Array = new Uint8Array(0);
          const f = files[i];
          if (f) {
            try {
              const b = await readFile(f);
              data = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
            } catch (e) {
              io.log(`frame ${i}: ${messageOf(e)}`);
            }
          }
          if (!disposed) io.postRaw({ type: 'frame', index: i, data, ...tag });
        }
      };
      chain = chain.then(run, run);
      return chain;
    },
    dispose() {
      disposed = true;
    },
  };
}

/** What ./urlsource inspect() learns of a URL. */
export interface UrlInfo {
  readonly kind: string;
  readonly url?: string;
  readonly size?: number;
  readonly rangeOk?: boolean;
  readonly text?: string;
}

export interface HlsVariant {
  readonly width: number;
  readonly height: number;
  readonly bandwidth: number;
  readonly codecs?: string;
  readonly subtitles?: string;
}

export interface HlsMedia {
  readonly type: string;
  readonly url?: string;
}

/** An HLS playlist and its chosen variant (./urlsource hlsOpen). */
export interface HlsPlan {
  readonly master: { readonly media: readonly HlsMedia[] } | null;
  readonly variants: readonly HlsVariant[];
  readonly variant?: HlsVariant | null;
  readonly auto: boolean;
  readonly index: number;
  readonly live?: boolean;
  readonly drm?: string | null;
}

export interface HlsSubtitle {
  readonly id?: string;
  readonly name: string;
  readonly lang?: string;
  readonly default?: boolean;
  readonly forced?: boolean;
  readonly text?: unknown;
  readonly error?: unknown;
}

/** A remote file the built-in decoder reads blocks of. */
export interface NetFile {
  readonly size: number;
  readonly duration?: number;
  read(pos: number, len: number): Promise<Uint8Array>;
  close(): void;
}

export interface HlsNetFile extends NetFile {
  open(onProgress: (n: number, all: number) => void): Promise<void>;
  readonly variant?: HlsVariant | null;
  readonly segments: number;
  readonly fmp4: boolean;
  readonly encrypted: boolean;
}

export type NetOptions = Readonly<Record<string, unknown>>;

/** The parts of ./urlsource a URL source uses; its infos and plans are the narrower handles read here. */
export interface UrlSource {
  redact(url: string): string;
  inspect(url: string, opts: NetOptions): Promise<UrlInfo>;
  hlsOpen(
    info: UrlInfo,
    opts: NetOptions,
    o: { pick: 'auto' | number; view: unknown; maxHeight: number },
  ): Promise<HlsPlan>;
  dashLive(text: string | undefined): unknown;
  streamStart(head: Uint8Array): number | null;
  hlsSubtitles(plan: HlsPlan, opts: NetOptions, o: { start: number | null }): Promise<HlsSubtitle[]>;
  readonly Protected: new (drm: string) => Error;
  readonly NeedsFfmpeg: new (why: string) => Error;
  readonly HlsFile: new (plan: HlsPlan, opts: NetOptions) => HlsNetFile;
  readonly HttpFile: new (info: UrlInfo, opts: NetOptions) => NetFile;
}

/** What ffprobe found; a live stream's duration is cleared before native playback. */
export interface UrlProbe {
  readonly video?: unknown;
  readonly audio?: unknown;
  duration?: number;
}

export interface UrlDecision {
  readonly use: string;
  readonly method?: string | null;
  readonly reason?: string;
}

/** A native ffmpeg decoder (src/native.js) for the URL. */
export interface InnerDecoder {
  handle(m: unknown): unknown;
  dispose(): void;
  setHidden?(on: boolean): void;
  lossy?(): boolean;
}

export interface UrlDeps<T = unknown, I = unknown> {
  readonly urlsource: UrlSource;
  netOpts(): NetOptions;
  tools(): Promise<T | null>;
  probe(t: T, input: I, signal: AbortSignal): Promise<UrlProbe | null>;
  ffInput(info: UrlInfo, plan: HlsPlan | null): I;
  decide(o: { t: T; pr: UrlProbe; stream: boolean; forced?: boolean }): UrlDecision;
  openNative(o: {
    t: T;
    pr: UrlProbe;
    d: UrlDecision;
    input: I;
    io: SourceIo;
    onFail: (err: unknown) => void;
  }): InnerDecoder;
  readonly view?: () => unknown;
  readonly builtinOnly?: () => boolean;
  readonly why?: () => string;
  readonly firstBytes?: (plan: HlsPlan, opts: NetOptions) => Promise<Uint8Array | null>;
  readonly planText?: (plan: HlsPlan) => string;
  readonly libavVariant?: string;
}

export interface UrlDecoder {
  handle(m: unknown): unknown;
  /** An empty answer is a read error. */
  readBlock(pos: number, len: number): Promise<Uint8Array | null>;
  setQuality(p: 'auto' | number): Promise<void> | undefined;
  setHidden(on: boolean): void;
  lossy(): boolean;
  dispose(): void;
}

const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
};

// The page's first messages are dropped while the URL is inspected: the 'libav' restart makes its player ask again.
export function createUrlDecoder<T, I>(
  c: { readonly label: string; readonly source?: unknown },
  io: SourceIo,
  deps: UrlDeps<T, I>,
): UrlDecoder {
  const U = deps.urlsource;
  const url = String(field(c.source, 'url') || '');
  let disposed = false;
  let abort: AbortController | null = null;
  let inner: InnerDecoder | null = null;
  let net: NetFile | null = null;
  let plan: HlsPlan | null = null;
  let pick: 'auto' | number = 'auto';
  let noNative = '';
  let live = false;
  let netFailed = false;
  let hlsSubs: { group: string; list: HlsSubtitle[] } | null = null;

  const toast = (text: string, ms?: number) => io.postRaw(ms ? { type: 'toast', text, ms } : { type: 'toast', text });
  const status = (text: string) => io.postRaw({ type: 'status', text });
  const fail = (e: unknown, hint?: string, action?: string | null) => {
    io.log(`error: ${messageOf(e)}`);
    io.postRaw({ type: 'error', message: messageOf(e), hint: hint || '', ...(action ? { action } : {}) });
  };

  function close(): void {
    if (abort) abort.abort();
    abort = null;
    if (inner) {
      inner.dispose();
      inner = null;
    }
    if (net) {
      net.close();
      net = null;
    }
  }

  function postStream(): void {
    if (!plan || !plan.master || plan.variants.length < 2 || live) {
      io.postRaw({ type: 'stream' });
      return;
    }
    io.postRaw({
      type: 'stream',
      quality: {
        pick: plan.auto ? 'auto' : plan.index,
        current: plan.index,
        variants: plan.variants.map((v, id) => ({
          id,
          width: v.width,
          height: v.height,
          bandwidth: v.bandwidth,
          codecs: String(v.codecs || '').slice(0, 80),
        })),
      },
    });
  }

  async function sendHlsSubs(signal: AbortSignal, file: HlsNetFile | null): Promise<void> {
    const p = plan;
    if (!p || !p.master || live || !p.master.media.some((m) => m.type === 'SUBTITLES' && m.url)) return;
    const opts = { ...deps.netOpts(), signal };
    try {
      const group = (p.variant && p.variant.subtitles) || '*';
      let subs = hlsSubs && hlsSubs.group === group ? hlsSubs.list : null;
      if (!subs) {
        let start: number | null = null;
        try {
          const head = file ? await file.read(0, 256 * 1024) : deps.firstBytes ? await deps.firstBytes(p, opts) : null;
          if (head) start = U.streamStart(head);
        } catch (e) {
          io.log(`HLS subtitles: no start time (${messageOf(e)})`);
        }
        if (signal.aborted) return;
        subs = await U.hlsSubtitles(p, opts, { start });
        if (signal.aborted) return;
        hlsSubs = { group, list: subs };
      }
      const files: SubtitleFileWire[] = subs
        .filter((x) => !x.error)
        .map((x) => ({
          id: x.id,
          name: `${x.name}.vtt`,
          title: x.name,
          lang: x.lang,
          stream: true,
          auto: !!x.default,
          flags: x.forced ? ['forced'] : [],
          data: new TextEncoder().encode(String(x.text)),
        }));
      if (files.length && !signal.aborted) io.postRaw({ type: 'subs', files, tracks: files });
    } catch (e) {
      if (!signal.aborted) io.log(`HLS subtitles: ${messageOf(e)}`);
    }
  }

  function startNative(t: T, pr: UrlProbe, d: UrlDecision, info: UrlInfo, signal: AbortSignal): void {
    if (live) pr.duration = 0;
    inner = deps.openNative({
      t,
      pr,
      d,
      input: deps.ffInput(info, plan),
      io,
      onFail: (err) => {
        if (disposed || signal.aborted) return;
        io.log(`native ffmpeg can't play this URL (${messageOf(err)}); trying the built-in decoder`);
        noNative = messageOf(err) || 'ffmpeg failed';
        fireAndLog(open(), 'URL reopen', (line) => io.log(line));
      },
    });
    postStream();
    io.postRaw({
      type: 'libav',
      meta: { size: 0, duration: 0, label: '', native: true, live: !!live, url: true, host: hostOf(url) },
    });
    fireAndLog(sendHlsSubs(signal, null), 'HLS subtitles', (line) => io.log(line));
  }

  async function open(): Promise<void> {
    close();
    const ctl = new AbortController();
    abort = ctl;
    const signal = ctl.signal;
    const stale = () => disposed || signal.aborted;
    const opts = { ...deps.netOpts(), signal };
    const red = U.redact(url);
    netFailed = false;
    status(`Connecting to ${hostOf(url)}…`);
    let info: UrlInfo;
    try {
      info = await U.inspect(url, opts);
    } catch (e) {
      if (!stale()) fail(e, `Could not open ${red}.`);
      return;
    }
    if (stale()) return;
    if (info.kind === 'html') {
      fail(
        new Error('This URL is a web page, not a video'),
        'Use a direct link to a video file (.mp4, .webm, .mkv…) or an HLS (.m3u8) / DASH (.mpd) stream. Video sites such as YouTube are not supported.',
      );
      return;
    }
    const stream = info.kind !== 'media';
    const t = noNative ? null : await deps.tools();
    if (stale()) return;
    try {
      if (info.kind === 'hls') {
        plan = await U.hlsOpen(info, opts, { pick, view: deps.view ? deps.view() : null, maxHeight: t ? 4320 : 1080 });
        live = !!plan.live;
      } else {
        plan = null;
        live = info.kind === 'dash' ? !!U.dashLive(info.text) : false;
      }
    } catch (e) {
      if (!stale()) fail(e, `Could not read the HLS playlist of ${red}.`);
      return;
    }
    if (stale()) return;
    const size = info.size;
    io.log(
      `url ${red}: ${info.kind}${live ? ' (live)' : ''}${info.kind === 'media' ? `, ${size !== undefined && Number.isFinite(size) ? `${size} bytes` : 'size unknown'}, ranges ${info.rangeOk ? 'yes' : 'no'}` : ''}${plan && deps.planText ? deps.planText(plan) : ''}`,
    );
    if (plan && plan.drm) {
      fail(
        new U.Protected(plan.drm),
        "DRM-protected video (SAMPLE-AES, FairPlay, Widevine, PlayReady) needs a licence and a content decryption module, which VS Code does not have; ffmpeg can't play it either. Streams encrypted with plain AES-128 play.",
      );
      return;
    }
    let pr: UrlProbe | null = null;
    let probeError = '';
    if (t) {
      status(`Reading ${stream ? 'the stream' : 'the video'} with ffmpeg…`);
      try {
        pr = await deps.probe(t, deps.ffInput(info, plan), signal);
      } catch (e) {
        probeError = messageOf(e);
        io.log(`ffprobe failed: ${probeError}`);
      }
      if (stale()) return;
      if (pr && !pr.video && !pr.audio) pr = null;
    }
    if (pr && t) {
      const d = deps.decide({ t, pr, stream });
      io.log(
        `decoder: ${d.use === 'native' ? `native ffmpeg (${String(d.method)})` : 'built-in'}: ${stream ? `${info.kind} stream` : String(d.reason)}`,
      );
      if (d.use === 'native') {
        startNative(t, pr, d, info, signal);
        return;
      }
    }
    try {
      if (info.kind === 'dash') throw new U.NeedsFfmpeg(live ? 'A live DASH stream' : 'A DASH stream');
      if (info.kind === 'hls' && plan) {
        // Chosen for native ffmpeg (no height cap) but played here: "Auto" again with the built-in decoder's cap.
        if (plan.auto && plan.variant && plan.variant.height > 1080) {
          plan = await U.hlsOpen(info, opts, { pick: 'auto', view: deps.view ? deps.view() : null, maxHeight: 1080 });
          if (stale()) return;
        }
        const hls = new U.HlsFile(plan, opts);
        try {
          await hls.open((n, all) => {
            if (!stale()) status(`Reading the HLS playlist… ${n} / ${all} segments`);
          });
          if (stale()) return;
          net = hls;
        } finally {
          if (net !== hls) hls.close();
        }
        const v = hls.variant;
        io.log(
          `HLS for the built-in decoder: ${hls.segments} ${hls.fmp4 ? 'fMP4' : 'MPEG-TS'} segments${hls.encrypted ? ' (AES-128, decrypted here)' : ''}, ${hls.size} bytes, ${Number(hls.duration || 0).toFixed(1)} s${v ? `, variant ${v.width}x${v.height} ${v.bandwidth} b/s` : ''}`,
        );
      } else {
        net = new U.HttpFile(info, opts);
      }
    } catch (e) {
      if (stale()) return;
      if (field(e, 'protected')) {
        fail(e, 'DRM-protected video needs a licence and a content decryption module, which VS Code does not have.');
        return;
      }
      // A file the built-in decoder can't read this way (no ranges, too large) still plays with ffmpeg.
      if (pr && t && !field(e, 'needsFfmpeg') && !(deps.builtinOnly && deps.builtinOnly())) {
        io.log(`the built-in decoder can't read it (${messageOf(e)}); native ffmpeg instead`);
        startNative(t, pr, deps.decide({ t, pr, stream, forced: true }), info, signal);
        return;
      }
      failUrl(e, t, probeError);
      return;
    }
    if (stale()) return;
    const file = net;
    io.log(`decoding with libav.js (${deps.libavVariant || 'vpe'}) over HTTP`);
    postStream();
    io.postRaw({
      type: 'libav',
      meta: { size: file.size, duration: file.duration || 0, label: '', url: true, native: false, host: hostOf(url) },
    });
    fireAndLog(sendHlsSubs(signal, U.HlsFile && file instanceof U.HlsFile ? file : null), 'HLS subtitles', (line) =>
      io.log(line),
    );
  }

  function failUrl(e: unknown, t: T | null, probeError: string): void {
    if (!field(e, 'needsFfmpeg')) {
      fail(e);
      return;
    }
    let hint = '';
    let action: string | null = null;
    const why = deps.why ? deps.why() : '';
    // ffprobe's and ffmpeg's own words may quote the URL (path, query tokens): the page gets a fixed sentence.
    if (probeError) {
      hint = 'ffmpeg could not open it either. Details are in the Video Preview Enhanced output.';
    } else if (noNative) {
      hint = 'Native ffmpeg failed on it. Details are in the Video Preview Enhanced output.';
    } else if (why) hint = why;
    else if (!t) {
      hint =
        'The built-in decoder plays direct video links (MP4, WebM, MKV…) and HLS VOD playlists (also AES-128 encrypted). Live HLS and DASH play with ffmpeg (one click, no admin rights).';
      action = 'setupFfmpeg';
    }
    io.log(messageOf(e));
    io.postRaw({
      type: 'error',
      message: `${String(field(e, 'why'))} needs native ffmpeg`,
      hint,
      ...(action ? { action } : {}),
    });
  }

  open().catch((e: unknown) => {
    if (!disposed) fail(e);
  });

  return {
    handle(m) {
      return inner ? inner.handle(m) : undefined;
    },
    async readBlock(pos, len) {
      const n = net;
      if (!n || !Number.isSafeInteger(pos) || pos < 0 || !(len > 0)) return null;
      try {
        const buf = await n.read(pos, Math.min(len, MAX_BLOCK));
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.length);
      } catch (e) {
        io.log(`read ${pos}+${len}: ${messageOf(e)}`);
        if (n === net && !netFailed) {
          netFailed = true;
          toast(`${c.label}: ${messageOf(e)}. Check the connection and open the URL again.`, 6000);
        }
        return new Uint8Array(0);
      }
    },
    setQuality(p) {
      if (!plan || !plan.master) return undefined;
      if (p !== 'auto' && !(Number.isInteger(p) && p >= 0 && p < plan.variants.length)) return undefined;
      if (p === (plan.auto ? 'auto' : plan.index)) return undefined;
      pick = p;
      const v = p === 'auto' ? null : plan.variants[p];
      io.log(`quality: ${v ? `${v.width}x${v.height} ${v.bandwidth} b/s` : 'auto'}, reloading`);
      return open();
    },
    setHidden(on) {
      if (inner && typeof inner.setHidden === 'function') inner.setHidden(on);
    },
    lossy: () => !!(inner && typeof inner.lossy === 'function' && inner.lossy()),
    dispose() {
      disposed = true;
      close();
    },
  };
}
