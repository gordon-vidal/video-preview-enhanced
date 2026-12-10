import { describe, expect, it } from 'vitest';
import {
  MAX_FRAME_REQUEST,
  createSequenceDecoder,
  createUrlDecoder,
  sequenceFacts,
} from '../../src/ts/unified-sources';
import type {
  HlsNetFile,
  HlsPlan,
  HlsSubtitle,
  HlsVariant,
  InnerDecoder,
  NetFile,
  NetOptions,
  SourceIo,
  UrlDecision,
  UrlDeps,
  UrlInfo,
  UrlProbe,
  UrlSource,
} from '../../src/ts/unified-sources';
import type { HostToPage } from '../../media/wire/hostToPage';

const tick = async (n = 20): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

interface IoRig extends SourceIo {
  readonly raw: HostToPage[];
  readonly logs: string[];
}

const ioRig = (): IoRig => {
  const raw: HostToPage[] = [];
  const logs: string[] = [];
  return {
    raw,
    logs,
    post: () => {},
    postRaw: (m) => {
      raw.push(m);
    },
    log: (m) => {
      logs.push(m);
    },
    onFail: () => {},
  };
};

const ofType = <T extends HostToPage['type']>(io: IoRig, type: T): Array<HostToPage<T>> =>
  io.raw.filter((m): m is HostToPage<T> => m.type === type);

describe('sequenceFacts', () => {
  it('estimates the size from up to 50 frames and times the sequence at its rate', async () => {
    const files = Array.from({ length: 100 }, (_, i) => `f${i}.png`);
    const asked: string[] = [];
    const facts = await sequenceFacts({ files, dir: '/d', name: 'f' }, 25, async (f) => {
      asked.push(f);
      if (f === 'f1.png') throw new Error('gone');
      return { size: 10 };
    });
    expect(asked).toHaveLength(50);
    expect(facts).toEqual({ fps: 25, frames: 100, duration: 4, size: Math.round(((49 * 10) / 50) * 100) });
  });

  it('plays at 30 fps when the rate is not a positive number, and an empty sequence is empty', async () => {
    expect(await sequenceFacts({ files: ['a'], dir: '/d', name: 'a' }, 0, async () => ({ size: 3 }))).toEqual({
      fps: 30,
      frames: 1,
      duration: 1 / 30,
      size: 3,
    });
    expect(await sequenceFacts({ files: [], dir: '/d', name: 'a' }, Number.NaN, async () => ({ size: 3 }))).toEqual({
      fps: 30,
      frames: 0,
      duration: 0,
      size: 0,
    });
  });
});

describe('createSequenceDecoder', () => {
  const frames = (io: IoRig) => ofType(io, 'frame');

  it('answers each asked index in order, tagged with the request', async () => {
    const io = ioRig();
    const reads: string[] = [];
    const d = createSequenceDecoder({ source: { files: ['a', 'b', 'c'] } }, io, {
      readFile: async (f) => {
        reads.push(f);
        return Buffer.from(f);
      },
    });
    await d.handle({ type: 'frames', indices: [2, 0], req: 7 });
    expect(reads).toEqual(['c', 'a']);
    expect(frames(io)).toEqual([
      { type: 'frame', index: 2, data: new Uint8Array(Buffer.from('c')), req: 7 },
      { type: 'frame', index: 0, data: new Uint8Array(Buffer.from('a')), req: 7 },
    ]);
  });

  it('answers a missing or unreadable frame empty, so the request settles', async () => {
    const io = ioRig();
    const d = createSequenceDecoder({ source: { files: ['a', 'b'] } }, io, {
      readFile: async (f) => {
        if (f === 'b') throw new Error('EACCES');
        return Buffer.from(f);
      },
    });
    await d.handle({ type: 'frames', indices: [1, 5], req: 1.5 });
    expect(frames(io)).toEqual([
      { type: 'frame', index: 1, data: new Uint8Array(0) },
      { type: 'frame', index: 5, data: new Uint8Array(0) },
    ]);
    expect(io.logs).toEqual(['frame 1: EACCES']);
  });

  it('ignores anything that is not a bounded list of whole, non-negative indices', () => {
    const io = ioRig();
    const d = createSequenceDecoder({ source: { files: ['a'] } }, io, { readFile: async () => Buffer.from('x') });
    const sparse: number[] = [];
    sparse[1] = 0;
    for (const m of [
      null,
      'frames',
      { type: 'frame', indices: [0] },
      { type: 'frames', indices: 0 },
      { type: 'frames', indices: Array.from({ length: MAX_FRAME_REQUEST + 1 }, () => 0) },
      { type: 'frames', indices: [-1] },
      { type: 'frames', indices: [0.5] },
      { type: 'frames', indices: ['0'] },
      { type: 'frames', indices: sparse },
    ]) {
      expect(d.handle(m)).toBeUndefined();
    }
    expect(d.handle({ type: 'frames', indices: Array.from({ length: MAX_FRAME_REQUEST }, () => 0) })).toBeInstanceOf(
      Promise,
    );
  });

  it('runs requests one after another', async () => {
    const io = ioRig();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const d = createSequenceDecoder({ source: { files: ['a', 'b'] } }, io, {
      readFile: async (f) => {
        if (f === 'a') await gate;
        return Buffer.from(f);
      },
    });
    void d.handle({ type: 'frames', indices: [0], req: 1 });
    const second = d.handle({ type: 'frames', indices: [1], req: 2 });
    await tick();
    expect(frames(io)).toEqual([]);
    release();
    await second;
    expect(frames(io).map((m) => m.req)).toEqual([1, 2]);
  });

  it('stops answering once disposed and has no files without a list', async () => {
    const io = ioRig();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const d = createSequenceDecoder({ source: { files: ['a', 'b'] } }, io, {
      readFile: async () => {
        await gate;
        return Buffer.from('x');
      },
    });
    const pending = d.handle({ type: 'frames', indices: [0, 1] });
    d.dispose();
    release();
    await pending;
    expect(frames(io)).toEqual([]);
    expect(d.handle({ type: 'frames', indices: [0] })).toBeUndefined();

    const none = ioRig();
    await createSequenceDecoder({}, none).handle({ type: 'frames', indices: [0] });
    expect(frames(none)).toEqual([{ type: 'frame', index: 0, data: new Uint8Array(0) }]);
  });
});

class FakeNeedsFfmpeg extends Error {
  readonly needsFfmpeg = true;

  constructor(readonly why: string) {
    super(`${why} needs native ffmpeg`);
  }
}

class FakeProtected extends Error {
  readonly protected = true;

  constructor(drm: string) {
    super(`${drm} protected`);
  }
}

class FakeHttpFile implements NetFile {
  static failWith: Error | null = null;
  static opened: FakeHttpFile[] = [];
  readonly size: number;
  readonly duration = 0;
  closed = false;
  readonly reads: Array<[number, number]> = [];
  readError: Error | null = null;

  constructor(
    readonly info: UrlInfo,
    readonly opts: NetOptions,
  ) {
    if (FakeHttpFile.failWith) throw FakeHttpFile.failWith;
    this.size = info.size ?? 0;
    FakeHttpFile.opened.push(this);
  }

  async read(pos: number, len: number): Promise<Uint8Array> {
    this.reads.push([pos, len]);
    if (this.readError) throw this.readError;
    return Buffer.alloc(Math.min(len, 4), 9);
  }

  close(): void {
    this.closed = true;
  }
}

class FakeHlsFile implements HlsNetFile {
  static opened: FakeHlsFile[] = [];
  readonly size = 1000;
  readonly duration = 12.25;
  readonly segments = 3;
  readonly fmp4 = false;
  readonly encrypted = true;
  readonly variant: HlsVariant | null;
  closed = false;

  constructor(
    readonly plan: HlsPlan,
    readonly opts: NetOptions,
  ) {
    this.variant = plan.variant ?? null;
    FakeHlsFile.opened.push(this);
  }

  async open(onProgress: (n: number, all: number) => void): Promise<void> {
    onProgress(1, 3);
  }
  async read(): Promise<Uint8Array> {
    return Buffer.from('head');
  }
  close(): void {
    this.closed = true;
  }
}

const variants: HlsVariant[] = [
  { width: 640, height: 360, bandwidth: 800000, codecs: 'avc1.4d401e', subtitles: 'subs' },
  { width: 1920, height: 1080, bandwidth: 5000000, codecs: 'x'.repeat(100) },
  { width: 3840, height: 2160, bandwidth: 15000000 },
];

interface UrlRig {
  readonly io: IoRig;
  readonly U: UrlSource & { readonly opens: Array<{ pick: 'auto' | number; maxHeight: number }> };
  readonly inner: InnerDecoder & { readonly handled: unknown[]; disposed: number; hidden: boolean[]; lost: boolean };
  readonly natives: Array<{ d: UrlDecision; input: unknown; onFail: (err: unknown) => void }>;
  readonly decides: Array<{ stream: boolean; forced?: boolean }>;
}

interface RigOptions {
  readonly info?: UrlInfo | Error;
  readonly plan?: (pick: 'auto' | number, maxHeight: number) => HlsPlan;
  readonly tools?: string | null;
  readonly probe?: UrlProbe | Error | null;
  readonly decision?: UrlDecision;
  readonly subs?: HlsSubtitle[];
  readonly deps?: Partial<UrlDeps<string, string>>;
  readonly url?: string;
}

const urlRig = (o: RigOptions = {}): UrlRig & { decoder: ReturnType<typeof createUrlDecoder> } => {
  const io = ioRig();
  const opens: Array<{ pick: 'auto' | number; maxHeight: number }> = [];
  FakeHttpFile.opened = [];
  FakeHlsFile.opened = [];
  const U = {
    opens,
    redact: (u: string) => u.replace(/\?.*$/, '?…'),
    inspect: async () => {
      if (o.info instanceof Error) throw o.info;
      return o.info ?? { kind: 'media', size: 100, rangeOk: true };
    },
    hlsOpen: async (_info: UrlInfo, _opts: NetOptions, x: { pick: 'auto' | number; maxHeight: number }) => {
      opens.push({ pick: x.pick, maxHeight: x.maxHeight });
      if (!o.plan) throw new Error('bad playlist');
      return o.plan(x.pick, x.maxHeight);
    },
    dashLive: (text: string | undefined) => text === 'live',
    streamStart: () => 4.5,
    hlsSubtitles: async (_plan: HlsPlan, _opts: NetOptions, x: { start: number | null }) => {
      expect(x.start).toBe(4.5);
      return o.subs ?? [];
    },
    Protected: FakeProtected,
    NeedsFfmpeg: FakeNeedsFfmpeg,
    HlsFile: FakeHlsFile,
    HttpFile: FakeHttpFile,
  };
  const inner = {
    handled: [] as unknown[],
    disposed: 0,
    hidden: [] as boolean[],
    lost: true,
    handle(m: unknown) {
      this.handled.push(m);
      return 'inner';
    },
    dispose() {
      this.disposed++;
    },
    setHidden(on: boolean) {
      this.hidden.push(on);
    },
    lossy() {
      return this.lost;
    },
  };
  const natives: UrlRig['natives'] = [];
  const decides: UrlRig['decides'] = [];
  const deps: UrlDeps<string, string> = {
    urlsource: U,
    netOpts: () => ({ strictSSL: true }),
    tools: async () => (o.tools === undefined ? null : o.tools),
    probe: async () => {
      if (o.probe instanceof Error) throw o.probe;
      return o.probe ?? null;
    },
    ffInput: (info) => `ff:${info.kind}`,
    decide: ({ stream, forced }) => {
      decides.push(forced === undefined ? { stream } : { stream, forced });
      return forced
        ? { use: 'native', method: 'forced' }
        : (o.decision ?? { use: 'builtin', reason: 'h264 plays here' });
    },
    openNative: ({ d, input, onFail }) => {
      natives.push({ d, input, onFail });
      return inner;
    },
    ...o.deps,
  };
  const decoder = createUrlDecoder(
    { label: 'clip', source: { url: o.url ?? 'https://example.test/v.mp4?token=1' } },
    io,
    deps,
  );
  return { io, U, inner, natives, decides, decoder };
};

const plan = (over: Partial<HlsPlan> = {}): HlsPlan => ({
  master: { media: [{ type: 'SUBTITLES', url: 'https://example.test/subs.m3u8' }] },
  variants,
  variant: variants[0],
  auto: true,
  index: 0,
  ...over,
});

describe('createUrlDecoder: plain files with the built-in decoder', () => {
  it('connects, reads blocks over HTTP and tells the page it is a URL', async () => {
    const r = urlRig({ info: { kind: 'media', size: 100, rangeOk: true } });
    await tick();
    expect(ofType(r.io, 'status')[0]).toEqual({ type: 'status', text: 'Connecting to example.test…' });
    expect(r.io.logs).toContain('url https://example.test/v.mp4?…: media, 100 bytes, ranges yes');
    expect(r.io.logs).toContain('decoding with libav.js (vpe) over HTTP');
    expect(ofType(r.io, 'stream')).toEqual([{ type: 'stream' }]);
    expect(ofType(r.io, 'libav')).toEqual([
      {
        type: 'libav',
        meta: { size: 100, duration: 0, label: '', url: true, native: false, host: 'example.test' },
      },
    ]);
    expect(await r.decoder.readBlock(10, 3)).toEqual(new Uint8Array(Buffer.alloc(3, 9)));
    expect(await r.decoder.readBlock(0, 64 * 1024 * 1024)).toHaveLength(4);
    expect(FakeHttpFile.opened[0]?.reads.at(-1)).toEqual([0, 8 * 1024 * 1024]);
    expect(r.decoder.handle({ type: 'x' })).toBeUndefined();
    expect(r.decoder.lossy()).toBe(false);
    expect(r.decoder.setQuality('auto')).toBeUndefined();
  });

  it('refuses bad block reads and answers a failed read empty, with one toast', async () => {
    const r = urlRig();
    expect(await r.decoder.readBlock(0, 1)).toBeNull();
    await tick();
    expect(await r.decoder.readBlock(-1, 1)).toBeNull();
    expect(await r.decoder.readBlock(1.5, 1)).toBeNull();
    expect(await r.decoder.readBlock(0, 0)).toBeNull();
    const file = FakeHttpFile.opened[0];
    if (!file) throw new Error('no file');
    file.readError = new Error('socket hang up');
    expect(await r.decoder.readBlock(0, 1)).toEqual(new Uint8Array(0));
    expect(await r.decoder.readBlock(5, 1)).toEqual(new Uint8Array(0));
    expect(ofType(r.io, 'toast')).toEqual([
      { type: 'toast', text: 'clip: socket hang up. Check the connection and open the URL again.', ms: 6000 },
    ]);
    expect(r.io.logs).toContain('read 5+1: socket hang up');
  });

  it('reports a size it does not know', async () => {
    const r = urlRig({ info: { kind: 'media', rangeOk: false } });
    await tick();
    expect(r.io.logs).toContain('url https://example.test/v.mp4?…: media, size unknown, ranges no');
  });

  it('closes the file on dispose', async () => {
    const r = urlRig();
    await tick();
    r.decoder.dispose();
    expect(FakeHttpFile.opened[0]?.closed).toBe(true);
    expect(await r.decoder.readBlock(0, 1)).toBeNull();
  });
});

describe('createUrlDecoder: failures', () => {
  it('names the URL, redacted, when it cannot be opened', async () => {
    const r = urlRig({ info: new Error('ECONNREFUSED') });
    await tick();
    expect(ofType(r.io, 'error')).toEqual([
      { type: 'error', message: 'ECONNREFUSED', hint: 'Could not open https://example.test/v.mp4?….' },
    ]);
    expect(r.io.logs).toEqual(['error: ECONNREFUSED']);
  });

  it('turns away a web page', async () => {
    const r = urlRig({ info: { kind: 'html' } });
    await tick();
    expect(ofType(r.io, 'error')[0]).toMatchObject({ message: 'This URL is a web page, not a video' });
    expect(ofType(r.io, 'error')[0]?.hint).toMatch(/YouTube are not supported/);
  });

  it('offers ffmpeg setup for a DASH stream when there is none', async () => {
    const r = urlRig({ info: { kind: 'dash', text: 'vod' } });
    await tick();
    expect(ofType(r.io, 'error')).toEqual([
      {
        type: 'error',
        message: 'A DASH stream needs native ffmpeg',
        action: 'setupFfmpeg',
        hint: expect.stringMatching(/^The built-in decoder plays direct video links/),
      },
    ]);
    const live = urlRig({ info: { kind: 'dash', text: 'live' } });
    await tick();
    expect(ofType(live.io, 'error')[0]?.message).toBe('A live DASH stream needs native ffmpeg');
  });

  it('explains why ffmpeg is not used when the host knows', async () => {
    const r = urlRig({ info: { kind: 'dash' }, deps: { why: () => 'Restricted Mode.' } });
    await tick();
    expect(ofType(r.io, 'error')).toEqual([
      { type: 'error', message: 'A DASH stream needs native ffmpeg', hint: 'Restricted Mode.' },
    ]);
  });

  it('says ffmpeg failed too, without its words, when the probe failed', async () => {
    const r = urlRig({
      info: { kind: 'dash' },
      tools: 'ff',
      probe: new Error('Server returned 403 for https://x/?secret'),
    });
    await tick();
    expect(ofType(r.io, 'error')).toEqual([
      {
        type: 'error',
        message: 'A DASH stream needs native ffmpeg',
        hint: 'ffmpeg could not open it either. Details are in the Video Preview Enhanced output.',
      },
    ]);
    expect(r.io.logs).toContain('ffprobe failed: Server returned 403 for https://x/?secret');
  });

  it('reports a playlist that cannot be read', async () => {
    const r = urlRig({ info: { kind: 'hls' } });
    await tick();
    expect(ofType(r.io, 'error')).toEqual([
      {
        type: 'error',
        message: 'bad playlist',
        hint: 'Could not read the HLS playlist of https://example.test/v.mp4?….',
      },
    ]);
  });

  it('refuses DRM-protected HLS', async () => {
    const r = urlRig({ info: { kind: 'hls' }, plan: () => plan({ drm: 'Widevine' }) });
    await tick();
    expect(ofType(r.io, 'error')[0]).toMatchObject({ message: 'Widevine protected' });
    expect(ofType(r.io, 'error')[0]?.hint).toMatch(/^DRM-protected video \(SAMPLE-AES/);
  });

  it('refuses a protected file the built-in reader finds', async () => {
    FakeHttpFile.failWith = new FakeProtected('FairPlay');
    try {
      const r = urlRig();
      await tick();
      expect(ofType(r.io, 'error')[0]).toMatchObject({ message: 'FairPlay protected' });
      expect(ofType(r.io, 'error')[0]?.hint).toMatch(/^DRM-protected video needs a licence/);
    } finally {
      FakeHttpFile.failWith = null;
    }
  });

  it('passes other reader errors on as they are', async () => {
    FakeHttpFile.failWith = new Error('no byte ranges');
    try {
      const r = urlRig();
      await tick();
      expect(ofType(r.io, 'error')).toEqual([{ type: 'error', message: 'no byte ranges', hint: '' }]);
    } finally {
      FakeHttpFile.failWith = null;
    }
  });
});

describe('createUrlDecoder: native ffmpeg', () => {
  const probed: UrlProbe = { video: { codec: 'hevc' }, duration: 60 };

  it('plays with native ffmpeg when the decision says so, and routes page messages to it', async () => {
    const r = urlRig({ tools: 'ff', probe: probed, decision: { use: 'native', method: 'cuda' } });
    await tick();
    expect(r.decides).toEqual([{ stream: false }]);
    expect(r.natives).toHaveLength(1);
    expect(r.natives[0]?.input).toBe('ff:media');
    expect(r.io.logs).toContain('decoder: native ffmpeg (cuda): undefined');
    expect(ofType(r.io, 'status').map((m) => m.text)).toEqual([
      'Connecting to example.test…',
      'Reading the video with ffmpeg…',
    ]);
    expect(ofType(r.io, 'libav')).toEqual([
      {
        type: 'libav',
        meta: { size: 0, duration: 0, label: '', native: true, live: false, url: true, host: 'example.test' },
      },
    ]);
    expect(r.decoder.handle({ type: 'seek' })).toBe('inner');
    expect(r.inner.handled).toEqual([{ type: 'seek' }]);
    r.decoder.setHidden(true);
    expect(r.inner.hidden).toEqual([true]);
    expect(r.decoder.lossy()).toBe(true);
    expect(FakeHttpFile.opened).toEqual([]);
    r.decoder.dispose();
    expect(r.inner.disposed).toBe(1);
  });

  it('uses the built-in decoder when the decision says so, and logs why', async () => {
    const r = urlRig({ tools: 'ff', probe: probed });
    await tick();
    expect(r.io.logs).toContain('decoder: built-in: h264 plays here');
    expect(r.natives).toEqual([]);
    expect(FakeHttpFile.opened).toHaveLength(1);
  });

  it('ignores a probe with neither video nor audio', async () => {
    const r = urlRig({ tools: 'ff', probe: { duration: 3 } });
    await tick();
    expect(r.decides).toEqual([]);
    expect(FakeHttpFile.opened).toHaveLength(1);
  });

  it('falls back to native ffmpeg when the built-in reader cannot read the file', async () => {
    FakeHttpFile.failWith = new Error('too large');
    try {
      const r = urlRig({ tools: 'ff', probe: probed });
      await tick();
      expect(r.decides).toEqual([{ stream: false }, { stream: false, forced: true }]);
      expect(r.natives[0]?.d).toEqual({ use: 'native', method: 'forced' });
      expect(r.io.logs).toContain("the built-in decoder can't read it (too large); native ffmpeg instead");
    } finally {
      FakeHttpFile.failWith = null;
    }
  });

  it('does not fall back to ffmpeg when the decoder setting is builtin', async () => {
    FakeHttpFile.failWith = new Error('too large');
    try {
      const r = urlRig({ tools: 'ff', probe: probed, deps: { builtinOnly: () => true } });
      await tick();
      expect(r.natives).toEqual([]);
      expect(ofType(r.io, 'error')[0]?.message).toBe('too large');
    } finally {
      FakeHttpFile.failWith = null;
    }
  });

  it('retries with the built-in decoder when native ffmpeg fails, and says so if that fails too', async () => {
    const r = urlRig({
      info: { kind: 'dash' },
      tools: 'ff',
      probe: probed,
      decision: { use: 'native', method: 'none' },
    });
    await tick();
    expect(r.natives).toHaveLength(1);
    r.natives[0]?.onFail(new Error('exit 1'));
    await tick();
    expect(r.inner.disposed).toBe(1);
    expect(r.io.logs).toContain("native ffmpeg can't play this URL (exit 1); trying the built-in decoder");
    expect(ofType(r.io, 'error')).toEqual([
      {
        type: 'error',
        message: 'A DASH stream needs native ffmpeg',
        hint: 'Native ffmpeg failed on it. Details are in the Video Preview Enhanced output.',
      },
    ]);
  });

  it('ignores a native failure after dispose', async () => {
    const r = urlRig({ tools: 'ff', probe: probed, decision: { use: 'native' } });
    await tick();
    r.decoder.dispose();
    r.natives[0]?.onFail(new Error('late'));
    await tick();
    expect(r.io.logs.some((l) => l.includes('late'))).toBe(false);
  });

  it('clears the duration of a live stream before native playback', async () => {
    const pr: UrlProbe = { video: {}, duration: 99 };
    const r = urlRig({
      info: { kind: 'dash', text: 'live' },
      tools: 'ff',
      probe: pr,
      decision: { use: 'native', method: 'auto' },
    });
    await tick();
    expect(pr.duration).toBe(0);
    expect(ofType(r.io, 'libav')[0]?.meta).toMatchObject({ live: true });
    expect(r.io.logs).toContain('decoder: native ffmpeg (auto): dash stream');
    expect(ofType(r.io, 'status')[1]?.text).toBe('Reading the stream with ffmpeg…');
  });
});

describe('createUrlDecoder: HLS', () => {
  it('plays a VOD playlist with the built-in decoder, lists its variants and sends its subtitles', async () => {
    const r = urlRig({
      info: { kind: 'hls' },
      plan: () => plan(),
      subs: [
        { id: 's1', name: 'English', lang: 'en', default: true, text: 'WEBVTT' },
        { id: 's2', name: 'Broken', error: 'x' },
        { id: 's3', name: 'Forced', forced: true, text: 'WEBVTT' },
      ],
      deps: { planText: () => ' [plan]' },
    });
    await tick();
    expect(r.U.opens).toEqual([{ pick: 'auto', maxHeight: 1080 }]);
    expect(r.io.logs).toContain('url https://example.test/v.mp4?…: hls [plan]');
    expect(r.io.logs).toContain(
      'HLS for the built-in decoder: 3 MPEG-TS segments (AES-128, decrypted here), 1000 bytes, 12.3 s, variant 640x360 800000 b/s',
    );
    expect(ofType(r.io, 'status').at(-1)?.text).toBe('Reading the HLS playlist… 1 / 3 segments');
    expect(ofType(r.io, 'stream')).toEqual([
      {
        type: 'stream',
        quality: {
          pick: 'auto',
          current: 0,
          variants: [
            { id: 0, width: 640, height: 360, bandwidth: 800000, codecs: 'avc1.4d401e' },
            { id: 1, width: 1920, height: 1080, bandwidth: 5000000, codecs: 'x'.repeat(80) },
            { id: 2, width: 3840, height: 2160, bandwidth: 15000000, codecs: '' },
          ],
        },
      },
    ]);
    expect(ofType(r.io, 'libav')[0]?.meta).toMatchObject({ size: 1000, duration: 12.25, native: false });
    const subs = ofType(r.io, 'subs');
    expect(subs).toHaveLength(1);
    expect(subs[0]?.files?.map((f) => [f.id, f.name, f.title, f.lang, f.auto, f.flags, f.stream])).toEqual([
      ['s1', 'English.vtt', 'English', 'en', true, [], true],
      ['s3', 'Forced.vtt', 'Forced', undefined, false, ['forced'], true],
    ]);
    expect(subs[0]?.tracks).toBe(subs[0]?.files);
  });

  it('caps Auto at 1080p for the built-in decoder after a native-sized pick', async () => {
    const r = urlRig({
      info: { kind: 'hls' },
      tools: 'ff',
      probe: null,
      plan: (_pick, maxHeight) =>
        plan({ variant: maxHeight > 1080 ? variants[2] : variants[1], index: maxHeight > 1080 ? 2 : 1 }),
    });
    await tick();
    expect(r.U.opens).toEqual([
      { pick: 'auto', maxHeight: 4320 },
      { pick: 'auto', maxHeight: 1080 },
    ]);
    expect(FakeHlsFile.opened[0]?.variant).toBe(variants[1]);
  });

  it('switches quality by reopening, and refuses picks it cannot make', async () => {
    const r = urlRig({
      info: { kind: 'hls' },
      plan: (pick) => plan(pick === 'auto' ? {} : { auto: false, index: pick, variant: variants[pick] }),
    });
    await tick();
    expect(r.decoder.setQuality(5)).toBeUndefined();
    expect(r.decoder.setQuality(-1)).toBeUndefined();
    expect(r.decoder.setQuality('auto')).toBeUndefined();
    const first = FakeHlsFile.opened[0];
    const reload = r.decoder.setQuality(1);
    expect(reload).toBeInstanceOf(Promise);
    await reload;
    await tick();
    expect(first?.closed).toBe(true);
    expect(r.U.opens.at(-1)).toEqual({ pick: 1, maxHeight: 1080 });
    expect(r.io.logs).toContain('quality: 1920x1080 5000000 b/s, reloading');
    expect(r.decoder.setQuality(1)).toBeUndefined();
    await r.decoder.setQuality('auto');
    expect(r.io.logs).toContain('quality: auto, reloading');
  });

  it('lists no quality for one variant or a live playlist, and fetches no subtitles live', async () => {
    const one = urlRig({ info: { kind: 'hls' }, plan: () => plan({ variants: [variants[0] as HlsVariant] }) });
    await tick();
    expect(ofType(one.io, 'stream')).toEqual([{ type: 'stream' }]);
    const live = urlRig({
      info: { kind: 'hls' },
      tools: 'ff',
      probe: { video: {} },
      decision: { use: 'native', method: 'auto' },
      plan: () => plan({ live: true }),
      subs: [{ name: 'never', text: '' }],
    });
    await tick();
    expect(ofType(live.io, 'stream')).toEqual([{ type: 'stream' }]);
    expect(ofType(live.io, 'subs')).toEqual([]);
    expect(live.io.logs).toContain('url https://example.test/v.mp4?…: hls (live)');
  });

  it('reads the subtitle start from the first bytes when ffmpeg plays the stream', async () => {
    const heads: HlsPlan[] = [];
    const r = urlRig({
      info: { kind: 'hls' },
      tools: 'ff',
      probe: { video: {} },
      decision: { use: 'native', method: 'auto' },
      plan: () => plan(),
      subs: [{ id: 'a', name: 'A', text: 'WEBVTT' }],
      deps: {
        firstBytes: async (p) => {
          heads.push(p);
          return Buffer.from('ts');
        },
      },
    });
    await tick();
    expect(heads).toHaveLength(1);
    expect(ofType(r.io, 'subs')).toHaveLength(1);
  });

  it('logs a subtitle failure instead of failing playback', async () => {
    const r = urlRig({
      info: { kind: 'hls' },
      plan: () => plan(),
      deps: { netOpts: () => ({}) },
    });
    r.U.hlsSubtitles = async () => {
      throw new Error('404');
    };
    await tick();
    expect(r.io.logs).toContain('HLS subtitles: 404');
    expect(ofType(r.io, 'error')).toEqual([]);
  });
});
