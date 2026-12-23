import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  ExactFrameGrabber,
  exactFrameArgs,
  matrixFor,
  pngSize,
  rotationFilters,
  unsupported,
  windows,
} from '../../src/ts/exact_frame';
import type { FrameSpawnOptions, FrameVideo, GrabRequest } from '../../src/ts/exact_frame';

const PNG_1x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/** A fake ffmpeg: the test decides when and what it writes; a wedged one ignores SIGTERM. */
class FakeProc extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly signals: string[] = [];
  readonly pid = undefined;
  wedged = false;

  constructor(
    readonly args: string[],
    readonly options: FrameSpawnOptions,
  ) {
    super();
  }

  kill(signal?: NodeJS.Signals): void {
    this.signals.push(signal ?? 'SIGTERM');
    if (!this.wedged || signal === 'SIGKILL') setImmediate(() => this.emit('close', null));
  }

  picture(png: Buffer = PNG_1x1): void {
    this.stdout.emit('data', png);
    this.emit('close', 0);
  }
}

interface Rig {
  readonly grabber: ExactFrameGrabber;
  readonly procs: FakeProc[];
  readonly log: ReturnType<typeof vi.fn<(m: string) => void>>;
}

function rig(opts: { timeoutMs?: number; killGraceMs?: number; onSpawn?: (p: FakeProc) => void } = {}): Rig {
  const procs: FakeProc[] = [];
  const log = vi.fn<(m: string) => void>();
  const grabber = new ExactFrameGrabber({
    log,
    timeoutMs: opts.timeoutMs,
    killGraceMs: opts.killGraceMs,
    spawn: (_cmd, args, options) => {
      const p = new FakeProc(args, options);
      procs.push(p);
      opts.onSpawn?.(p);
      return p;
    },
  });
  return { grabber, procs, log };
}

const request = (over: Partial<GrabRequest> = {}): GrabRequest => ({
  tools: { ffmpeg: 'ffmpeg' },
  file: 'clip.mp4',
  t: 1.5,
  video: { index: 0, width: 1920, height: 1080 },
  page: 1,
  isCurrent: () => true,
  ...over,
});

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function last(procs: readonly FakeProc[]): FakeProc {
  const p = procs.at(-1);
  if (!p) throw new Error('nothing spawned');
  return p;
}

describe('matrixFor', () => {
  it.each<[FrameVideo | null, string]>([
    [{ colorSpace: 'bt2020nc', height: 2160 }, 'bt2020'],
    [{ colorSpace: 'bt2020c' }, 'bt2020'],
    [{ colorSpace: 'bt709', height: 480 }, 'bt709'],
    [{ colorSpace: 'bt470bg', height: 1080 }, 'bt601'],
    [{ colorSpace: 'smpte170m', height: 1080 }, 'bt601'],
    [{ colorSpace: 'smpte240m' }, 'smpte240m'],
    [{ colorSpace: '', height: 1080 }, 'bt709'],
    [{ colorSpace: null, width: 1920, height: 600 }, 'bt709'],
    [{ colorSpace: '', width: 640, height: 480 }, 'bt601'],
    [{}, 'bt601'],
    [null, 'bt601'],
  ])('%o is %s', (video, matrix) => {
    expect(matrixFor(video)).toBe(matrix);
  });
});

describe('rotationFilters', () => {
  it.each<[unknown, string[]]>([
    [0, []],
    [90, ['transpose=1']],
    [180, ['hflip', 'vflip']],
    [270, ['transpose=2']],
    [-90, ['transpose=2']],
    [450, ['transpose=1']],
    [89, ['transpose=1']],
    ['180', ['hflip', 'vflip']],
    [NaN, []],
    [undefined, []],
  ])('%s degrees', (rotation, filters) => {
    expect(rotationFilters(rotation)).toEqual(filters);
  });
});

describe('unsupported', () => {
  it('refuses URLs, non-files, missing video and HDR', () => {
    expect(unsupported('https://x/y.mp4', { height: 10 })).toMatch(/not URLs/);
    expect(unsupported('', { height: 10 })).toMatch(/not URLs/);
    expect(unsupported(42, { height: 10 })).toMatch(/not URLs/);
    expect(unsupported('/v/a.mp4', null)).toBe('no video stream');
    expect(unsupported('/v/a.mp4', { colorTransfer: 'smpte2084' })).toMatch(/HDR/);
    expect(unsupported('/v/a.mp4', { colorTransfer: 'arib-std-b67' })).toMatch(/HDR/);
  });

  it('accepts local paths, Windows drives too', () => {
    expect(unsupported('C:\\v\\a.mp4', { height: 10 })).toBeNull();
    expect(unsupported('/v/a.mp4', { colorTransfer: 'bt709' })).toBeNull();
  });
});

describe('exactFrameArgs', () => {
  it('seeks a window before t and keeps the last frame at or before it', () => {
    const a = exactFrameArgs('a b.mp4', 12.3456, { video: { index: 2, height: 1080, colorSpace: 'bt709' } });
    expect(a.slice(a.indexOf('-ss'), a.indexOf('-ss') + 6)).toEqual([
      '-ss',
      '12.2461',
      '-t',
      '0.6000',
      '-i',
      'a b.mp4',
    ]);
    expect(a[a.indexOf('-map') + 1]).toBe('0:2');
    const vf = a[a.indexOf('-vf') + 1];
    expect(vf).toBe(
      String.raw`select=lte(t\,0.1000),reverse,scale=in_color_matrix=bt709:flags=accurate_rnd+full_chroma_int,format=rgb24`,
    );
    expect(a).toContain('-noautorotate');
    expect(a).toContain('png');
    expect(a.slice(0, 7)).toEqual([
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-noautorotate',
      '-protocol_whitelist',
      'file',
    ]);
    expect(a.at(-1)).toBe('-');
  });

  it('starts at the file start without a seek near t = 0', () => {
    const a = exactFrameArgs('f.mp4', 0);
    expect(a).not.toContain('-ss');
    expect(a.slice(a.indexOf('-i') - 2, a.indexOf('-i'))).toEqual(['-t', '0.5005']);
    expect(a[a.indexOf('-map') + 1]).toBe('0:0');
    expect(exactFrameArgs('f.mp4', -3)).toEqual(a);
    expect(exactFrameArgs('f.mp4', Number.NaN)).toEqual(a);
  });

  /**
   * The picture the arguments select among `pts`: ffmpeg counts time from the `-ss` point in the stream's own ticks
   * (whole microseconds here), `select` keeps the pictures up to its limit and `reverse` puts the last of them first.
   * test/engine/frames_pts_step.js checks real ffmpeg against the dense cases.
   */
  const answered = (t: number, pts: readonly number[]): number | undefined => {
    const a = exactFrameArgs('f.mp4', t);
    const ss = a.includes('-ss') ? Number(a[a.indexOf('-ss') + 1]) : 0;
    const limit = Number(/^select=lte\(t\\,([\d.]+)\)/.exec(a[a.indexOf('-vf') + 1] ?? '')?.[1]);
    const us = (x: number): number => Math.round(x * 1e6);
    return pts.filter((p) => us(p) - us(ss) <= us(limit)).at(-1);
  };
  const CFR = Array.from({ length: 30 }, (_, i) => i / 30);

  it('answers the asked picture, also for its time rounded to a millisecond, when pictures are a millisecond or more apart', () => {
    for (const i of [1, 11, 12, 13, 29]) {
      const own = CFR[i] ?? 0;
      expect([answered(own, CFR), answered(Math.round(own * 1000) / 1000, CFR)]).toEqual([own, own]);
    }
    expect(answered(0.4, [0.366, 0.4, 0.401, 0.434])).toBe(0.4);
  });

  it('characterization: of two pictures less than half a millisecond apart, the later one answers for both', () => {
    // The asked time gets 500 microseconds added and is cut to four decimals: every picture up to there is kept.
    const dense = [0.366667, 0.4, 0.4005, 0.433833];
    expect([0.4, 0.4004, 0.4005].map((t) => answered(t, dense))).toEqual([0.4005, 0.4005, 0.4005]);
    const micro = [0.366663, 0.4, 0.400001, 0.466662];
    expect([0.4, 0.400001].map((t) => answered(t, micro))).toEqual([0.400001, 0.400001]);
    expect([0.366667, 0.433833].map((t) => answered(t, dense))).toEqual([0.366667, 0.433833]);
  });

  it('takes the stream index from the video, then the options', () => {
    const map = (a: string[]): string | undefined => a[a.indexOf('-map') + 1];
    expect(map(exactFrameArgs('f.mp4', 1, { index: 3 }))).toBe('0:3');
    expect(map(exactFrameArgs('f.mp4', 1, { index: 3, video: { index: 1 } }))).toBe('0:1');
    expect(map(exactFrameArgs('f.mp4', 1, { index: 1.5 }))).toBe('0:0');
  });

  it('rotates before scaling and widens the window on request', () => {
    const a = exactFrameArgs('f.mp4', 10, { rotation: 90, window: 2 });
    expect(a[a.indexOf('-ss') + 1]).toBe('8.0005');
    expect(a[a.indexOf('-vf') + 1]).toMatch(/^select=lte\(t\\,2\.0000\),reverse,transpose=1,scale=/);
  });
});

describe('windows and pngSize', () => {
  it('tries two frames, then 2 s, then 30 s', () => {
    expect(windows({ fps: 50 }).map((w) => +w.toFixed(2))).toEqual([0.05, 2, 30]);
    expect(windows({}).map((w) => +w.toFixed(4))).toEqual([0.0767, 2, 30]);
    expect(windows({ fps: 0 })).toEqual(windows(null));
  });

  it('reads the PNG header size', () => {
    expect(pngSize(PNG_1x1)).toEqual({ w: 1, h: 1 });
    const big = Buffer.from(PNG_1x1);
    big.writeUInt32BE(7680, 16);
    big.writeUInt32BE(4320, 20);
    expect(pngSize(big)).toEqual({ w: 7680, h: 4320 });
    expect(pngSize(PNG_1x1.subarray(0, 23))).toBeNull();
    expect(pngSize(Buffer.alloc(32))).toBeNull();
    expect(pngSize(null)).toBeNull();
  });
});

describe('ExactFrameGrabber', () => {
  it('refuses bad requests without starting ffmpeg', async () => {
    const { grabber, procs } = rig();
    expect(await grabber.grab(request({ file: 'https://x/y.mp4' }))).toEqual({
      error: 'only video files can give an exact frame, not URLs',
    });
    expect(await grabber.grab(request({ t: Number.NaN }))).toEqual({ error: 'bad time' });
    expect(await grabber.grab(request({ t: -1 }))).toEqual({ error: 'bad time' });
    grabber.dispose();
    expect(await grabber.grab(request())).toEqual({ error: 'closed' });
    expect(procs).toEqual([]);
  });

  it('returns the picture with its size and matrix', async () => {
    const { grabber, procs } = rig({ onSpawn: (p) => setImmediate(() => p.picture()) });
    const r = await grabber.grab(request({ tools: { ffmpeg: '/opt/ffmpeg' } }));
    expect(r).toEqual({ png: PNG_1x1, w: 1, h: 1, matrix: 'bt709' });
    expect(procs.length).toBe(1);
    expect(last(procs).options).toEqual({ windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    expect(grabber.run).toBeNull();
  });

  it('widens the window while ffmpeg finds no frame, then gives up', async () => {
    const { grabber, procs } = rig({ onSpawn: (p) => setImmediate(() => p.emit('close', 0)) });
    expect(await grabber.grab(request({ video: { fps: 25 } }))).toEqual({
      error: 'no source frame at or before this time',
    });
    const seek = (p: FakeProc): string | undefined =>
      p.args.includes('-ss') ? p.args[p.args.indexOf('-ss') + 1] : undefined;
    expect(procs.map(seek)).toEqual(['1.4105', undefined, undefined]);
    expect(procs.map((p) => p.args[p.args.indexOf('-t') + 1])).toEqual(['0.5900', '2.0005', '2.0005']);
  });

  it('stops at the first window that gives a picture', async () => {
    const { grabber, procs } = rig({
      onSpawn: (p) => setImmediate(() => (procs.length === 2 ? p.picture() : p.emit('close', 0))),
    });
    expect((await grabber.grab(request({ t: 10 }))).w).toBe(1);
    expect(procs.length).toBe(2);
  });

  it('reports ffmpeg errors and logs its stderr', async () => {
    const { grabber, log } = rig({
      onSpawn: (p) =>
        setImmediate(() => {
          p.stderr.emit('data', Buffer.from('Invalid data\n'));
          p.emit('close', 1);
        }),
    });
    expect(await grabber.grab(request())).toEqual({ error: 'ffmpeg gave no picture at this time' });
    expect(log).toHaveBeenCalledWith('exact frame at 1.500 s: Invalid data');
  });

  it('treats an exit code without stderr as an error, not an empty window', async () => {
    const { grabber, procs } = rig({ onSpawn: (p) => setImmediate(() => p.emit('close', 1)) });
    expect(await grabber.grab(request())).toEqual({ error: 'ffmpeg gave no picture at this time' });
    expect(procs.length).toBe(1);
  });

  it('reports a spawn error', async () => {
    const { grabber } = rig({ onSpawn: (p) => setImmediate(() => p.emit('error', new Error('spawn ffmpeg ENOENT'))) });
    expect(await grabber.grab(request())).toEqual({ error: 'spawn ffmpeg ENOENT' });
  });

  it('drops the picture of a page that was replaced meanwhile', async () => {
    const { grabber } = rig({ onSpawn: (p) => setImmediate(() => p.picture()) });
    expect(await grabber.grab(request({ page: 1, isCurrent: (page) => page === 2 }))).toEqual({ stale: true });
  });

  it('refuses a picture past the size cap', async () => {
    const { grabber, procs } = rig({
      onSpawn: (p) =>
        setImmediate(() => {
          p.stdout.emit('data', { length: 128 * 1024 * 1024 + 1 });
        }),
    });
    expect(await grabber.grab(request())).toEqual({ error: 'frame too large' });
    expect(last(procs).signals).toEqual(['SIGTERM']);
  });

  it('a new request cancels the running one', async () => {
    const { grabber, procs } = rig();
    const first = grabber.grab(request());
    await settle();
    const second = grabber.grab(request({ t: 2 }));
    expect(await first).toEqual({ cancelled: true });
    expect(procs[0]?.signals).toEqual(['SIGTERM']);
    await settle();
    last(procs).picture();
    expect((await second).png).toEqual(PNG_1x1);
  });

  it('cancel stops a retry loop before its next window', async () => {
    const { grabber, procs } = rig({
      onSpawn: (p) =>
        setImmediate(() => {
          p.emit('close', 0);
          grabber.cancel();
        }),
    });
    expect(await grabber.grab(request())).toEqual({ cancelled: true });
    expect(procs.length).toBe(1);
  });

  it('times out a silent ffmpeg', async () => {
    const { grabber, procs } = rig({ timeoutMs: 20 });
    expect(await grabber.grab(request())).toEqual({ error: 'timed out' });
    expect(last(procs).signals).toEqual(['SIGTERM']);
  });

  it('kills a wedged ffmpeg after the grace period', async () => {
    const { grabber, procs } = rig({
      killGraceMs: 20,
      onSpawn: (p) => {
        p.wedged = true;
      },
    });
    const r = grabber.grab(request());
    await settle();
    grabber.cancel();
    expect(await r).toEqual({ cancelled: true });
    await vi.waitFor(() => expect(last(procs).signals).toEqual(['SIGTERM', 'SIGKILL']), { timeout: 5000 });
  });

  it('sends no SIGKILL to an ffmpeg that closed on SIGTERM', async () => {
    const { grabber, procs } = rig({ killGraceMs: 30 });
    const r = grabber.grab(request());
    await settle();
    grabber.dispose();
    expect(await r).toEqual({ cancelled: true });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(last(procs).signals).toEqual(['SIGTERM']);
    expect(grabber.disposed).toBe(true);
  });
});
