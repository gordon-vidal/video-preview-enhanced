import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { NativeDecoderOptions } from '../../src/ts/decode/contracts';
import { createMetaCache } from '../../src/ts/folder-rail';
import type { RemotePipe } from '../../src/ts/remote-pipe/remote-pipe';
import type { HostClock, TimerHandle } from '../../src/ts/platform/clock';
import { settleBounded } from '../../src/ts/viewer/clip-loader';
import { clipIdOf, prepareClip, sourceClip } from '../../src/ts/viewer/clip-prepare';
import { pictureView } from '../../src/ts/viewer/decoder-sizing';
import { applyNativeBudget, isLargeGrid, nativeHeightFor, nativeQueuePerTile } from '../../src/ts/viewer/native-budget';
import type {
  ClipDecision,
  DecoderFactory,
  DecoderIo,
  PanelPort,
  StreamStartOptions,
  UnifiedViewer,
  ViewerClip,
  ViewerDeps,
  ViewerUri,
  VscodePort,
} from '../../src/ts/viewer/ports';
import { createUnifiedViewer } from '../../src/ts/viewer/unified-viewer';

const ROOT = path.join(__dirname, '..', '..');
type Msg = Record<string, unknown>;

class Uri implements ViewerUri {
  readonly path: string;
  constructor(
    readonly scheme: string,
    readonly fsPath: string,
    readonly authority = '',
  ) {
    this.path = fsPath.replace(/\\/g, '/');
  }
  static file(p: string): Uri {
    return new Uri('file', p);
  }
  static joinPath(base: ViewerUri, ...parts: string[]): Uri {
    return new Uri(base.scheme, path.join(base.fsPath, ...parts), base.authority);
  }
  with(change: { readonly path?: string }): Uri {
    return change.path !== undefined ? new Uri(this.scheme, change.path, this.authority) : this;
  }
  toString(): string {
    return `${this.scheme}://${this.authority}${this.path.startsWith('/') ? '' : '/'}${this.path}`;
  }
}

const copied: string[] = [];
const vscode: VscodePort = {
  Uri,
  env: {
    clipboard: {
      writeText: async (text) => {
        copied.push(text);
      },
    },
  },
  commands: { executeCommand: async () => undefined },
};

/** Manual time: timers fire only on advance(); `pending` counts what is still set. */
class FakeClock implements HostClock {
  private t = 1000;
  private seq = 0;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();
  now(): number {
    return this.t;
  }
  set(fn: () => void, ms: number): TimerHandle {
    const id = ++this.seq;
    this.timers.set(id, { at: this.t + ms, fn });
    return id as unknown as TimerHandle;
  }
  clear(handle: TimerHandle | null | undefined): void {
    if (handle != null) this.timers.delete(handle as unknown as number);
  }
  advance(ms: number): void {
    this.t += ms;
    for (const [id, x] of [...this.timers].sort((a, b) => a[1].at - b[1].at)) {
      if (x.at > this.t || !this.timers.delete(id)) continue;
      x.fn();
    }
  }
  get pending(): number {
    return this.timers.size;
  }
}

class FakeDecoder {
  readonly handled: Msg[] = [];
  readonly hidden: boolean[] = [];
  readonly resolutions: number[] = [];
  readonly outputs: Array<{ height: number; kbps: unknown }> = [];
  readonly groups: unknown[] = [];
  readonly bitrates: number[] = [];
  disposed = 0;
  constructor(
    readonly kind: 'native' | 'stream' | 'source',
    readonly opts: unknown,
    private readonly isLossy = false,
  ) {}
  handle(m: unknown): unknown {
    this.handled.push(m as Msg);
    return undefined;
  }
  dispose(): void {
    this.disposed++;
  }
  setHidden(on: boolean): void {
    this.hidden.push(on);
  }
  lossy(): boolean {
    return this.isLossy;
  }
  joinGroup(group: unknown): void {
    this.groups.push(group);
  }
  setMaxBitrateMbps(mbps: number): void {
    this.bitrates.push(mbps);
  }
  leaveGroup(own: unknown): void {
    this.groups.push(own);
  }
  setCompareOutput(height: number, kbps: unknown): boolean {
    this.outputs.push({ height, kbps });
    return false;
  }
  setResolution(h: number): void {
    this.resolutions.push(h);
  }
  async readBlock(pos: number, len: number): Promise<Uint8Array> {
    return new Uint8Array(len).fill(pos);
  }
}

function fakeFactory(): { factory: DecoderFactory; made: FakeDecoder[] } {
  const made: FakeDecoder[] = [];
  const factory: DecoderFactory = {
    native: (opts: NativeDecoderOptions) => {
      const d = new FakeDecoder('native', opts, true);
      made.push(d);
      return d;
    },
    stream: (_c: ViewerClip, opts: StreamStartOptions) => {
      const d = new FakeDecoder('stream', opts);
      made.push(d);
      return d;
    },
    fitsOwnView: false,
  };
  return { factory, made };
}

function fakePanel(): {
  panel: PanelPort & { visible: boolean };
  posts: Msg[];
  send(m: Msg): Promise<unknown>;
  close(): void;
  show(on: boolean): void;
} {
  const posts: Msg[] = [];
  let onMessage: ((m: unknown) => unknown) | null = null;
  let onDispose: (() => void) | null = null;
  let onView: (() => void) | null = null;
  const panel = {
    title: '',
    active: true,
    visible: true,
    webview: {
      html: '',
      options: null,
      cspSource: 'vscode-webview://test',
      asWebviewUri: (u: ViewerUri) => ({ toString: () => `https://webview.test/${path.basename(u.fsPath)}` }),
      postMessage: (m: unknown) => {
        posts.push(m as Msg);
        return true;
      },
      onDidReceiveMessage: (fn: (m: unknown) => unknown) => {
        onMessage = fn;
      },
    },
    onDidDispose: (fn: () => void) => {
      onDispose = fn;
    },
    onDidChangeViewState: (fn: () => void) => {
      onView = fn;
    },
  };
  return {
    panel,
    posts,
    send: async (m) => onMessage?.(m),
    close: () => onDispose?.(),
    show: (on) => {
      panel.visible = on;
      onView?.();
    },
  };
}

const video = { index: 0, codec: 'hevc', width: 1920, height: 1080, fps: 25 };
const nativeDecision: ClipDecision = {
  tools: { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' },
  method: 'cpu',
  maxHeight: 1080,
  messageMaxHeight: 720,
  probed: { video, audio: null, duration: 10 },
  reason: 'test',
};
const streamDecision: ClipDecision = { ...nativeDecision, stream: { encoder: 'libx264' } };
const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
};

let dir = '';
let fileA = '';
let fileB = '';
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-viewer-vitest-'));
  fileA = path.join(dir, 'a.mp4');
  fileB = path.join(dir, 'b.mp4');
  fs.writeFileSync(fileA, Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]));
  fs.writeFileSync(fileB, Buffer.from([9, 8, 7]));
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'c.mp4'), Buffer.from([1]));
});
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

interface Harness {
  viewer: UnifiedViewer;
  page: ReturnType<typeof fakePanel>;
  clock: FakeClock;
  made: FakeDecoder[];
  logs: string[];
  watchers: Array<{ file: string; fire: () => void; closed: boolean }>;
  clip: ViewerClip;
}

async function open(decision: ClipDecision | null, more: Partial<ViewerDeps> = {}): Promise<Harness> {
  const page = fakePanel();
  const clock = new FakeClock();
  const { factory, made } = fakeFactory();
  const logs: string[] = [];
  const watchers: Harness['watchers'] = [];
  const base = await prepareClip(Uri.file(fileA), {});
  const clip: ViewerClip = decision ? { ...base, native: true, transcode: !!decision.stream, decision } : base;
  const viewer = createUnifiedViewer({
    vscode,
    context: { extensionUri: Uri.file(ROOT) },
    panel: page.panel,
    clip,
    deps: {
      log: (m) => logs.push(m),
      engineCfg: () => ({}),
      libavBuild: () => ({ dir: Uri.file(path.join(ROOT, 'media', 'libav-vpe')), loader: 'libav.js' }),
      prefs: () => ({ jump: {} }),
      maxVideos: () => 4,
      decoders: factory,
      clock,
      nativeFor: async () => nativeDecision,
      watchFile: (file, onChange) => {
        const w = { file, fire: onChange, closed: false };
        watchers.push(w);
        return {
          close: () => {
            w.closed = true;
          },
        };
      },
      watchDelayMs: 100,
      ...more,
    },
  });
  viewer.show();
  await page.send({ type: 'ready', page: 1 });
  await settle();
  return { viewer, page, clock, made, logs, watchers, clip };
}

describe('lifecycle', () => {
  it('opens one decoder per clip on demand and ends every watcher, timer, wait and decoder on dispose mid-interaction', async () => {
    const h = await open(nativeDecision);
    const id = h.clip.id;
    await h.page.send({ type: 'nd', page: 1, clipId: id, m: { type: 'open' } });
    await h.page.send({ type: 'nd', page: 1, clipId: id, m: { type: 'seek', gen: 1, t: 2 } });
    expect(h.made.map((d) => d.kind)).toEqual(['native']);
    expect(h.made[0]?.handled.map((m) => m['type'])).toEqual(['open', 'seek']);
    // Mid-interaction: an export grab, a rail handoff and a debounced file change are all waiting on timers.
    const grab = h.viewer.grabFrame(5);
    const handoff = h.viewer.railHandoff({ rail: { onEnd: 'next' } });
    h.watchers[0]?.fire();
    expect(h.clock.pending).toBe(3);
    h.page.close();
    expect(await grab).toEqual({ error: 'export cancelled' });
    expect(await handoff).toBe(false);
    expect(h.clock.pending).toBe(0);
    expect(h.made[0]?.disposed).toBe(1);
    expect(h.watchers.every((w) => w.closed)).toBe(true);
    expect(h.viewer.disposed).toBe(true);
    expect(h.viewer.session.disposed).toBe(true);
    expect(h.logs.at(-1)).toMatch(/session closed$/);
    // Late page traffic after dispose starts nothing.
    const posts = h.page.posts.length;
    await h.page.send({ type: 'nd', page: 1, clipId: id, m: { type: 'open' } });
    expect(h.made).toHaveLength(1);
    expect(h.page.posts).toHaveLength(posts);
  });

  it('starts over on a recreated page and drops messages for an older page', async () => {
    const h = await open(nativeDecision);
    await h.page.send({ type: 'nd', page: 1, clipId: h.clip.id, m: { type: 'open' } });
    await h.page.send({ type: 'ready', page: 1, origin: 'vscode-webview://abc' });
    expect(h.made[0]?.disposed).toBe(1);
    await h.page.send({ type: 'nd', page: 7, clipId: h.clip.id, m: { type: 'open' } });
    expect(h.made).toHaveLength(1);
    h.page.close();
  });

  it('reloads a rewritten file once the debounce has passed', async () => {
    const h = await open(nativeDecision);
    const before = h.viewer.session.clips[0]?.id;
    expect(before).toBe(h.clip.id);
    fs.utimesSync(fileA, new Date(), new Date(Date.now() + 5000));
    h.watchers[0]?.fire();
    h.clock.advance(99);
    await settle();
    expect(h.viewer.session.clips[0]?.id).toBe(before);
    h.clock.advance(1);
    await vi.waitFor(() => expect(h.viewer.session.clips[0]?.id).toBe(clipIdOf(Uri.file(fileA), 'r1')));
    expect(h.logs.some((m) => m.endsWith('a.mp4: reload (file changed)'))).toBe(true);
    h.page.close();
  });
});

describe('decoder routing', () => {
  it('routes by decision: native frames, Live transcode streams (hidden on a hidden panel), and drops bad seeks', async () => {
    const h = await open(streamDecision);
    h.page.show(false);
    await h.page.send({ type: 'nd', page: 1, clipId: h.clip.id, m: { type: 'seek', gen: 1, t: -1 } });
    expect(h.made).toHaveLength(0);
    await h.page.send({ type: 'nd', page: 1, clipId: h.clip.id, m: { type: 'open' } });
    const s = h.made[0];
    expect(s?.kind).toBe('stream');
    expect((s?.opts as StreamStartOptions).hidden).toBe(true);
    expect(s?.hidden).toEqual([true]);
    expect(h.viewer.decoderKind(h.clip.id)).toBe('stream');
    await h.page.send({ type: 'transcodeResolution', page: 1, clipId: h.clip.id, height: 720 });
    expect(s?.resolutions).toEqual([720]);
    // Original video: the stream ends and the clip comes back under a new id on the built-in decoder.
    expect(h.viewer.useOriginalVideo()).toBe(true);
    expect(s?.disposed).toBe(1);
    expect(h.viewer.session.clips[0]?.id).toBe(clipIdOf(Uri.file(fileA), 'b1'));
    h.page.close();
  });

  it('opens URL sources through their own decoder and serves their block reads', async () => {
    const opened: DecoderIo[] = [];
    const page = fakePanel();
    const d = new FakeDecoder('source', null);
    const clip = sourceClip('url', 'https://example.test/v.mp4', { label: 'v.mp4' });
    const viewer = createUnifiedViewer({
      vscode,
      context: { extensionUri: Uri.file(ROOT) },
      panel: page.panel,
      clip,
      deps: {
        log: () => {},
        engineCfg: () => ({}),
        prefs: () => ({}),
        clock: new FakeClock(),
        libavBuild: () => ({ dir: Uri.file(path.join(ROOT, 'media', 'libav-vpe')), loader: 'libav.js' }),
        openUrlStream: (_c, io) => {
          opened.push(io);
          return d;
        },
      },
    });
    viewer.show();
    await page.send({ type: 'ready', page: 1 });
    await page.send({ type: 'nd', page: 1, clipId: clip.id, m: { type: 'open' } });
    expect(opened).toHaveLength(1);
    expect(viewer.decoderKind(clip.id)).toBe('source');
    await page.send({ type: 'readBlock', page: 1, clipId: clip.id, pos: 3, len: 2 });
    await settle();
    const block = page.posts.find((m) => m['type'] === 'block');
    expect([...(block?.['data'] as Uint8Array)]).toEqual([3, 3]);
    // A source that fails closes and says so once.
    opened[0]?.onFail(new Error('gone'));
    expect(d.disposed).toBe(1);
    expect(page.posts.filter((m) => m['type'] === 'toast').map((m) => m['text'])).toEqual(['v.mp4 cannot be played.']);
    page.close();
  });
});

describe('native budget', () => {
  it('mirrors media/playback/compare-grid.ts LARGE and nativeQueuePerTile', () => {
    const grid = createRequire(import.meta.url)('../../media/dist/playback-core.js').compareGrid as {
      LARGE: number;
      isLarge(n: number): boolean;
      nativeQueuePerTile(q: number, n: number): number;
    };
    for (let n = 0; n <= 16; n++) {
      expect(isLargeGrid(n)).toBe(grid.isLarge(n));
      for (const q of [1, 4, 8, 32]) expect(nativeQueuePerTile(q, n)).toBe(grid.nativeQueuePerTile(q, n));
    }
  });

  it('never raises a tile and keeps scaled heights even', () => {
    const clipOf = (i: number, w: number, h: number, fps: number): ViewerClip => ({
      id: `c${i}`,
      label: `c${i}`,
      fsPath: '',
      size: 0,
      rotation: 0,
      native: true,
      decision: { ...nativeDecision, probed: { video: { ...video, width: w, height: h, fps }, audio: null } },
    });
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            w: fc.integer({ min: 16, max: 7680 }),
            h: fc.integer({ min: 16, max: 4320 }),
            fps: fc.integer({ min: 1, max: 240 }),
            height: fc.integer({ min: 2, max: 4320 }),
          }),
          { minLength: 1, maxLength: 16 },
        ),
        fc.boolean(),
        fc.constantFrom(0.5, 1, 4),
        (tiles, onMessages, rate) => {
          const entries = tiles.map((t, i) => ({ clip: clipOf(i, t.w, t.h, t.fps), height: t.height }));
          const out = applyNativeBudget(entries, { onMessages, rate, large: isLargeGrid(entries.length) });
          const scaled = entries.some((e) => out.get(e.clip.id) !== e.height);
          for (const e of entries) {
            const got = out.get(e.clip.id) ?? 0;
            expect(got).toBeLessThanOrEqual(Math.max(2, e.height));
            if (scaled) expect(got % 2).toBe(0);
          }
        },
      ),
      { seed: 0x5eed, numRuns: 200 },
    );
  });

  it('sizes a tile by its share of the stage, rotated tiles across', () => {
    const c: ViewerClip = {
      id: 'c',
      label: 'c',
      fsPath: '',
      size: 0,
      rotation: 90,
      native: true,
      decision: nativeDecision,
    };
    expect(nativeHeightFor({ ...c, rotation: 0 }, { w: 1920, h: 1080, cols: 2, rows: 1 }, false)).toBe(540);
    expect(nativeHeightFor(c, { w: 1920, h: 1080, cols: 2, rows: 1 }, false)).toBe(608);
    expect(nativeHeightFor(c, { w: 1920, h: 1080, actual: true }, true)).toBe(1080);
  });
});

describe('pictureView', () => {
  it.each([
    ['Fit', { w: 1600, h: 900, zoom: 1 }, { w: 1600, h: 900 }],
    ['no zoom reported', { w: 1600, h: 900 }, { w: 1600, h: 900 }],
    ['zoomed in: a larger picture', { w: 1600, h: 900, zoom: 2 }, { w: 3200, h: 1800 }],
    ['zoomed out: never below the picture area', { w: 1600, h: 900, zoom: 0.5 }, { w: 1600, h: 900 }],
    ['the deepest zoom stays a size the decoder accepts', { w: 1600, h: 900, zoom: 64 }, { w: 16384, h: 16384 }],
    ['100 %: the source size', { w: 640, h: 360, zoom: 1, actual: true }, { w: 16384, h: 16384 }],
  ])('%s', (_name, size, expected) => {
    expect(pictureView(size)).toEqual(expected);
  });
});

describe('Compare and folder rail', () => {
  it("adds a tile, then closes a removed tile's decoder and watcher; a second clip budgets both natives", async () => {
    const h = await open(nativeDecision);
    expect(await h.viewer.addUri(Uri.file(fileB))).toBe(true);
    await settle();
    const [a, b] = h.viewer.session.clips;
    expect(h.viewer.session.clips).toHaveLength(2);
    expect(h.logs.some((m) => m.endsWith('tiles: 2'))).toBe(true);
    await h.page.send({ type: 'tileSize', page: 1, tile: { w: 1920, h: 1080, cols: 2, rows: 1 } });
    for (const c of [a, b]) await h.page.send({ type: 'nd', page: 1, clipId: c?.id, m: { type: 'open' } });
    expect(h.made.map((d) => (d.opts as NativeDecoderOptions).maxHeight)).toEqual([540, 540]);
    expect(h.made.map((d) => (d.opts as NativeDecoderOptions).largeGrid)).toEqual([false, false]);
    expect(h.viewer.session.removeClip(String(b?.id))).toBe(true);
    expect(h.made[1]?.disposed).toBe(1);
    expect(h.made[0]?.disposed).toBe(0);
    expect(h.watchers.filter((w) => w.closed).map((w) => path.basename(w.file))).toEqual(['b.mp4']);
    h.page.close();
  });

  it('lists the folder on rail open and hands an open rail over to a new folder without throwing', async () => {
    const prefs: unknown[] = [];
    const h = await open(null, {
      rail: {
        cache: createMetaCache(),
        probe: async () => null,
        prefs: { get: () => ({}), set: (v) => prefs.push(v) },
        layout: () => 'dock',
        caseless: false,
      },
    });
    await h.page.send({ type: 'rail', page: 1, op: 'open' });
    await settle();
    const listing = h.page.posts.filter((m) => m['type'] === 'rail' && m['op'] === 'list');
    expect(listing.length).toBeGreaterThan(0);
    expect(h.viewer.railDir()).toBe(dir);
    const sub = path.join(dir, 'sub');
    const handoff = h.viewer.railHandoff({ rail: { onEnd: 'next' }, browse: sub });
    await settle();
    expect(h.viewer.railDir()).toBe(sub);
    const ask = h.page.posts.find((m) => m['type'] === 'railHandoff');
    await h.page.send({ type: 'railAdopted', page: 1, id: ask?.['id'], ok: true });
    expect(await handoff).toBe(true);
    expect(h.clock.pending).toBe(0);
    h.page.close();
  });
});

describe('prefs, frame requests and block reads', () => {
  it('reads blocks of the current page only, empty past the end', async () => {
    const h = await open(null);
    await h.page.send({ type: 'readBlock', page: 1, clipId: h.clip.id, pos: 2, len: 4 });
    await h.page.send({ type: 'readBlock', page: 1, clipId: h.clip.id, pos: 20, len: 4 });
    await settle();
    const blocks = h.page.posts.filter((m) => m['type'] === 'block');
    expect(blocks.map((m) => [m['pos'], [...(m['data'] as Uint8Array)]])).toEqual([
      [2, [2, 3, 4, 5]],
      [20, []],
    ]);
    expect(blocks.every((m) => m['clipId'] === h.clip.id && m['page'] === 1)).toBe(true);
    h.page.close();
  });

  it('answers exact frames only for a lossy decoder, saves positions at most every 30 s while playing', async () => {
    const saved: number[] = [];
    const h = await open(nativeDecision, {
      grabExactFrame: async ({ t }) => ({ png: new Uint8Array([1, 2]), w: 2, h: 1, matrix: `t${t}` }),
      savePos: (_c, p) => {
        saved.push(p.t);
      },
    });
    const id = h.clip.id;
    await h.page.send({ type: 'grabExactFrame', page: 1, clipId: id, reqId: 1, t: 1 });
    await h.page.send({ type: 'nd', page: 1, clipId: id, m: { type: 'open' } });
    await h.page.send({ type: 'grabExactFrame', page: 1, clipId: id, reqId: 2, t: 2 });
    await settle();
    const exact = h.page.posts.filter((m) => m['type'] === 'exactFrame');
    expect(exact.map((m) => [m['reqId'], m['error'] ?? m['matrix']])).toEqual([
      [1, 'exact frames are for Live transcode or downscaled native ffmpeg of a video file'],
      [2, 't2'],
    ]);
    for (const t of [10, 11, 12]) await h.page.send({ type: 'pos', page: 1, clipId: id, t, d: 60 });
    h.clock.advance(30000);
    await h.page.send({ type: 'pos', page: 1, clipId: id, t: 13, d: 60 });
    await h.page.send({ type: 'pos', page: 1, clipId: id, t: 14, d: 60 });
    expect(saved).toEqual([10, 13]);
    h.page.close();
    expect(saved).toEqual([10, 13, 14]);
  });

  it('logs a position save that fails asynchronously, on close too', async () => {
    const h = await open(null, {
      savePos: async () => {
        throw new Error('disk full');
      },
    });
    await h.page.send({ type: 'pos', page: 1, clipId: h.clip.id, t: 10, d: 60 });
    await settle();
    expect(h.logs.filter((m) => m.endsWith('cannot save the position: disk full'))).toHaveLength(1);
    await h.page.send({ type: 'pos', page: 1, clipId: h.clip.id, t: 11, d: 60 });
    h.page.close();
    await settle();
    expect(h.logs.filter((m) => m.endsWith('cannot save the position: disk full'))).toHaveLength(2);
  });

  it('acts on notices and settings: a hidden notice replays on the next page', async () => {
    const set: unknown[] = [];
    const h = await open(null, {
      setSetting: (k, v) => set.push([k, v]),
      hiddenNotices: () => ['hideSlowPlaybackNotice', 'nope'],
    });
    expect(h.page.posts.filter((m) => m['type'] === 'hideSlowPlaybackNotice')).toHaveLength(1);
    await h.page.send({ type: 'whenSlow', page: 1, value: 'skip' });
    await h.page.send({ type: 'action', page: 1, id: 'hideReducedResNotice' });
    expect(set).toEqual([['whenSlow', 'skip']]);
    expect(h.page.posts.filter((m) => m['type'] === 'hideReducedResNotice')).toHaveLength(1);
    h.page.close();
  });

  it('copies a frame link for a file clip', async () => {
    const h = await open(null, { copyLink: async (_c, at) => `link#${at.frame}` });
    await h.page.send({ type: 'copyLink', page: 1, clipId: h.clip.id, frame: 3, t: 0.1 });
    expect(copied.at(-1)).toBe('link#3');
    expect(h.page.posts.filter((m) => m['type'] === 'toast').map((m) => m['text'])).toContain('Link to frame 3 copied');
    h.page.close();
  });
});

describe('preparing several clips', () => {
  /** A promise per call, answered by the test; `started` resolves once `count` calls wait together. */
  function gates(count: number) {
    const waiting: Array<() => void> = [];
    let all = (): void => {};
    const started = new Promise<void>((resolve) => {
      all = resolve;
    });
    const wait = (): Promise<void> =>
      new Promise((resolve) => {
        waiting.push(resolve);
        if (waiting.length === count) all();
      });
    return { waiting, started, wait };
  }

  it('runs at most the limit at once and returns in input order, a failure in its own place', async () => {
    const running: number[] = [];
    const answers = new Map<number, () => void>();
    const work = (n: number): Promise<number> => {
      running.push(n);
      return new Promise((resolve, reject) => {
        answers.set(n, () => (n === 2 ? reject(new Error('two')) : resolve(n * 10)));
      });
    };
    const done = settleBounded([0, 1, 2, 3, 4, 5], 3, work);
    expect(running).toEqual([0, 1, 2]);
    for (const n of [2, 1, 0, 5, 4, 3]) {
      while (!answers.has(n)) await settle();
      answers.get(n)?.();
    }
    expect((await done).map((r) => (r.status === 'fulfilled' ? r.value : 'failed'))).toEqual([
      0,
      10,
      'failed',
      30,
      40,
      50,
    ]);
  });

  it.each([
    ['no items', []],
    ['one item', [1]],
    ['fewer items than the limit', [1, 2, 3]],
  ])('settles %s', async (_name, items) => {
    const done = await settleBounded(items, 6, async (n) => n * 10);
    expect(done).toEqual(items.map((n) => ({ status: 'fulfilled', value: n * 10 })));
  });

  it('prepares picked videos side by side, keeps the picked order and names the one that fails', async () => {
    const g = gates(2);
    const missing = Uri.file(path.join(dir, 'missing.mp4'));
    const picked = [Uri.file(fileB), missing, Uri.file(path.join(dir, 'sub', 'c.mp4'))];
    const h = await open(null, {
      pick: async () => picked,
      nativeFor: async () => {
        await g.wait();
        return null;
      },
    });
    const sent = h.page.send({ type: 'pickVideo', page: 1 });
    await g.started;
    for (const answer of [...g.waiting].reverse()) answer();
    await sent;
    await settle();
    expect(h.viewer.session.clips.map((c) => c.label)).toEqual(['a.mp4', 'b.mp4', 'c.mp4']);
    expect(h.page.posts.filter((m) => m['type'] === 'toast').map((m) => m['text'])).toEqual([
      'missing.mp4 cannot be opened.',
    ]);
    h.page.close();
  });
});

describe('Compare live transcode opening size', () => {
  const tile = { w: 640, h: 360 };

  async function compare(): Promise<Harness> {
    const h = await open(streamDecision, { nativeFor: async () => streamDecision });
    expect(await h.viewer.addUri(Uri.file(fileB))).toBe(true);
    await settle();
    return h;
  }
  async function openStreams(h: Harness, view: unknown): Promise<Array<{ height: number; kbps: unknown }>> {
    for (const c of h.viewer.session.clips)
      await h.page.send({ type: 'nd', page: 1, clipId: c.id, m: { type: 'open', ...(view ? { view } : {}) } });
    return h.made.map((d) => {
      const o = d.opts as StreamStartOptions;
      return { height: o.maxHeight, kbps: o.maxKbps };
    });
  }

  it("starts each stream at the size of the page's picture, so the first tile report restarts nothing", async () => {
    const h = await compare();
    const started = await openStreams(h, tile);
    expect(started.map((s) => s.height)).toEqual([360, 360]);
    await h.page.send({ type: 'tileSize', page: 1, tile });
    expect(h.made.map((d) => d.outputs)).toEqual(started.map((s) => [s]));
    h.page.close();
  });

  it.each([
    ['no view', undefined],
    ['a view that is no size', { w: 'wide', h: 360 }],
    ['an empty view', { w: 0, h: 0 }],
  ])('starts at the full cap with %s', async (_name, view) => {
    const h = await compare();
    expect((await openStreams(h, view)).map((s) => s.height)).toEqual([1080, 1080]);
    h.page.close();
  });

  // One video's maxHeight and bitrate cap are fixed at the start: a small panel must not limit a later, larger one.
  it('does not cap a single video to the view it opened from', async () => {
    const withView = await open(streamDecision, { nativeFor: async () => streamDecision });
    const without = await open(streamDecision, { nativeFor: async () => streamDecision });
    const started = await openStreams(withView, tile);
    expect(started.map((s) => s.height)).toEqual([1080]);
    expect(started).toEqual(await openStreams(without, undefined));
    withView.page.close();
    without.page.close();
  });

  it('prefers a tile size already reported over the view', async () => {
    const h = await compare();
    await h.page.send({ type: 'tileSize', page: 1, tile: { w: 960, h: 540 } });
    expect((await openStreams(h, tile)).map((s) => s.height)).toEqual([540, 540]);
    h.page.close();
  });
});

describe('remote Compare Auto bitrate', () => {
  const remoteStream = { encoder: 'libx264', remote: true };
  const remoteDecision: ClipDecision = { ...nativeDecision, stream: remoteStream };
  const auto = { transcodeMaxBitrate: 0, transcodeSplitBitrate: true };

  async function compare(
    decisions: ReadonlyArray<ClipDecision | null>,
    prefs: { transcodeMaxBitrate: number; transcodeSplitBitrate: boolean } = auto,
  ): Promise<Harness> {
    const [first = null, ...rest] = decisions;
    const files = rest.map((_d, i) => path.join(dir, `remote${i}.mp4`));
    for (const f of files) fs.writeFileSync(f, Buffer.from([1]));
    const h = await open(first, {
      maxVideos: () => 16,
      transcodePrefs: () => prefs,
      nativeFor: async (file) => rest[files.indexOf(file)] ?? null,
    });
    for (const f of files) expect(await h.viewer.addUri(Uri.file(f))).toBe(true);
    await settle();
    for (const c of h.viewer.session.clips)
      await h.page.send({ type: 'nd', page: 1, clipId: c.id, m: { type: 'open' } });
    return h;
  }
  const started = (h: Harness): unknown[] =>
    h.made.filter((d) => d.kind === 'stream').map((d) => (d.opts as StreamStartOptions).maxKbps);

  it.each([
    [2, 6000],
    [4, 3000],
    [16, 750],
  ])('starts each of %i tiles with an equal share of 12 Mb/s: %i kb/s', async (count, kbps) => {
    const tiles = Array.from({ length: count }, () => remoteDecision);
    const h = await compare(tiles);
    expect(started(h)).toEqual(tiles.map(() => kbps));
    h.page.close();
  });

  it('counts only transcoded tiles when others play directly', async () => {
    const h = await compare([remoteDecision, null, remoteDecision, null]);
    expect(started(h)).toEqual([6000, 6000]);
    h.page.close();
  });

  it('applies the ceiling to the only transcoded tile of a Compare', async () => {
    const uhd: ClipDecision = {
      ...remoteDecision,
      maxHeight: 2160,
      probed: { video: { ...video, width: 3840, height: 2160 }, audio: null, duration: 10 },
    };
    const h = await compare([uhd, null]);
    expect(started(h)).toEqual([12000]);
    h.page.close();
  });

  it('gives a large Spotlight tile the same share as the small ones', async () => {
    const h = await compare([remoteDecision, remoteDecision, remoteDecision, remoteDecision]);
    for (const [i, c] of h.viewer.session.clips.entries()) {
      const tile = i ? { w: 480, h: 270 } : { w: 1920, h: 1080 };
      await h.page.send({ type: 'tileSize', page: 1, clipId: c.id, tile });
    }
    expect(h.made.map((d) => d.outputs.at(-1))).toEqual([
      { height: 1080, kbps: 3000 },
      { height: 270, kbps: 3000 },
      { height: 270, kbps: 3000 },
      { height: 270, kbps: 3000 },
    ]);
    h.page.close();
  });

  it('keeps the full Auto cap for a single remote video', async () => {
    const uhd: ClipDecision = {
      ...remoteDecision,
      maxHeight: 2160,
      probed: { video: { ...video, width: 3840, height: 2160 }, audio: null, duration: 10 },
    };
    const h = await compare([uhd]);
    expect(started(h)).toEqual([16000]);
    h.page.close();
  });

  it.each([
    ['Auto with the split off', { transcodeMaxBitrate: 0, transcodeSplitBitrate: false }, 8000],
    ['an explicit cap with the split off', { transcodeMaxBitrate: 20, transcodeSplitBitrate: false }, 20000],
    ['an explicit cap with the split on', { transcodeMaxBitrate: 20, transcodeSplitBitrate: true }, 10000],
  ])('keeps the caps of %s', async (_name, prefs, kbps) => {
    const h = await compare([remoteDecision, remoteDecision], prefs);
    expect(started(h)).toEqual([kbps, kbps]);
    h.page.close();
  });

  it('keeps the cap for each tile size in a local Compare', async () => {
    const h = await compare([streamDecision, streamDecision]);
    expect(started(h)).toEqual([8000, 8000]);
    h.page.close();
  });
});

describe('a measured remote link', () => {
  const remoteStream = { encoder: 'libx264', remote: true };
  const remoteDecision: ClipDecision = { ...nativeDecision, stream: remoteStream };

  /** The shared pipe, measured when the test says so. */
  class FakePipe {
    rate: number | null = null;
    readonly watchers = new Set<() => void>();
    readonly shown = new Set<object>();
    kbps(): number | null {
      return this.rate;
    }
    panelKbps(): number | null {
      return this.rate;
    }
    posted(): void {}
    show(panel: object, visible: boolean): void {
      if (visible) this.shown.add(panel);
      else this.shown.delete(panel);
    }
    watch(fn: () => void): () => void {
      this.watchers.add(fn);
      return () => this.watchers.delete(fn);
    }
    measured(kbps: number): void {
      this.rate = kbps;
      for (const fn of [...this.watchers]) fn();
    }
  }
  const over = (pipe: FakePipe, more: Partial<ViewerDeps> = {}): Partial<ViewerDeps> => ({
    pipe: pipe as unknown as RemotePipe,
    remote: true,
    ...more,
  });
  const ask = (h: Harness, type = 'open'): Promise<unknown> =>
    h.page.send({ type: 'nd', page: 1, clipId: h.viewer.session.clips[0]?.id, m: { type, t: 0 } });

  it('probes a new page, and starts no encoder before the link is measured', async () => {
    const pipe = new FakePipe();
    const h = await open(remoteDecision, over(pipe));
    expect(h.page.posts.filter((m) => m['type'] === 'linkProbe')).toHaveLength(3);
    await ask(h);
    await ask(h, 'seek');
    expect(h.made).toHaveLength(0);
    pipe.measured(2500);
    expect(h.made).toHaveLength(1);
    expect(h.made[0]?.handled.map((m) => m['type'])).toEqual(['open', 'seek']);
    h.page.close();
    expect([h.clock.pending, pipe.watchers.size, pipe.shown.size]).toEqual([0, 0, 0]);
  });

  it('starts at a guess when the measurement takes too long, and waits no more after that', async () => {
    const pipe = new FakePipe();
    const h = await open(remoteDecision, over(pipe));
    await ask(h);
    h.clock.advance(600);
    expect(h.made).toHaveLength(1);
    await h.page.send({ type: 'ready', page: 1 });
    await ask(h);
    expect(h.made).toHaveLength(2);
    h.page.close();
  });

  it('closed while it waits for the measurement, it starts nothing and leaves no timer', async () => {
    const pipe = new FakePipe();
    const h = await open(remoteDecision, over(pipe));
    await ask(h);
    h.page.close();
    pipe.measured(2500);
    h.clock.advance(1000);
    expect(h.made).toHaveLength(0);
    expect([h.clock.pending, pipe.watchers.size]).toEqual([0, 0]);
  });

  it('moves a file the link cannot carry over to Live transcode, one way', async () => {
    const pipe = new FakePipe();
    const links: (number | undefined)[] = [];
    const h = await open(
      null,
      over(pipe, {
        nativeFor: async (_file, _transport, _tile, o) => {
          links.push(o?.linkKbps);
          return (o?.linkKbps ?? Infinity) < 3000 ? remoteDecision : null;
        },
      }),
    );
    expect(h.viewer.session.clips[0]?.transcode).toBeFalsy();
    pipe.measured(2500);
    await vi.waitFor(() => expect(h.viewer.session.clips[0]?.transcode).toBe(true));
    expect(links).toEqual([2000]);
    h.page.close();
  });

  async function compare(
    pipe: FakePipe,
    prefs: { transcodeMaxBitrate: number; transcodeSplitBitrate: boolean },
    joins: ClipDecision | null = remoteDecision,
  ) {
    const file = path.join(dir, 'second.mp4');
    fs.writeFileSync(file, Buffer.from([1]));
    pipe.rate = 5000;
    const h = await open(
      remoteDecision,
      over(pipe, {
        nativeFor: async () => joins,
        transcodePrefs: () => prefs,
        setTranscodePref: (m) => {
          prefs.transcodeMaxBitrate = Number((m as { maxBitrateMbps?: number }).maxBitrateMbps);
        },
      }),
    );
    await ask(h);
    const alone = (h.made[0]?.opts as StreamStartOptions).group;
    expect(await h.viewer.addUri(Uri.file(file))).toBe(true);
    await settle();
    const second = h.viewer.session.clips[1]?.id;
    await h.page.send({ type: 'nd', page: 1, clipId: second, m: { type: 'open' } });
    return { h, alone, second };
  }

  it('puts a video into the budget when a second one joins it, and lets it go when it is the last', async () => {
    const pipe = new FakePipe();
    const { h, alone, second } = await compare(pipe, { transcodeMaxBitrate: 0, transcodeSplitBitrate: true });
    expect(alone).toBeNull();
    const [first, other] = h.made;
    const joined = (other?.opts as StreamStartOptions).group;
    expect(joined).toBeTruthy();
    expect(first?.groups).toEqual([joined]);
    h.viewer.session.removeClip(String(second));
    expect(first?.groups).toEqual([joined, { height: 1080, kbps: 8000, fitView: true }]);
    h.page.close();
  });

  it('keeps the only transcoded tile of a Compare within the budget when the user picks a bitrate', async () => {
    const pipe = new FakePipe();
    const { h } = await compare(pipe, { transcodeMaxBitrate: 0, transcodeSplitBitrate: true }, null);
    await h.page.send({ type: 'tileSize', page: 1, tile: { w: 960, h: 540 } });
    const share = Number(h.made[0]?.outputs.at(-1)?.kbps);
    expect(share).toBeLessThan(2500);
    await h.page.send({ type: 'transcodePref', page: 1, maxBitrateMbps: 20 });
    expect(h.made[0]?.outputs.at(-1)?.kbps).toBe(share);
    await h.page.send({ type: 'transcodePref', page: 1, maxBitrateMbps: 1 });
    expect(h.made[0]?.outputs.at(-1)?.kbps).toBeLessThanOrEqual(1000);
    expect(h.made[0]?.bitrates).toEqual([]);
    h.page.close();
  });

  it('with the split off, every tile adapts on its own', async () => {
    const pipe = new FakePipe();
    const { h } = await compare(pipe, { transcodeMaxBitrate: 0, transcodeSplitBitrate: false });
    expect(h.made.map((d) => (d.opts as StreamStartOptions).group)).toEqual([null, null]);
    expect(h.made.flatMap((d) => d.groups)).toEqual([]);
    h.page.close();
  });

  it('leaves a file alone that fits, and does not ask again for the same link', async () => {
    const pipe = new FakePipe();
    const nativeFor = vi.fn(async () => null);
    const h = await open(null, over(pipe, { nativeFor }));
    const id = h.viewer.session.clips[0]?.id;
    pipe.measured(20000);
    await vi.waitFor(() => expect(nativeFor).toHaveBeenCalledTimes(1));
    await settle();
    await h.page.send({ type: 'ready', page: 1 });
    await settle();
    expect(nativeFor).toHaveBeenCalledTimes(1);
    expect(h.viewer.session.clips[0]?.id).toBe(id);
    h.page.close();
  });
});
