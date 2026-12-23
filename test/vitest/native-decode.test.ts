import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  DecoderReply,
  DecoderTools,
  NativeDecoderOptions,
  ProbeResult,
  ProbedVideo,
} from '../../src/ts/decode/contracts';
import { AUDIO_RATE, takeAudio } from '../../src/ts/decode/native/audio-pump';
import { FrameAssembler, STAMP_SILENCE_MS, STAMP_SKEW, pairStamps } from '../../src/ts/decode/native/frame-assembler';
import type { FrameEntry, StampRun } from '../../src/ts/decode/native/frame-assembler';
import { canAdopt, gpuFilterKey, launchCommand } from '../../src/ts/decode/native/native-args';
import { NativeDecoder, nativeCredits } from '../../src/ts/decode/native/native-decoder';
import { appendStderr, describeExit, exitPlan, lossPoint, rejectedMedia } from '../../src/ts/decode/native/native-exit';
import { decodableProbe, isLossy, videoSize, viewCap, viewOf } from '../../src/ts/decode/native/native-size';
import { parseProbe } from '../../src/ts/ffmpeg/probe-parse';
import * as frameserver from '../../src/ts/frameserver';
import type { HostClock, TimerHandle } from '../../src/ts/platform/clock';
import type { MediaProcess, MediaProcessHost, MediaSpawnSpec } from '../../src/ts/platform/process/media-process-host';
import { stillRunning } from '../../src/ts/platform/process/media-process-host';

const SEED = 0x5eed;
const prop = <T extends unknown[]>(property: fc.IProperty<T>, numRuns = 150): void =>
  fc.assert(property, { seed: SEED, numRuns });

const video = (o: Partial<ProbedVideo> = {}): ProbedVideo => ({
  index: 0,
  codec: 'h264',
  width: 320,
  height: 240,
  pixFmt: 'yuv420p',
  fps: 30,
  ...o,
});

describe('native-size', () => {
  it('reads a view only within 16..32768 px', () => {
    expect(viewOf({ w: 1600.4, h: 900.6 })).toEqual({ w: 1600, h: 901 });
    expect(viewOf({ w: 0, h: 0 })).toBeNull();
    expect(viewOf({ w: 40000, h: 900 })).toBeNull();
    expect(viewOf(null)).toBeNull();
    expect(viewOf('1600x900')).toBeNull();
  });

  it('takes a probed stream only with its index, codec and picture size known', () => {
    const v = { index: 0, codec_type: 'video', codec_name: 'h264', height: 240 };
    const a = { index: 1, codec_type: 'audio' };
    const whole = decodableProbe(
      parseProbe(
        {
          streams: [
            { ...v, width: 320 },
            { ...a, codec_name: 'aac' },
          ],
        },
        false,
      ),
    );
    expect([whole.video?.width, whole.video?.height, whole.audio?.index]).toEqual([320, 240, 1]);
    const sizeless = decodableProbe(parseProbe({ streams: [v, a] }, false));
    expect([sizeless.video, sizeless.audio, sizeless.counts]).toEqual([null, null, { audio: 1, sub: 0 }]);
  });

  it('caps frames to the view height step covering the picture, either orientation', () => {
    const uhd = video({ width: 3840, height: 2160 });
    expect(viewCap(uhd, { w: 1600, h: 900 })).toBe(1080);
    expect(viewCap(uhd, { w: 900, h: 1600 })).toBe(1080);
    expect(viewCap(uhd, { w: 400, h: 300 })).toBe(540);
    expect(viewCap(uhd, null)).toBe(Infinity);
  });

  it('is lossy when scaled or not 4:2:0 8-bit', () => {
    expect(isLossy(video(), 320, 240)).toBe(false);
    expect(isLossy(video(), 160, 120)).toBe(true);
    expect(isLossy(video({ pixFmt: 'yuv420p10le' }), 320, 240)).toBe(true);
    expect(isLossy(null, 0, 0)).toBe(false);
  });

  it('sizes frames even, within the source and every cap, keeping the aspect', () => {
    prop(
      fc.property(
        fc.integer({ min: 16, max: 8192 }),
        fc.integer({ min: 16, max: 4320 }),
        fc.integer({ min: 144, max: 4320 }),
        fc.integer({ min: 144, max: 4320 }),
        fc.boolean(),
        fc.constantFrom('stream', 'message', 'pending' as const),
        fc.constantFrom(540, 1080, Infinity),
        (width, height, maxHeight, messageMaxHeight, deep, link, cap) => {
          const s = videoSize(video({ width, height }), link, { maxHeight, messageMaxHeight, deep, viewCap: cap });
          expect(s.width % 2).toBe(0);
          expect(s.height % 2).toBe(0);
          expect(s.height).toBeLessThanOrEqual(height);
          expect(s.height).toBeLessThanOrEqual(link === 'stream' ? maxHeight : Math.min(maxHeight, messageMaxHeight));
          expect(s.height).toBeLessThanOrEqual(cap);
          if (deep) expect(s.height).toBeLessThanOrEqual(maxHeight / Math.SQRT2);
          if (s.height >= 64)
            expect(Math.abs(s.width / s.height - width / height)).toBeLessThan(0.05 * (width / height) + 2 / s.height);
        },
      ),
    );
  });
});

describe('native-args', () => {
  const tools = (o: Partial<DecoderTools> = {}): DecoderTools => ({
    ffmpeg: 'ffmpeg',
    ffprobe: 'ffprobe',
    gpuFilters: new Set(['scale_cuda']),
    ...o,
  });
  const plan = (o: Partial<Parameters<typeof launchCommand>[0]> = {}): Parameters<typeof launchCommand>[0] => ({
    tools: tools(),
    input: 'clip.mkv',
    video: video({ timeBase: '1/1000' }),
    audio: null,
    method: 'none',
    width: 320,
    height: 240,
    fps: 30,
    rate: 48000,
    deep: false,
    seekAt: 0,
    noStamps: false,
    ...o,
  });

  it('keys small inputs apart from their size class', () => {
    expect(gpuFilterKey('scale_cuda', video({ height: 120 }))).toBe('scale_cuda/h264/yuv420p/small');
    expect(gpuFilterKey('scale_cuda', video({ width: 3840, height: 2160 }))).not.toContain('small');
  });

  it('stamps frames with source timestamps on fd 4 when the time base is known', () => {
    const cmd = launchCommand(plan());
    expect(cmd.stamped).toBe(true);
    expect(cmd.args).toContain('-copyts');
    expect(cmd.args.join(' ')).toContain('passthrough');
    expect(cmd.stdio).toEqual(['ignore', 'pipe', 'pipe', 'pipe', 'pipe']);
  });

  it('resamples to a constant rate without stamps, -vsync on legacy builds', () => {
    const plain = launchCommand(plan({ video: video(), audio: { index: 1, codec: 'aac' }, seekAt: 2 }));
    expect(plain.stamped).toBe(false);
    expect(plain.stdio).toHaveLength(4);
    expect(plain.args).toEqual(
      expect.arrayContaining(['-fps_mode', 'cfr', '-r', '30', '-ss', '1.9995', '-map', '0:1', '-ar', '48000']),
    );
    const legacy = launchCommand(plan({ tools: tools({ legacy: true }) }));
    expect(legacy.stamped).toBe(false);
    expect(legacy.args).toEqual(expect.arrayContaining(['-vsync', 'cfr']));
  });

  it('scales on the GPU only for 8-bit output', () => {
    const v = video({ codec: 'hevc', pixFmt: 'yuv420p10le' });
    expect(launchCommand(plan({ method: 'cuda', video: v })).gpuFilter).toBe('scale_cuda');
    expect(launchCommand(plan({ method: 'cuda', video: v, deep: true })).gpuFilter).toBe('');
  });

  it('adopts a prepared run only when it matches and still runs', () => {
    const t = tools();
    const sb = {
      t: 0,
      method: 'none',
      w: 320,
      h: 240,
      deep: false,
      rate: 48000,
      gpuFilter: '',
      gpuFilterKey: '',
      exitCode: null,
    };
    const want = { t: 0, method: 'none', w: 320, h: 240, deep: false, rate: 48000, tools: t };
    expect(canAdopt(sb, want)).toBe(true);
    expect(canAdopt({ ...sb, exitCode: 0 }, want)).toBe(false);
    expect(canAdopt(sb, { ...want, t: 1 })).toBe(false);
    expect(canAdopt(sb, { ...want, w: 640 })).toBe(false);
  });

  it('never adopts a prepared run resampling to another audio rate', () => {
    const t = tools();
    const sb = {
      t: 0,
      method: 'none',
      w: 320,
      h: 240,
      deep: false,
      rate: 48000,
      gpuFilter: '',
      gpuFilterKey: '',
      exitCode: null,
    };
    const want = { t: 0, method: 'none', w: 320, h: 240, deep: false, rate: 44100, tools: t };
    expect(canAdopt(sb, want)).toBe(false);
    expect(canAdopt({ ...sb, rate: 44100 }, want)).toBe(true);
  });

  it('never adopts a prepared run a signal killed before its close event', () => {
    const t = tools();
    const sb = {
      t: 0,
      method: 'cuda',
      w: 320,
      h: 240,
      deep: false,
      rate: 48000,
      gpuFilter: '',
      gpuFilterKey: '',
      exitCode: null,
    };
    const want = { t: 0, method: 'cuda', w: 320, h: 240, deep: false, rate: 48000, tools: t };
    expect(canAdopt({ ...sb, signalCode: 'SIGKILL' as const }, want)).toBe(false);
    expect(canAdopt({ ...sb, signalCode: 'SIGTERM' as const }, want)).toBe(false);
    expect(canAdopt({ ...sb, signalCode: null }, want)).toBe(true);
    expect(stillRunning({ exitCode: null, signalCode: 'SIGKILL' })).toBe(false);
    expect(stillRunning({ exitCode: 1, signalCode: null })).toBe(false);
    expect(stillRunning({ exitCode: null })).toBe(true);
  });

  it('mirrors media/playback/compare-grid.ts nativeCredits', () => {
    const grid = createRequire(import.meta.url)('../../media/dist/playback-core.js').compareGrid as {
      nativeCredits(large: boolean): unknown;
    };
    expect(nativeCredits(false)).toEqual(grid.nativeCredits(false));
    expect(nativeCredits(true)).toEqual(grid.nativeCredits(true));
  });
});

describe('frame-assembler', () => {
  it('cuts any chunking into whole frames, bytes in order', () => {
    prop(
      fc.property(
        fc.integer({ min: 1, max: 64 }),
        fc.integer({ min: 0, max: 6 }),
        fc.array(fc.integer({ min: 1, max: 97 }), { minLength: 1, maxLength: 40 }),
        (frameBytes, frames, cuts) => {
          const all = Buffer.from(Array.from({ length: frameBytes * frames }, (_, i) => i % 251));
          const got: Buffer[] = [];
          const asm = new FrameAssembler(() => frameBytes);
          let off = 0;
          for (let i = 0; off < all.length; i++) {
            const n = cuts[i % cuts.length] ?? 1;
            asm.push(all.subarray(off, off + n), (parts) => got.push(Buffer.concat(parts)));
            off += n;
          }
          expect(got).toHaveLength(frames);
          for (const f of got) expect(f.length).toBe(frameBytes);
          expect(Buffer.concat(got).equals(all)).toBe(true);
        },
      ),
    );
  });

  const run = (o: Partial<StampRun> = {}): StampRun => ({
    t: 0,
    seekAt: 0,
    timeBase: [1, 1000],
    lead: null,
    backoff: 0,
    overshotSrc: NaN,
    awaitingTarget: false,
    raw: [],
    stampQ: [],
    placed: 0,
    resampler: { place: () => ({ hold: 0 }) },
    ...o,
  });
  const view = (): {
    fps: number;
    frameIndex: number;
    frames: FrameEntry[];
    stampOrigin: number;
    seekBackoff: number;
  } => ({ fps: 25, frameIndex: 0, frames: [], stampOrigin: NaN, seekBackoff: 0 });
  const stamp = (n: number, ms: number): { n: number; pts: number; time: number } => ({ n, pts: ms, time: ms / 1000 });

  it('pairs each picture with its stamp, anchored on the first, and never more frames than pictures', () => {
    prop(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 100000 }), { maxLength: 30 }),
        fc.nat({ max: 30 }),
        (times, extra) => {
          const r = run();
          const v = view();
          const sorted = [...times].sort((a, b) => a - b);
          r.raw = [...sorted.map(() => [Buffer.alloc(1)]), ...Array.from({ length: extra }, () => [Buffer.alloc(1)])];
          r.stampQ = sorted.map((ms, i) => stamp(i, ms));
          expect(pairStamps(r, v, false)).toBeNull();
          expect(v.frames).toHaveLength(sorted.length);
          expect(r.raw).toHaveLength(extra);
          if (sorted.length) expect(v.frames[0]?.src).toBe(0);
        },
      ),
    );
  });

  it('stops trusting stamps whose count skips, and restarts a lead without them', () => {
    const r = run({ lead: { start: 0, target: 1, slots: 4 } });
    r.raw = [[Buffer.alloc(1)]];
    r.stampQ = [stamp(3, 0)];
    expect(pairStamps(r, view(), false)).toEqual({ kind: 'lead', target: 1 });
    expect(r.untrusted).toBe(true);
  });

  it('drops pictures before the target and backs off an overshot seek', () => {
    const v = view();
    v.stampOrigin = 0;
    const r = run({ t: 5, seekAt: 5, awaitingTarget: true });
    r.raw = [[Buffer.alloc(1)], [Buffer.alloc(1)]];
    r.stampQ = [stamp(0, 4000), stamp(1, 7000)];
    expect(pairStamps(r, v, false)).toEqual({
      kind: 'overshoot',
      src: 7,
      retry: { seekAt: 1, backoff: 4, overshotSrc: 7 },
    });
    expect(v.frames).toHaveLength(0);
  });
});

describe('audio-pump', () => {
  it('sends whole stereo samples, keeps the rest, and skips sound before audioFrom', () => {
    const v = { audioChunks: [Buffer.alloc(20)], audioBytes: 20, samples: 0, rate: 4, audioFrom: 0.25 };
    const p = takeAudio(v, 0);
    expect(p).toMatchObject({ t: 0.25, rate: 4, n: 1 });
    expect(p?.data.length).toBe(8);
    expect(v.audioBytes).toBe(4);
    expect(v.samples).toBe(2);
    v.audioChunks.push(Buffer.alloc(4));
    v.audioBytes += 4;
    expect(takeAudio({ ...v, audioFrom: 10 }, 0)).toBeNull();
  });

  it('conserves samples across any chunking', () => {
    prop(
      fc.property(fc.array(fc.integer({ min: 0, max: 50 }), { maxLength: 20 }), (sizes) => {
        const v = { audioChunks: [] as Buffer[], audioBytes: 0, samples: 0, rate: 48000, audioFrom: -Infinity };
        let sent = 0;
        for (const n of sizes) {
          v.audioChunks.push(Buffer.alloc(n));
          v.audioBytes += n;
          sent += takeAudio(v, 0)?.n ?? 0;
        }
        const total = sizes.reduce((a, b) => a + b, 0);
        expect(sent).toBe(Math.floor(total / 8));
        expect(v.audioBytes).toBe(total % 8);
      }),
    );
  });
});

describe('native-exit', () => {
  it('reports the last two stderr lines, never a clipped first line', () => {
    const err = { text: '', clipped: false };
    appendStderr(err, `${'x'.repeat(2500)}\nfirst\nsecond\nthird\n`);
    expect(err.clipped).toBe(true);
    expect(describeExit(err, 1, null, null, (s) => s)).toEqual({ failed: true, exit: 'exit 1', why: 'second | third' });
    expect(describeExit({ text: 'http://user:pw@host/x', clipped: true }, 1, null, null, (s) => s).why).toBe('');
    expect(describeExit(err, null, null, new Error('spawn ENOENT'), (s) => s).why).toBe('spawn ENOENT');
  });

  it('falls back one step at a time', () => {
    const base = {
      failed: true,
      gotOutput: false,
      stamped: true,
      stderr: 'No such filter: metadata',
      gpuFilter: 'scale_cuda',
      method: 'cuda',
    };
    expect(exitPlan(base)).toBe('no-stamps');
    expect(exitPlan({ ...base, stamped: false })).toBe('gpu-filter');
    expect(exitPlan({ ...base, stamped: false, gpuFilter: '' })).toBe('method');
    expect(exitPlan({ ...base, stamped: false, gpuFilter: '', method: 'none' })).toBe('fail');
    expect(exitPlan({ ...base, failed: false })).toBe('end');
  });

  it('blames the media only for a started ffmpeg that exited with an error code', () => {
    expect(rejectedMedia(null, 42, 1, null)).toBe(true);
    expect(rejectedMedia(new Error('x'), 42, 1, null)).toBe(false);
    expect(rejectedMedia(null, undefined, 1, null)).toBe(false);
    expect(rejectedMedia(null, 42, null, 'SIGKILL')).toBe(false);
  });

  it('resumes after the pictures sent, measuring progress by pictures read', () => {
    expect(
      lossPoint({
        hasVideo: true,
        base: 2,
        t: 2,
        fps: 25,
        frameIndex: 50,
        read: 75,
        samples: 0,
        rate: 48000,
        audioBytes: 0,
      }),
    ).toEqual({ resume: 4, reached: 5, sentTo: 2 });
  });
});

// ---- NativeDecoder over a fake process host and clock ----

class FakeStream extends EventEmitter {
  paused = false;
  destroyed = false;
  isPaused(): boolean {
    return this.paused;
  }
  pause(): this {
    this.paused = true;
    return this;
  }
  resume(): this {
    this.paused = false;
    return this;
  }
  setEncoding(): this {
    return this;
  }
  destroy(): this {
    this.destroyed = true;
    return this;
  }
}

class FakeProcess extends EventEmitter {
  readonly stdin = null;
  readonly stdout = new FakeStream();
  readonly stderr = new FakeStream();
  readonly stdio: (FakeStream | null)[];
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  readonly kills: (NodeJS.Signals | number | undefined)[] = [];
  readonly startedAt = 0;
  constructor(
    readonly spec: MediaSpawnSpec,
    readonly pid = 1000,
  ) {
    super();
    this.stdio = [
      null,
      this.stdout,
      this.stderr,
      ...Array.from({ length: Math.max(0, (spec.stdio?.length ?? 3) - 3) }, () => new FakeStream()),
    ];
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.kills.push(signal);
    this.killed = true;
    return true;
  }
  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
    this.emit('close', code, signal);
  }
}

class FakeHost implements MediaProcessHost {
  readonly procs: FakeProcess[] = [];
  spawn(spec: MediaSpawnSpec): MediaProcess {
    const p = new FakeProcess(spec, 1000 + this.procs.length);
    this.procs.push(p);
    return p as unknown as MediaProcess;
  }

  last(): FakeProcess {
    const p = this.procs.at(-1);
    if (!p) throw new Error('nothing spawned');
    return p;
  }
}

class FakeClock implements HostClock {
  t = 0;
  private next = 1;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();
  now(): number {
    return this.t;
  }
  set(fn: () => void, ms: number): TimerHandle {
    const id = this.next++;
    this.timers.set(id, { at: this.t + ms, fn });
    return id as unknown as TimerHandle;
  }

  clear(handle: TimerHandle | null | undefined): void {
    this.timers.delete(handle as unknown as number);
  }
  pending(): number {
    return this.timers.size;
  }
  advance(ms: number): void {
    const until = this.t + ms;
    for (;;) {
      const due = [...this.timers].filter(([, x]) => x.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.t = due[1].at;
      due[1].fn();
    }
    this.t = until;
  }
}

interface Rig {
  readonly nd: NativeDecoder;
  readonly host: FakeHost;
  readonly clock: FakeClock;
  readonly posted: DecoderReply[];
  readonly raw: DecoderReply[];
  readonly failures: string[];
}

function rig(probed: ProbeResult, o: Partial<NativeDecoderOptions> = {}): Rig {
  const host = new FakeHost();
  const clock = new FakeClock();
  const posted: DecoderReply[] = [];
  const raw: DecoderReply[] = [];
  const failures: string[] = [];
  const nd = new NativeDecoder({
    tools: { ffmpeg: 'fake-ffmpeg', ffprobe: 'fake-ffprobe', gpuFilters: new Set() },
    file: 'clip.mkv',
    probed,
    method: 'none',
    maxHeight: 240,
    post: (m) => posted.push(m),
    postRaw: (m) => raw.push(m),
    log: () => {},
    onFail: (why) => failures.push(why),
    processHost: host,
    clock,
    ...o,
  });
  return { nd, host, clock, posted, raw, failures };
}

const plain: ProbeResult = { duration: 2, video: video({ width: 32, height: 24 }), audio: null };
const frameBytes = (32 * 24 * 3) / 2;
const frame = (n = 1): Buffer => Buffer.alloc(frameBytes * n, 7);

describe('NativeDecoder', () => {
  afterEach(() => frameserver.stop());

  it('spawns through the process host at below-normal priority with one pipe per stream', async () => {
    const { nd, host } = rig({ ...plain, audio: { index: 1, codec: 'aac' } });
    await nd.handle({ type: 'open' });
    expect(host.procs).toHaveLength(1);
    expect(host.last().spec).toMatchObject({
      command: 'fake-ffmpeg',
      lowerPriority: true,
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    });
    nd.dispose();
  });

  describe('a tile report while the decoder is still opening', () => {
    const uhd: ProbeResult = { ...plain, video: video({ width: 3840, height: 2160 }) };
    const fit = { fitView: true, maxHeight: 2160, messageMaxHeight: 2160 };
    /** Opens on a 1400x788 picture and reports `view` before the decoder has started. */
    const openAnd = async (view: { readonly w: number; readonly h: number }): Promise<Rig> => {
      const r = rig(uhd, fit);
      const opening = r.nd.handle({ type: 'open', view: { w: 1400, h: 788 } });
      r.nd.setView(view);
      await opening;
      return r;
    };
    const refreshes = (r: Rig): number => r.posted.filter((m) => m.type === 'refresh').length;

    it('starts at the opening size, once, when the report was measured on a canvas not sized yet', async () => {
      const r = await openAnd({ w: 1400, h: 700 });
      expect([r.nd.w, r.nd.h]).toEqual([1920, 1080]);
      r.nd.setView({ w: 1400, h: 788 });
      expect([r.host.procs.length, refreshes(r)]).toEqual([1, 0]);
      await r.nd.handle({ type: 'seek', gen: 1, t: 1 });
      expect([r.nd.w, r.nd.h]).toEqual([1920, 1080]);
      r.nd.dispose();
    });

    it('takes the smaller size at the next seek when the panel really shrank', async () => {
      const r = await openAnd({ w: 900, h: 506 });
      expect([r.nd.w, r.nd.h, r.host.procs.length]).toEqual([1920, 1080, 1]);
      await r.nd.handle({ type: 'seek', gen: 1, t: 1 });
      expect([r.nd.w, r.nd.h]).toEqual([960, 540]);
      r.nd.dispose();
    });

    it('starts at the larger size, once, when the panel really grew', async () => {
      const r = await openAnd({ w: 2560, h: 1440 });
      expect([r.nd.w, r.nd.h, r.host.procs.length, refreshes(r)]).toEqual([2560, 1440, 1, 0]);
      r.nd.dispose();
    });
  });

  it("keeps the page's audio rate to the decoder it was told to", async () => {
    const sound: ProbeResult = { ...plain, audio: { index: 1, codec: 'aac' } };
    const a = rig(sound);
    await a.nd.handle({ type: 'audioRate', rate: 44100 });
    await a.nd.handle({ type: 'open' });
    expect(a.nd.rate).toBe(44100);
    const b = rig(sound);
    await b.nd.handle({ type: 'open' });
    expect(b.nd.rate).toBe(AUDIO_RATE);
    const streams = b.posted.find((m) => m.type === 'streams') as
      | { info: { audio: { sampleRate: number } } }
      | undefined;
    expect(streams?.info.audio.sampleRate).toBe(AUDIO_RATE);
    a.nd.dispose();
    b.nd.dispose();
  });

  it('prepares the loop at an audio rate told mid-run and adopts it on the wrap', async () => {
    const { nd, host } = rig({ ...plain, audio: { index: 1, codec: 'aac' } });
    await nd.handle({ type: 'open' });
    const first = host.last();
    expect(first.spec.args).toEqual(expect.arrayContaining(['-ar', String(AUDIO_RATE)]));
    await nd.handle({ type: 'audioRate', rate: 44100 });
    nd.prepareLoop();
    const standby = host.last();
    expect(standby).not.toBe(first);
    expect(standby.spec.args).toEqual(expect.arrayContaining(['-ar', '44100']));
    expect(nd.rate).toBe(AUDIO_RATE);
    nd.startAt(0);
    expect(host.procs).toHaveLength(2);
    expect(standby.kills).toEqual([]);
    expect(nd.proc).toBe(standby);
    expect(nd.rate).toBe(44100);
    nd.dispose();
  });

  it("drops a replaced run's late pictures and exit after a seek", async () => {
    const { nd, host, raw, failures } = rig(plain);
    await nd.handle({ type: 'open' });
    const first = host.last();
    await nd.handle({ type: 'seek', gen: 1, t: 1 });
    expect(first.kills).toEqual(['SIGKILL']);
    first.stdout.emit('data', frame(2));
    first.exit(1);
    await nd.handle({ type: 'more', gen: 1 });
    expect(raw).toHaveLength(0);
    expect(failures).toEqual([]);
    host.last().stdout.emit('data', frame());
    expect(raw.map((m) => [m.type, m.gen])).toEqual([['ndv', 1]]);
    nd.dispose();
  });

  it('ignores credits of an older generation', async () => {
    const { nd, host, raw } = rig(plain);
    await nd.handle({ type: 'open' });
    host.last().stdout.emit('data', frame());
    await nd.handle({ type: 'more', gen: 7 });
    expect(raw).toHaveLength(0);
    nd.dispose();
  });

  it('disposes mid-flight: kills ffmpeg, clears its timers, and late callbacks do nothing', async () => {
    const stamped: ProbeResult = { ...plain, video: video({ width: 32, height: 24, timeBase: '1/1000' }) };
    const { nd, host, clock, raw, posted, failures } = rig(stamped);
    await nd.handle({ type: 'open' });
    const p = host.last();
    p.stdout.emit('data', frame(STAMP_SKEW));
    expect(clock.pending()).toBe(1);
    nd.dispose();
    expect(p.kills).toEqual(['SIGKILL']);
    expect(p.stdout.destroyed).toBe(true);
    expect(clock.pending()).toBe(0);
    const before = posted.length;
    p.stdout.emit('data', frame());
    p.exit(1);
    clock.advance(60000);
    await nd.handle({ type: 'more', gen: 0 });
    expect([raw.length, posted.length, failures.length]).toEqual([0, before, 0]);
    expect(nd.frames).toHaveLength(0);
  });

  it('decodes on without source times when the stamp pipe stays silent', async () => {
    const stamped: ProbeResult = { ...plain, video: video({ width: 32, height: 24, timeBase: '1/1000' }) };
    const { nd, host, clock, raw } = rig(stamped);
    await nd.handle({ type: 'open' });
    const p = host.last();
    expect(p.spec.stdio).toHaveLength(5);
    await nd.handle({ type: 'more', gen: 0 });
    p.stdout.emit('data', frame(STAMP_SKEW));
    expect(p.stdout.isPaused()).toBe(true);
    expect(raw).toHaveLength(0);
    clock.advance(STAMP_SILENCE_MS);
    expect(nd.noStamps).toBe(true);
    expect(p.stdout.isPaused()).toBe(false);
    expect(raw).toHaveLength(STAMP_SKEW);
    expect(raw.every((m) => m.type === 'ndv' && !('src' in m))).toBe(true);
    nd.dispose();
  });

  it('drops the GPU scaler first, then the GPU method, keeping the seek', async () => {
    const main10: ProbeResult = {
      ...plain,
      video: video({ codec: 'hevc', pixFmt: 'yuv420p10le', width: 320, height: 240 }),
    };
    const { nd, host, failures } = rig(main10, {
      method: 'cuda',
      tools: { ffmpeg: 'fake-ffmpeg', ffprobe: 'fake-ffprobe', gpuFilters: new Set(['scale_cuda']) },
    });
    await nd.handle({ type: 'open' });
    await nd.handle({ type: 'seek', gen: 1, t: 0.5 });
    expect(host.last().spec.args).toContain('-hwaccel_output_format');
    host.last().exit(1);
    expect(host.procs).toHaveLength(3);
    expect(host.last().spec.args).not.toContain('-hwaccel_output_format');
    expect(host.last().spec.args).toEqual(expect.arrayContaining(['-hwaccel', 'cuda', '-ss', '0.4995']));
    host.last().exit(1);
    expect(nd.method).toBe('none');
    expect(host.last().spec.args).not.toContain('-hwaccel');
    host.last().stderr.emit('data', 'Invalid data found\n');
    host.last().exit(1);
    expect(failures).toEqual(['Invalid data found']);
    nd.dispose();
  });

  it("prepares the loop's run at the end and kills it after the standby time", async () => {
    const { nd, host, clock } = rig(plain);
    await nd.handle({ type: 'open' });
    host.last().exit(0);
    expect(nd.ended).toBe(true);
    const standby = host.last();
    expect(nd.standby).toBe(standby);
    clock.advance(20000);
    expect(standby.kills).toEqual(['SIGKILL']);
    expect(nd.standby).toBeNull();
    nd.dispose();
  });

  it('sends frames as messages when the editor does not connect in time', async () => {
    const { nd, clock, posted } = rig(plain, { transport: 'http', origin: 'vscode-webview://test' });
    const opened = nd.handle({ type: 'open' });
    for (let i = 0; i < 50 && !posted.some((m) => m.type === 'link'); i++)
      await new Promise((r) => {
        setImmediate(r);
      });
    expect(posted.map((m) => m.type)).toEqual(['link']);
    expect(nd.link).toBe('pending');
    clock.advance(3000);
    await opened;
    expect(nd.link).toBe('message');
    expect(posted.map((m) => m.type)).toEqual(['link', 'streams']);
    nd.dispose();
  });
});
