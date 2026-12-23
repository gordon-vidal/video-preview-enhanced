import { EventEmitter } from 'node:events';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { DecoderReply } from '../../src/ts/decode/contracts';
import { opusArgs } from '../../src/ts/decode/stream/audio-track';
import { limitFrames, spliceKeyframe } from '../../src/ts/decode/stream/encode-args';
import { EncodedStream } from '../../src/ts/decode/stream/encoded-stream';
import {
  REMOTE_STEP_BACK_LEAD_S,
  STEP_BACK_LEAD_S,
  STEP_BACK_SPAN_S,
  fitSizeOf,
  quickSize,
  stepBackStart,
  viewCapOf,
} from '../../src/ts/decode/stream/output-size';
import type { EncodedStreamOptions, StreamProbe, StreamTools } from '../../src/ts/decode/stream/stream-view';
import { TranscodeHostState, transcodeHostState } from '../../src/ts/decode/stream/transcode-host-state';
import { createGpuSessions } from '../../src/ts/gpu-session-arbiter';
import type { GpuSessionArbiter } from '../../src/ts/gpu-session-arbiter';
import type { HostClock, TimerHandle } from '../../src/ts/platform/clock';
import type { MediaProcess, MediaProcessHost, MediaSpawnSpec } from '../../src/ts/platform/process/media-process-host';

const SEED = 0x5eed;
const prop = <T extends unknown[]>(property: fc.IProperty<T>, numRuns = 200): void =>
  fc.assert(property, { seed: SEED, numRuns });

// ---- H.264 access units as ffmpeg's h264_metadata=aud=insert writes them ----

const AUD = [0, 0, 0, 1, 9, 0x10];
const nal = (type: number): number[] => [0, 0, 0, 1, type, 0x88, 0x84, 0x21];
const keyUnit = (): Buffer => Buffer.from([...AUD, ...nal(0x67), ...nal(0x68), ...nal(0x65)]);
const deltaUnit = (): Buffer => Buffer.from([...AUD, ...nal(0x41)]);
/** Units, then the next unit's delimiter so the last one is whole. */
const units = (...u: Buffer[]): Buffer => Buffer.concat([...u, Buffer.from(AUD)]);

describe('output-size', () => {
  it('fits even sizes within the source, the lock or every cap, at the source aspect', () => {
    prop(
      fc.property(
        fc.integer({ min: 64, max: 8192 }),
        fc.integer({ min: 64, max: 4320 }),
        fc.integer({ min: 144, max: 4320 }),
        fc.constantFrom(0, 360, 720, 1080),
        fc.constantFrom(540, 1080, Infinity),
        fc.constantFrom(360, 720, Infinity),
        (width, height, maxHeight, lockHeight, viewCap, tierHeight) => {
          const s = fitSizeOf({ width, height }, { lockHeight, maxHeight, viewCap, tierHeight });
          expect(s.w % 2).toBe(0);
          expect(s.h % 2).toBe(0);
          expect(s.h).toBeLessThanOrEqual(height);
          if (lockHeight) expect(s.h).toBeLessThanOrEqual(lockHeight);
          else expect(s.h).toBeLessThanOrEqual(Math.min(maxHeight, viewCap, tierHeight));
          if (s.h >= 64) expect(Math.abs(s.w / s.h - width / height)).toBeLessThan(0.02 * (width / height) + 4 / s.h);
        },
      ),
    );
  });

  it('caps to the standard height covering the view, either orientation, and not without a view', () => {
    const uhd = { width: 3840, height: 2160 };
    expect(viewCapOf(uhd, { w: 1600, h: 900 }, true)).toBe(1080);
    expect(viewCapOf(uhd, { w: 900, h: 1600 }, true)).toBe(1080);
    expect(viewCapOf(uhd, { w: 400, h: 300 }, true)).toBe(540);
    expect(viewCapOf(uhd, { w: 1600, h: 900 }, false)).toBe(Infinity);
    expect(viewCapOf(uhd, null, true)).toBe(Infinity);
  });

  it('makes quick pictures a quarter size, even and at least 2', () => {
    prop(
      fc.property(fc.integer({ min: 0, max: 8192 }), (x) => {
        const q = quickSize(x);
        expect(q % 2).toBe(0);
        expect(q).toBeGreaterThanOrEqual(2);
        expect(Math.abs(q - x / 2)).toBeLessThanOrEqual(2);
      }),
    );
  });

  it('starts a step back early, on the frame grid, only just before the held packets', () => {
    prop(
      fc.property(
        fc.integer({ min: 0, max: 36000 }),
        fc.integer({ min: 0, max: 600 }),
        fc.constantFrom(24, 25, 30, 60),
        fc.boolean(),
        fc.boolean(),
        (frame, gapFrames, fps, hasPackets, remote) => {
          const t = frame / fps;
          const from = (frame + gapFrames) / fps;
          const start = stepBackStart(t, { from, base: from, hasPackets, fps, remote });
          const near = hasPackets && t < from && from - t <= STEP_BACK_SPAN_S;
          if (!near) {
            expect(start).toBe(t);
            return;
          }
          expect(start).toBeLessThanOrEqual(t);
          expect(t - start).toBeLessThanOrEqual((remote ? REMOTE_STEP_BACK_LEAD_S : STEP_BACK_LEAD_S) + 1 / fps + 1e-9);
          expect(Math.abs(start * fps - Math.round(start * fps))).toBeLessThan(1e-6);
        },
      ),
    );
  });
});

describe('encode-args', () => {
  it('takes an IDR as a splice point only with its own SPS and PPS ahead of it', () => {
    const packet = (b: Buffer, idr = true): { idr: boolean; data: Uint8Array } => ({ idr, data: new Uint8Array(b) });
    expect(spliceKeyframe(packet(keyUnit()))).toBe(true);
    expect(spliceKeyframe(packet(Buffer.from([...AUD, ...nal(0x68), ...nal(0x65)])))).toBe(false);
    expect(spliceKeyframe(packet(Buffer.from([...AUD, ...nal(0x65), ...nal(0x67), ...nal(0x68)])))).toBe(false);
    expect(spliceKeyframe(packet(keyUnit(), false))).toBe(false);
  });

  it('limits frames just before the output and tunes libopus for 20 ms packets', () => {
    expect(limitFrames(['-i', 'a', 'pipe:1'], 3)).toEqual(['-i', 'a', '-frames:v', '3', 'pipe:1']);
    expect(opusArgs('libopus')).toEqual([
      '-c:a',
      'libopus',
      '-strict',
      '-2',
      '-b:a',
      '96k',
      '-vbr',
      'off',
      '-frame_duration',
      '20',
    ]);
    expect(opusArgs('opus')).not.toContain('-vbr');
  });

  it('records the live video pipeline mode and leaves it intact for audio args', async () => {
    const r = rig();
    await r.s.handle({ type: 'open' });
    const live = r.host.last().spec.args.join(' ');
    expect(live).toContain('-f h264 pipe:1');
    expect(live).toContain('-r 30');
    const mode = r.s.pipelineMode;
    expect(r.s.args(2, true).join(' ')).toContain('-f s16le pipe:1');
    expect(r.s.pipelineMode).toBe(mode);
  });
});

describe('SeekHistoryBuffer under the stream', () => {
  it("reads and writes the history under the stream's own names", () => {
    const { s } = rig();
    prop(
      fc.property(
        fc.integer({ min: 0, max: 1e6 }),
        fc.integer({ min: 0, max: 1e6 }),
        fc.integer({ min: 0, max: 1e3 }),
        (a, b, c) => {
          s.vBase = a / 30;
          s.aNext = b;
          s.frameIndex = c;
          expect([s.buf.vBase, s.buf.aNext, s.buf.frameIndex]).toEqual([a / 30, b, c]);
          s.buf.reset(a / 30);
          expect([s.base, s.vBase, s.vNext, s.aNext, s.vAll.length]).toEqual([a / 30, a / 30, 0, 0, 0]);
        },
      ),
      50,
    );
  });

  it('keeps sound and picture of one start together: a seek into the held picture starts no process', async () => {
    const r = rig({ probed: probe({ audio: { index: 1 } }) });
    await r.s.handle({ type: 'open' });
    const [video, sound] = r.host.procs;
    expect(sound?.spec.args).toContain('s16le');
    video?.stdout.emit('data', units(keyUnit(), deltaUnit(), deltaUnit(), deltaUnit()));
    sound?.stdout.emit('data', Buffer.alloc(48000 * 4));
    await r.s.handle({ type: 'seek', gen: 1, t: 2 / 30 });
    expect(r.host.procs).toHaveLength(2);
    expect(r.posted.at(-1)).toMatchObject({ type: 'seeked', gen: 1 });
    expect(r.s.proc).toBe(video);
    expect(r.s.audioProc).toBe(sound);
  });
});

// ---- EncodedStream over a fake process host and clock ----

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
  destroy(): this {
    this.destroyed = true;
    return this;
  }
}

class FakeProcess extends EventEmitter {
  readonly stdin = new FakeStream();
  readonly stdout = new FakeStream();
  readonly stderr = new FakeStream();
  readonly stdio = [this.stdin, this.stdout, this.stderr];
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  readonly kills: (NodeJS.Signals | number | undefined)[] = [];
  readonly startedAt = 0;
  constructor(
    readonly spec: MediaSpawnSpec,
    readonly pid: number,
  ) {
    super();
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

function probe(o: Partial<StreamProbe> = {}, video: Partial<NonNullable<StreamProbe['video']>> = {}): StreamProbe {
  return {
    duration: 60,
    formatName: 'matroska,webm',
    audio: null,
    ...o,
    video: { index: 0, codec: 'hevc', width: 1920, height: 1080, pixFmt: 'yuv420p', fps: 30, ...video },
  };
}

interface Rig {
  readonly s: EncodedStream;
  readonly host: FakeHost;
  readonly clock: FakeClock;
  readonly posted: DecoderReply[];
  readonly logs: string[];
  readonly fails: string[];
}

const TOOLS: StreamTools = { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' };

function rig(o: Partial<EncodedStreamOptions> = {}, shared: { host?: FakeHost; clock?: FakeClock } = {}): Rig {
  const host = shared.host ?? new FakeHost();
  const clock = shared.clock ?? new FakeClock();
  const posted: DecoderReply[] = [];
  const logs: string[] = [];
  const fails: string[] = [];
  const s = new EncodedStream({
    tools: TOOLS,
    file: '/v/clip.mkv',
    probed: probe(),
    post: (m) => posted.push(m),
    log: (l) => logs.push(l),
    onFail: (why) => fails.push(why),
    encoder: 'libx264',
    remote: false,
    warm: false,
    fitView: false,
    processHost: host,
    hostClock: clock,
    hostState: new TranscodeHostState(),
    ...o,
  });
  return { s, host, clock, posted, logs, fails };
}

const arbiter = (clock: FakeClock, limit: number): GpuSessionArbiter =>
  createGpuSessions(limit, {
    clock: {
      now: () => clock.now(),
      setTimeout: (fn, ms) => clock.set(fn, ms),
      clearTimeout: (h) => clock.clear(h as TimerHandle),
    },
  });

const batches = (r: Rig): DecoderReply[] => r.posted.filter((m) => m.type === 'batch');

describe('EncodedStream late callbacks', () => {
  it("drops a replaced encode's output and exit after a seek", async () => {
    const r = rig();
    await r.s.handle({ type: 'open' });
    const first = r.host.last();
    first.stdout.emit('data', units(keyUnit(), deltaUnit()));
    await r.s.handle({ type: 'seek', gen: 1, t: 30 });
    expect(first.kills).toContain('SIGKILL');
    expect(first.stdout.destroyed).toBe(true);
    expect(r.s.proc).toBeNull();
    // The start waits out the spawn gap; the old process speaks in the meantime.
    first.stdout.emit('data', units(keyUnit(), deltaUnit(), deltaUnit()));
    first.exit(0);
    await r.s.handle({ type: 'more', gen: 0 });
    expect(r.s.proc).toBeNull();
    expect(r.s.videoEnded).toBe(false);
    expect(r.s.vAll).toHaveLength(0);
    expect(batches(r)).toHaveLength(0);
    r.clock.advance(400);
    expect(r.host.procs).toHaveLength(2);
    const next = r.host.last();
    expect(r.s.proc).toBe(next);
    await r.s.handle({ type: 'more', gen: 1 });
    next.stdout.emit('data', units(keyUnit(), deltaUnit()));
    expect(batches(r)).toEqual([
      expect.objectContaining({
        gen: 1,
        video: [expect.objectContaining({ key: true, t: 30 }), expect.objectContaining({ key: false })],
      }),
    ]);
    expect(r.fails).toEqual([]);
  });

  it('starts nothing and posts nothing for a process that ends after the tab is hidden', async () => {
    const r = rig();
    await r.s.handle({ type: 'open' });
    const first = r.host.last();
    await r.s.handle({ type: 'hidden', on: true });
    expect(first.kills).toContain('SIGKILL');
    first.stdout.emit('data', units(keyUnit()));
    first.exit(null, 'SIGKILL');
    r.clock.advance(30000);
    expect(r.host.procs).toHaveLength(1);
    expect(r.s.proc).toBeNull();
    expect(r.clock.pending()).toBe(0);
    expect(r.fails).toEqual([]);
    expect(r.logs).toContain('live transcode: tab hidden, ffmpeg stopped until it is shown');
  });

  it('clears a deferred start and ignores every late event after dispose', async () => {
    const r = rig();
    await r.s.handle({ type: 'open' });
    const first = r.host.last();
    await r.s.handle({ type: 'seek', gen: 1, t: 30 });
    expect(r.clock.pending()).toBe(1);
    r.s.dispose();
    expect(r.clock.pending()).toBe(0);
    first.stdout.emit('data', units(keyUnit()));
    first.exit(1);
    r.clock.advance(30000);
    await r.s.handle({ type: 'more', gen: 1 });
    expect(r.host.procs).toHaveLength(1);
    expect(r.fails).toEqual([]);
    expect(batches(r)).toHaveLength(0);
  });
});

describe('EncodedStream seek bursts', () => {
  it('starts ffmpeg three times for 25 seeks 25 ms apart, the last start at the last target', async () => {
    const r = rig();
    await r.s.handle({ type: 'open' });
    r.clock.advance(300);
    const targets = Array.from({ length: 25 }, (_, i) => 20 + i * 5.3);
    for (const [i, t] of targets.entries()) {
      await r.s.handle({ type: 'seek', gen: i + 1, t });
      r.clock.advance(25);
    }
    r.clock.advance(400);
    // The first seek after a quiet spell starts at once, the others wait for a quiet spell, at most 400 ms.
    expect(r.host.procs).toHaveLength(1 + 3);
    expect(r.clock.pending()).toBe(0);
    expect(r.s.proc).toBe(r.host.last());
    for (const p of r.host.procs.slice(0, -1)) expect(p.kills).toContain('SIGKILL');
    const seeked = r.posted.filter((m) => m.type === 'seeked');
    expect(seeked.map((m) => m.gen)).toEqual(targets.map((_, i) => i + 1));
    const last = Math.floor((targets.at(-1) ?? NaN) * 30 + 1e-6) / 30;
    await r.s.handle({ type: 'more', gen: targets.length });
    r.host.last().stdout.emit('data', units(keyUnit(), deltaUnit()));
    expect(batches(r)).toEqual([
      expect.objectContaining({
        gen: targets.length,
        video: [expect.objectContaining({ key: true, t: last }), expect.anything()],
      }),
    ]);
    expect(r.fails).toEqual([]);
  });
});

describe('EncodedStream overlap', () => {
  async function playingWithOverlap(): Promise<Rig & { live: FakeProcess; overlap: FakeProcess }> {
    const r = rig();
    await r.s.handle({ type: 'open' });
    await r.s.handle({ type: 'playback', playing: true });
    const live = r.host.last();
    live.stdout.emit('data', units(keyUnit(), deltaUnit(), deltaUnit(), deltaUnit()));
    r.s.setMaxBitrateMbps(5);
    expect(r.host.procs).toHaveLength(2);
    const overlap = r.host.last();
    expect(r.s.overlap?.proc).toBe(overlap);
    expect(r.s.proc).toBe(live);
    return { ...r, live, overlap };
  }

  it("drains a failed replacement's paused stdout and restarts once, keeping the live encode until then", async () => {
    const r = await playingWithOverlap();
    // Its first keyframe arrives long before the live encode reaches the splice point: it waits, paused.
    r.overlap.stdout.emit('data', units(keyUnit()));
    expect(r.overlap.stdout.paused).toBe(true);
    expect(r.s.proc).toBe(r.live);
    r.overlap.exit(1);
    expect(r.overlap.stdout.destroyed).toBe(true);
    expect(r.s.overlap).toBeNull();
    expect(r.live.kills).toContain('SIGKILL');
    expect(r.host.procs).toHaveLength(3);
    expect(r.s.proc).toBe(r.host.last());
    expect(r.logs.some((l) => l.startsWith('live transcode: video overlap failed (exit 1'))).toBe(true);
    r.live.exit(null, 'SIGKILL');
    expect(r.host.procs).toHaveLength(3);
    expect(r.s.proc).toBe(r.host.last());
    expect(r.fails).toEqual([]);
  });

  it('promotes the replacement synchronously once the live encode has produced up to the splice', async () => {
    const r = await playingWithOverlap();
    const spliceT = r.s.overlap?.spliceT ?? NaN;
    r.overlap.stdout.emit('data', units(keyUnit(), deltaUnit()));
    expect(r.s.proc).toBe(r.live);
    r.live.stdout.emit('data', units(...Array.from({ length: Math.round(spliceT * 30) }, () => deltaUnit())));
    expect(r.s.proc).toBe(r.overlap);
    expect(r.s.overlap).toBeNull();
    expect(r.s.vBase).toBe(spliceT);
    expect(r.live.kills).toContain('SIGKILL');
    expect(r.overlap.stdout.paused).toBe(false);
    expect(r.logs).toContain(`live transcode: video encoder switched at ${spliceT.toFixed(3)} s`);
  });
});

describe('EncodedStream GPU admission', () => {
  const gpuRig = (clock: FakeClock, gpu: GpuSessionArbiter, o: Partial<EncodedStreamOptions> = {}): Rig =>
    rig({ encoder: 'h264_nvenc', cpuEncoder: 'libx264', gpuSessions: gpu, ...o }, { clock });

  // Every session is held by a paused job: the start stops it and waits for its process to exit.
  const heldByJob = (
    gpu: GpuSessionArbiter,
  ): { token: ReturnType<GpuSessionArbiter['acquire']>; stopped: () => boolean } => {
    let stopped = false;
    const token = gpu.acquire('fill', {
      preempt: () => {
        stopped = true;
      },
    });
    return { token, stopped: () => stopped };
  };

  it('starts when a session frees (the control case)', async () => {
    const clock = new FakeClock();
    const gpu = arbiter(clock, 1);
    const job = heldByJob(gpu);
    const r = gpuRig(clock, gpu);
    await r.s.handle({ type: 'open' });
    expect(r.s.admission).not.toBeNull();
    expect(r.host.procs).toHaveLength(0);
    expect(job.stopped()).toBe(true);
    gpu.release(job.token);
    clock.advance(1000);
    expect(r.host.procs).toHaveLength(1);
    expect(r.host.last().spec.args).toContain('h264_nvenc');
  });

  it.each<[string, Partial<EncodedStreamOptions>, (s: EncodedStream) => unknown]>([
    ['a Compare output', { maxHeight: 540 }, (s) => s.setCompareOutput(1080, 0)],
    ['its view', { fitView: true }, (s) => s.handle({ type: 'view', w: 1920, h: 1080 })],
  ])('tells the page the new size when %s grows it while the first start waits', async (_what, options, grow) => {
    const clock = new FakeClock();
    const gpu = arbiter(clock, 1);
    const job = heldByJob(gpu);
    const r = gpuRig(clock, gpu, options);
    await r.s.handle({ type: 'open', view: { w: 960, h: 540 } });
    await grow(r.s);
    gpu.release(job.token);
    clock.advance(1000);
    r.host.last().stdout.emit('data', units(keyUnit(), deltaUnit()));
    expect(r.s.spawns).toBe(1);
    const told = r.posted.filter((m) => m.type === 'transcodeInfo');
    expect(told.at(-1)).toMatchObject({ transcode: { w: 1920, h: 1080 } });
  });

  it('says nothing more at the first picture of a start at the size the page already has', async () => {
    const r = rig();
    await r.s.handle({ type: 'open' });
    r.host.last().stdout.emit('data', units(keyUnit(), deltaUnit()));
    expect(r.posted.filter((m) => m.type === 'transcodeInfo')).toEqual([]);
  });

  it('never starts or holds a session after dispose while waiting for admission', async () => {
    const clock = new FakeClock();
    const gpu = arbiter(clock, 1);
    const job = heldByJob(gpu);
    const r = gpuRig(clock, gpu);
    await r.s.handle({ type: 'open' });
    expect(r.s.admission).not.toBeNull();
    r.s.dispose();
    expect(r.s.admission).toBeNull();
    gpu.release(job.token);
    clock.advance(30000);
    expect(r.host.procs).toHaveLength(0);
    expect(gpu.used).toBe(0);
    expect(r.s.gpuToken).toBeNull();
  });

  it('keeps a session until the last process that encoded with it has closed', async () => {
    const clock = new FakeClock();
    const gpu = arbiter(clock, 2);
    const r = gpuRig(clock, gpu);
    await r.s.handle({ type: 'open' });
    const first = r.host.last();
    expect(gpu.used).toBe(1);
    r.s.dispose();
    expect(first.kills).toContain('SIGKILL');
    expect(gpu.used).toBe(1);
    first.exit(null, 'SIGKILL');
    expect(gpu.used).toBe(0);
  });
});

describe('TranscodeHostState budgets', () => {
  it('runs at most maxFills fills across streams; a closed fill frees its slot', async () => {
    const hostState = new TranscodeHostState(1);
    const host = new FakeHost();
    const clock = new FakeClock();
    const a = rig({ hostState }, { host, clock });
    const b = rig({ hostState }, { host, clock });
    await a.s.handle({ type: 'open' });
    await b.s.handle({ type: 'open' });
    await a.s.handle({ type: 'fill', id: 'a1', from: 1, to: 2 });
    const fill = host.last();
    expect(fill.spec.args).toEqual(expect.arrayContaining(['-frames:v', '30']));
    expect(hostState.fillsRunning).toBe(1);
    await b.s.handle({ type: 'fill', id: 'b1', from: 1, to: 2 });
    expect(b.posted.at(-1)).toEqual({ type: 'fillBatch', id: 'b1', video: [], done: true, error: 'busy' });
    expect(transcodeHostState.fillsRunning).toBe(0);
    fill.exit(0);
    expect(hostState.fillsRunning).toBe(0);
    const before = host.procs.length;
    await b.s.handle({ type: 'fill', id: 'b2', from: 1, to: 2 });
    expect(host.procs).toHaveLength(before + 1);
    expect(hostState.fillsRunning).toBe(1);
  });

  it('numbers every encode host-wide, so two encodes of the same frames never pass as one', async () => {
    const hostState = new TranscodeHostState();
    const a = rig({ hostState });
    const b = rig({ hostState });
    await a.s.handle({ type: 'open' });
    await b.s.handle({ type: 'open' });
    a.host.last().stdout.emit('data', units(keyUnit()));
    b.host.last().stdout.emit('data', units(keyUnit()));
    expect(a.s.vAll[0]?.enc).not.toBe(b.s.vAll[0]?.enc);
    expect(hostState.encodeSeq).toBe(2);
  });

  it('skips a failed tone-mapper on every later stream of the same ffmpeg, not on another host state', async () => {
    const clock = new FakeClock();
    const gpu = arbiter(clock, 8);
    const tools: StreamTools = {
      ffmpeg: 'ffmpeg',
      ffprobe: 'ffprobe',
      gpuFilters: new Set(['libplacebo', 'zscale', 'tonemap']),
    };
    const hdr = probe({}, { colorTransfer: 'smpte2084', pixFmt: 'yuv420p10le' });
    const hostState = new TranscodeHostState();
    const make = (state: TranscodeHostState): Rig =>
      rig(
        { tools, probed: hdr, encoder: 'h264_nvenc', cpuEncoder: 'libx264', gpuSessions: gpu, hostState: state },
        { clock },
      );
    const a = make(hostState);
    await a.s.handle({ type: 'open' });
    const first = a.host.last();
    expect(first.spec.args.join(' ')).toContain('libplacebo');
    first.exit(1);
    expect(hostState.badTonemapFor(tools).has('libplacebo')).toBe(true);
    const retry = a.host.last().spec.args.join(' ');
    expect(retry).not.toContain('libplacebo');
    expect(retry).toContain('zscale');
    const b = make(hostState);
    await b.s.handle({ type: 'open' });
    expect(b.host.last().spec.args.join(' ')).not.toContain('libplacebo');
    expect(b.s.badTonemap).toBe(a.s.badTonemap);
    const c = make(new TranscodeHostState());
    await c.s.handle({ type: 'open' });
    expect(c.host.last().spec.args.join(' ')).toContain('libplacebo');
  });

  it("starts CPU sharp frames up to its slots, the priority tile's first, skipping cancelled ones", () => {
    const state = new TranscodeHostState(2, 1);
    const ran: string[] = [];
    const job = (name: string, priority = false): { priority: boolean; run: () => void; cancelled: boolean } => ({
      priority,
      cancelled: false,
      run: () => ran.push(name),
    });
    state.queueCpuSharp(job('a'));
    const b = job('b');
    state.queueCpuSharp(b);
    state.queueCpuSharp(job('c', true));
    state.queueCpuSharp(job('d'));
    expect(ran).toEqual(['a']);
    b.cancelled = true;
    state.releaseCpuSharp();
    expect(ran).toEqual(['a', 'c']);
    state.releaseCpuSharp();
    expect(ran).toEqual(['a', 'c', 'd']);
    state.releaseCpuSharp();
    state.releaseCpuSharp();
    expect(state.cpuSharpActive).toBe(0);
  });

  it('shares one tone-mapper memory per tools object, a fresh one for anything else', () => {
    const state = new TranscodeHostState();
    const tools = { ffmpeg: 'x' };
    expect(state.badTonemapFor(tools)).toBe(state.badTonemapFor(tools));
    expect(state.badTonemapFor({ ffmpeg: 'x' })).not.toBe(state.badTonemapFor(tools));
    expect(state.badTonemapFor(null)).not.toBe(state.badTonemapFor(null));
  });

  it('absorbs a deferred spawn error when ffmpeg returns without pipes (EMFILE/ENFILE)', async () => {
    const { EventEmitter } = await import('node:events');
    const em = new EventEmitter();
    const pipelessHost: MediaProcessHost = {
      spawn: () => {
        const child = Object.assign(em, {
          pid: undefined,
          stdin: null,
          stdout: null,
          stderr: null,
          stdio: [null, null, null],
          exitCode: null,
          signalCode: null,
          killed: false,
          startedAt: 0,
          kill: () => false,
        }) as unknown as MediaProcess;
        queueMicrotask(() => em.emit('error', new Error('spawn EMFILE')));
        return child;
      },
    };
    const fails: string[] = [];
    const r = rig({ processHost: pipelessHost, onFail: (m) => fails.push(m) });
    await r.s.handle({ type: 'open' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fails).toHaveLength(1);
    expect(fails[0]).toContain('output pipes');
  });
});
