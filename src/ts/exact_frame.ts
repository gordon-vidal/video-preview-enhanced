// Keep the last frame at or before T: in a VFR hold an accurate seek to T alone gives the NEXT frame.
// eslint-disable-next-line no-restricted-imports -- a binary PNG on stdout with a SIGTERM-then-SIGKILL grace: ProcessRunner buffers text
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { bestEffort } from './best-effort';
import { lowerPriority } from './ffmpeg';
import { fpsOr } from './frame-rate';

const TIMEOUT_MS = 20000;
const MAX_PNG_BYTES = 128 * 1024 * 1024; // 8K RGB24 PNG stays far below this
const URL_LIKE = /^[a-z][a-z0-9+.-]+:\/\//i; // two letters or more: C:\ is a drive
const HDR_TRANSFERS = new Set(['smpte2084', 'arib-std-b67']);

/** The probed video stream, as far as an exact frame reads it. */
export interface FrameVideo {
  readonly index?: number | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly fps?: number | undefined;
  readonly colorSpace?: string | null | undefined;
  readonly colorTransfer?: string | null | undefined;
}

export type ColorMatrix = 'bt2020' | 'bt709' | 'bt601' | 'smpte240m';

export interface ExactFrameArgOptions {
  readonly video?: FrameVideo | null | undefined;
  readonly rotation?: number | undefined;
  readonly index?: number | undefined;
  readonly window?: number | undefined;
}

export interface PngSize {
  readonly w: number;
  readonly h: number;
}

interface DataSource {
  on(event: 'data', listener: (chunk: Buffer) => void): unknown;
}

/** The part of an ffmpeg child process the grabber uses. */
export interface FrameProcess {
  readonly pid?: number | undefined;
  readonly stdout: DataSource;
  readonly stderr: DataSource;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'close', listener: (code: number | null) => void): unknown;
  kill(signal?: NodeJS.Signals): unknown;
}

export interface FrameSpawnOptions {
  readonly windowsHide: boolean;
  readonly stdio: ['ignore', 'pipe', 'pipe'];
}

export type FrameSpawn = (command: string, args: string[], options: FrameSpawnOptions) => FrameProcess;

export interface ExactFrameGrabberOptions {
  readonly spawn?: FrameSpawn | undefined;
  readonly log?: ((message: string) => void) | undefined;
  readonly timeoutMs?: number | undefined;
  readonly killGraceMs?: number | undefined;
}

export interface GrabRequest {
  readonly tools: { readonly ffmpeg: string; readonly legacy?: boolean | undefined };
  readonly file: string;
  readonly t: number;
  readonly video: FrameVideo | null | undefined;
  readonly rotation?: number | undefined;
  readonly page: number;
  readonly isCurrent: (page: number) => boolean;
}

export interface GrabResult {
  readonly png?: Buffer;
  readonly w?: number;
  readonly h?: number;
  readonly matrix?: ColorMatrix;
  readonly error?: string;
  readonly cancelled?: boolean;
  readonly stale?: boolean;
}

/** One ffmpeg run: `empty` when it found no frame in its window, so a wider one is tried. */
type AttemptResult = GrabResult & { readonly empty?: boolean };

interface Run {
  abort(): void;
}

const isInteger = (value: unknown): value is number => Number.isInteger(value);

export function matrixFor(video: FrameVideo | null | undefined): ColorMatrix {
  const cs = String(video?.colorSpace || '');
  if (/^bt2020/.test(cs)) return 'bt2020';
  if (cs === 'bt709') return 'bt709';
  if (cs === 'bt470bg' || cs === 'smpte170m') return 'bt601';
  if (cs === 'smpte240m') return 'smpte240m';
  // Same rule as the player (media/engine.js matrixBySize): HD by either side.
  return video && ((video.width ?? NaN) >= 1280 || (video.height ?? NaN) >= 720) ? 'bt709' : 'bt601';
}

export function rotationFilters(rotation: unknown): string[] {
  const r = (((Math.round(Number(rotation) / 90) * 90) % 360) + 360) % 360;
  if (r === 90) return ['transpose=1'];
  if (r === 180) return ['hflip', 'vflip'];
  if (r === 270) return ['transpose=2'];
  return [];
}

// HDR stays on the canvas: its tone mapping is the page's.
export function unsupported(file: unknown, video: FrameVideo | null | undefined): string | null {
  if (typeof file !== 'string' || !file || URL_LIKE.test(file))
    return 'only video files can give an exact frame, not URLs';
  if (!video) return 'no video stream';
  if (HDR_TRANSFERS.has(String(video.colorTransfer || '')))
    return 'HDR video is shown tone mapped; the exact frame is not available for it';
  return null;
}

export function exactFrameArgs(file: string, t: number, o: ExactFrameArgOptions = {}): string[] {
  const video: FrameVideo = o.video || {};
  const index = isInteger(video.index) ? video.index : isInteger(o.index) ? o.index : 0;
  const time = Math.max(0, Number(t) || 0) + 0.0005; // rounding of the page's time must not skip the frame
  const ss = Math.max(0, time - (o.window || 0.1));
  // Leave room for reordered frames while bounding the input consumed before reverse emits.
  const inputDuration = (time - ss + 0.5).toFixed(4);
  const vf = [
    `select=lte(t\\,${(time - ss).toFixed(4)})`,
    'reverse',
    ...rotationFilters(o.rotation || 0),
    `scale=in_color_matrix=${matrixFor(video)}:flags=accurate_rnd+full_chroma_int`,
    'format=rgb24',
  ];
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-noautorotate',
    '-protocol_whitelist',
    'file',
    ...(ss > 0 ? ['-ss', ss.toFixed(4)] : []),
    '-t',
    inputDuration,
    '-i',
    file,
    '-map',
    `0:${index}`,
    '-an',
    '-sn',
    '-dn',
    '-frames:v',
    '1',
    '-vf',
    vf.join(','),
    '-f',
    'image2pipe',
    '-c:v',
    'png',
    '-compression_level',
    '1',
    '-',
  ];
}

export function windows(video: FrameVideo | null | undefined): number[] {
  const fps = fpsOr(video?.fps);
  return [2 / fps + 0.01, 2, 30];
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function pngSize(buf: Buffer | null | undefined): PngSize | null {
  if (!buf || buf.length < 24 || !buf.subarray(0, 8).equals(PNG_MAGIC)) return null;
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

const nodeSpawn: FrameSpawn = (command, args, options) => spawn(command, args, options);

export class ExactFrameGrabber {
  readonly spawn: FrameSpawn;
  readonly log: (message: string) => void;
  readonly timeoutMs: number;
  readonly killGraceMs: number;
  run: Run | null = null;
  /** Bumped by every request and cancel: a retry loop of an older one stops. */
  seq = 0;
  disposed = false;

  constructor(opts: ExactFrameGrabberOptions = {}) {
    this.spawn = opts.spawn || nodeSpawn;
    this.log = opts.log || (() => {});
    this.timeoutMs = opts.timeoutMs || TIMEOUT_MS;
    this.killGraceMs = opts.killGraceMs || 2000;
  }

  cancel(): void {
    this.seq++;
    if (this.run) this.run.abort();
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
  }

  grab(req: GrabRequest): Promise<GrabResult> {
    this.cancel();
    const token = ++this.seq;
    const bad =
      unsupported(req.file, req.video) ||
      (!Number.isFinite(req.t) || req.t < 0 ? 'bad time' : null) ||
      (this.disposed ? 'closed' : null);
    if (bad) return Promise.resolve({ error: bad });
    return this.attempts(req, token);
  }

  private async attempts(req: GrabRequest, token: number): Promise<GrabResult> {
    for (const window of windows(req.video)) {
      if (token !== this.seq || this.disposed) return { cancelled: true };
      const r = await this.once(req, window);
      if (!r.empty) return r.png ? { ...r, matrix: matrixFor(req.video) } : r;
    }
    return { error: 'no source frame at or before this time' };
  }

  private once(req: GrabRequest, window: number): Promise<AttemptResult> {
    return new Promise((resolve) => {
      const proc = lowerPriority(
        this.spawn(
          req.tools.ffmpeg,
          exactFrameArgs(req.file, req.t, { video: req.video, rotation: req.rotation, window }),
          { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
        ),
      );
      const parts: Buffer[] = [];
      let got = 0;
      let err = '';
      let over = false;
      let ended = false;
      let closed = false;
      let grace: AbortController | null = null;
      const timeout = new AbortController();
      const done = (r: AttemptResult): void => {
        if (ended) return;
        ended = true;
        timeout.abort();
        if (this.run === me) this.run = null;
        // A reload replaced the page while ffmpeg ran: its picture must not reach the new one.
        resolve(r.png && !req.isCurrent(req.page) ? { stale: true } : r);
      };
      // SIGTERM first; a wedged ffmpeg (POSIX) gets SIGKILL shortly after, until it has closed.
      const kill = (): void => {
        bestEffort(() => proc.kill());
        if (closed || grace) return;
        grace = new AbortController();
        delay(this.killGraceMs, undefined, { signal: grace.signal, ref: false }).then(
          () => {
            if (!closed) bestEffort(() => proc.kill('SIGKILL'));
          },
          () => {},
        );
      };
      const me: Run = {
        abort: () => {
          kill();
          done({ cancelled: true });
        },
      };
      this.run = me;
      delay(this.timeoutMs, undefined, { signal: timeout.signal }).then(
        () => {
          if (ended) return;
          kill();
          done({ error: 'timed out' });
        },
        () => {},
      );
      proc.stdout.on('data', (d) => {
        got += d.length;
        if (got > MAX_PNG_BYTES) {
          over = true;
          kill();
          return;
        }
        parts.push(d);
      });
      proc.stderr.on('data', (d) => {
        if (err.length < 2000) err += String(d);
      });
      proc.on('error', (e) => done({ error: e.message }));
      proc.on('close', (code) => {
        closed = true;
        grace?.abort();
        if (over) {
          done({ error: 'frame too large' });
          return;
        }
        const png = Buffer.concat(parts, got);
        const size = pngSize(png);
        if (!size) {
          if (err) this.log(`exact frame at ${req.t.toFixed(3)} s: ${err.trim().slice(0, 300)}`);
          done(code === 0 && !err.trim() ? { empty: true } : { error: 'ffmpeg gave no picture at this time' });
          return;
        }
        done({ png, w: size.w, h: size.h });
      });
    });
  }
}
