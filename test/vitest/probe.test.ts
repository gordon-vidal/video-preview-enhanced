import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaProcess, MediaProcessHost, MediaSpawnSpec } from '../../src/ts/platform/process/media-process-host';
import {
  CHECK_RATE,
  CLIPS,
  COMFORT_FPS,
  HYSTERESIS,
  STATE_KEY,
  STOP_FPS,
  decodedPerInput,
  ffReference,
  ffRun,
  ffSpawn,
  fingerprint,
  latest,
  loopList,
  outSize,
  pickMethod,
  referenceArgs,
  runArgs,
  runProbe,
  save,
  segmentOf,
  segmentSpeed,
  stored,
  table,
} from '../../src/ts/probe';
import type { BenchItem, BenchRecord, RecordState, RunProbeOptions } from '../../src/ts/probe';
import { FRAME_BYTES, firstError } from '../../src/ts/ffmpeg/bench/bench-args';
import type { RunOutcome } from '../../src/ts/ffmpeg/bench/bench';

const dir = mkdtempSync(join(tmpdir(), 'vpe-bench-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A scripted benchmark child: the test writes its stderr and pipes and decides when it closes. */
class FakeProc extends EventEmitter implements MediaProcess {
  readonly pid = 42;
  readonly stdin = null;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdio: (PassThrough | null)[];
  readonly startedAt = 0;
  exitCode: number | null = null;
  killed = false;
  kills = 0;

  constructor(pipes: number) {
    super();
    this.stdio = [null, this.stdout, this.stderr, ...Array.from({ length: pipes }, () => new PassThrough())];
  }

  kill(): boolean {
    this.kills++;
    this.killed = true;
    queueMicrotask(() => this.close(null));
    return true;
  }

  err(text: string): void {
    this.stderr.emit('data', Buffer.from(text));
  }

  pipe(i: number, data: Buffer): void {
    this.stdio[3 + i]?.emit('data', data);
  }

  close(code: number | null): void {
    if (this.exitCode !== null || this.listenerCount('close') === 0) return;
    this.exitCode = code ?? -1;
    this.emit('close', code, null);
  }
}

class FakeHost implements MediaProcessHost {
  readonly specs: MediaSpawnSpec[] = [];
  readonly procs: FakeProc[] = [];
  throws = '';

  spawn(spec: MediaSpawnSpec): MediaProcess {
    if (this.throws) throw new Error(this.throws);
    this.specs.push(spec);
    const proc = new FakeProc(Math.max(0, (spec.stdio?.length ?? 3) - 3));
    this.procs.push(proc);
    return proc;
  }

  get last(): FakeProc {
    const p = this.procs[this.procs.length - 1];
    if (!p) throw new Error('nothing spawned');
    return p;
  }
}

const frame = (v: number): Buffer => Buffer.alloc(FRAME_BYTES, v);

describe('bench-args', () => {
  it('sizes outputs, segments and loops', () => {
    expect(outSize('2160', 1440)).toEqual([2560, 1440]);
    expect(outSize('1080', 1440)).toEqual([1920, 1080]);
    expect(outSize('2160', 721)).toEqual([1280, 720]);
    expect(segmentOf({ file: 'a', codec: 'h264', depth: 8, res: '1080', frames: 30 }, 'cuda')).toEqual({
      loops: 2,
      frames: 60,
    });
    expect(segmentOf({ file: 'a', codec: 'h264', depth: 8, res: '1080', frames: 30 }, 'none')).toEqual({
      loops: 6,
      frames: 180,
    });
    expect(segmentOf({ file: 'a', codec: 'prores', depth: 10, res: '1080', frames: 5 }, 'qsv')).toEqual({
      loops: 12,
      frames: 60,
    });
    expect(segmentOf({ file: 'a', codec: 'h264', depth: 8, res: '2160' }, 'none')).toEqual({ loops: 3, frames: 90 });
  });

  it('times segments after the slow start and reads decode counts per input', () => {
    expect(segmentSpeed([])).toBe(0);
    expect(segmentSpeed([0, 10, 20, 30, 40])).toBe(0);
    expect(segmentSpeed(Array.from({ length: 16 }, (_, i) => (i < 6 ? i * 100 : 600 + (i - 6) * 10)))).toBe(100);
    expect(
      decodedPerInput(
        'Input stream #0:0 (video): 60 packets read (1 bytes); 60 frames decoded; 0 decode errors\n' +
          'Input stream #1:0 (video): 9 packets read (1 bytes); 7 frames decoded; 2 decode errors',
      ),
    ).toEqual({ 0: { frames: 60, errors: 0 }, 1: { frames: 7, errors: 2 } });
    expect(decodedPerInput(null)).toEqual({});
  });

  it('picks the first comfortable method, a later one only past the hysteresis', () => {
    expect(
      pickMethod([
        { method: 'a', ok: true, fps: COMFORT_FPS },
        { method: 'b', ok: true, fps: 1000 },
      ])?.method,
    ).toBe('a');
    expect(
      pickMethod([
        { method: 'a', ok: true, fps: 40 },
        { method: 'b', ok: true, fps: 40 * HYSTERESIS - 1 },
      ])?.method,
    ).toBe('a');
    expect(
      pickMethod([
        { method: 'a', ok: true, fps: 40 },
        { method: 'b', ok: true, fps: 40 * HYSTERESIS },
      ])?.method,
    ).toBe('b');
    expect(
      pickMethod([
        { method: 'a', ok: false, fps: 300 },
        { method: 'b', ok: true, fps: 0 },
      ]),
    ).toBeNull();
    expect(STOP_FPS).toBe(2 * COMFORT_FPS);
  });

  it('keeps an earlier method inside the hysteresis and switches past it', () => {
    const tried = (...rows: [string, number][]) => rows.map(([method, fps]) => ({ method, ok: true, fps }));
    expect(pickMethod(tried(['d3d11va', 50], ['dxva2', 61], ['none', 300]))?.method).toBe('none');
    expect(pickMethod(tried(['d3d11va', 50], ['dxva2', 61]))?.method).toBe('d3d11va');
    expect(pickMethod(tried(['d3d11va', 61], ['dxva2', 90]))?.method).toBe('d3d11va');
  });

  it('plans a QSV run: GPU filter, one concat of both inputs, a check pipe, and the last-but-one stream rate', () => {
    const items: BenchItem[] = [
      { file: 'a.mkv', codec: 'h264', depth: 8, res: '2160', frames: 15 },
      { file: 'b.mkv', codec: 'h264', depth: 8, res: '2160', frames: 15 },
    ];
    const joined = runArgs('qsv', items, [2560, 1440]).join(' ');
    expect(joined).toContain('-r 100 -hwaccel qsv -hwaccel_output_format qsv -stream_loop 1 -i a.mkv');
    expect(joined).toContain('-r 101 ');
    expect(joined).toContain('vpp_qsv=w=2560:h=1440');
    expect(joined).toContain('concat=n=2:v=1:a=0');
    expect(joined).toContain('select=eq(n\\,4)+eq(n\\,34)');
    expect(joined).toContain('-map [out] -f null -');
    expect(joined).toContain('-map [k] -f rawvideo pipe:3');
  });

  it('repeats CPU segments through a concat list three times as long', () => {
    const listDir = mkdtempSync(join(dir, 'cpu-'));
    const items: BenchItem[] = [
      { file: 'a.mkv', codec: 'h264', depth: 8, res: '2160', frames: 15 },
      { file: 'b.mkv', codec: 'h264', depth: 8, res: '2160', frames: 15 },
    ];
    const args = runArgs('none', items, [2560, 1440], listDir);
    expect(args.join(' ')).toContain('-f concat -safe 0 -i');
    const list = args[args.indexOf('-i') + 1] ?? '';
    expect(
      readFileSync(list, 'utf8')
        .split('\n')
        .filter((l) => l.startsWith('file ')),
    ).toHaveLength(6);
  });

  it('reads decode counts out of ffmpeg lines with their component prefix', () => {
    expect(
      decodedPerInput(
        '[in#1/concat @ 1]   Input stream #1:0 (video): 30 packets read (5 bytes); 0 frames decoded; 16 decode errors; \n' +
          '[in#0/concat @ 2]   Input stream #0:0 (video): 30 packets read (5 bytes); 30 frames decoded; 0 decode errors; ',
      ),
    ).toEqual({
      0: { frames: 30, errors: 0 },
      1: { frames: 0, errors: 16 },
    });
  });

  it('finds the telling log line', () => {
    expect(firstError('[h264 @ 1] 0 decode errors\n[vist#0:0 @ 2] Error while decoding: Invalid data\nlast')).toBe(
      'Error while decoding: Invalid data',
    );
    expect(firstError('a\n\n  b  \n')).toBe('b');
    expect(firstError(undefined)).toBe('');
  });

  it('fingerprints ffmpeg, GPUs, drivers and the GPU switch', () => {
    const tools = { ffmpeg: '/ff', version: 'ffmpeg version 8' };
    const hw = { gpus: [{ name: 'B', driver: '2' }, { name: 'A' }], nvidiaDriver: '581.15' };
    const fp = fingerprint(tools, hw);
    expect(fp).toMatch(/^[0-9a-f]{16}$/);
    expect(fingerprint(tools, { ...hw, gpus: [{ name: 'A' }, { name: 'B', driver: '2' }] })).toBe(fp);
    expect(
      new Set([
        fp,
        fingerprint({ ...tools, version: 'x' }, hw),
        fingerprint(tools, { ...hw, nvidiaDriver: '1' }),
        fingerprint(tools, hw, false),
        fingerprint({ ...tools, ffmpeg: '/other' }, hw),
      ]).size,
    ).toBe(5);
  });

  it('decodes one reference frame per file to its own pipe', () => {
    const args = referenceArgs(
      ['a.mkv', 'b.mkv'],
      [
        [640, 360],
        [1280, 720],
      ],
    );
    expect(args.filter((a) => a === '-i')).toHaveLength(2);
    expect(args.slice(-2)).toEqual(['rawvideo', 'pipe:4']);
    expect(args.join(' ')).toContain('select=eq(n\\,4),scale=1280:720');
  });

  it('plans a run with stream loops or concat lists, one frame rate per input and a check pipe', () => {
    const items: BenchItem[] = [
      { file: 'h264_8_1080.mkv', codec: 'h264', depth: 8, res: '1080', frames: 30 },
      { file: 'hevc_10_1080.mkv', codec: 'hevc', pixFmt: 'yuv420p10le', depth: 10, res: '1080', frames: 30 },
    ];
    const loop = runArgs('cuda', items, [1920, 1080], null, new Set(['scale_cuda']));
    expect(loop.join(' ')).toContain(`-r ${CHECK_RATE} -hwaccel cuda`);
    expect(loop.join(' ')).toContain(`-r ${CHECK_RATE + 1} `);
    expect(loop.filter((a) => a === '-stream_loop')).toHaveLength(2);
    expect(loop.join(' ')).toContain('select=eq(n\\,4)+eq(n\\,64)');
    expect(loop.slice(-2)).toEqual(['rawvideo', 'pipe:3']);
    const listDir = mkdtempSync(join(dir, 'lists-'));
    const listed = runArgs('none', items, [1920, 1080], listDir);
    expect(listed).not.toContain('-stream_loop');
    expect(listed.filter((a) => a === 'concat')).toHaveLength(2);
  });

  it('writes a concat list once per file and loop count, quoting the path', () => {
    const listDir = mkdtempSync(join(dir, 'quote-'));
    const file = join(dir, "it's a clip.mkv");
    const list = loopList(listDir, file, 3);
    const text = readFileSync(list, 'utf8');
    expect(text.startsWith('ffconcat version 1.0\n')).toBe(true);
    expect(text.split('\n').filter((l) => l.startsWith('file '))).toHaveLength(3);
    expect(text).toContain("it'\\''s a clip.mkv'");
    expect(loopList(listDir, file, 3)).toBe(list);
    expect(loopList(listDir, file, 4)).not.toBe(list);
  });
});

describe('ffSpawn', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts at normal priority with the extra pipes, streaming stdout, stderr and pipe data', async () => {
    const host = new FakeHost();
    const out: string[] = [];
    const err: string[] = [];
    const piped: [number, number][] = [];
    const h = ffSpawn('ffmpeg', ['-x'], {
      host,
      pipes: 2,
      onStdout: (t) => out.push(t),
      onStderr: (t) => err.push(t),
      onPipe: (i, n) => piped.push([i, n]),
    });
    expect(host.specs).toEqual([
      { command: 'ffmpeg', args: ['-x'], stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'], lowerPriority: false },
    ]);
    const p = host.last;
    p.stdout.emit('data', Buffer.from('so'));
    p.err('se');
    p.pipe(0, Buffer.from([1, 2, 3]));
    p.pipe(1, Buffer.from([9]));
    p.emit('error', new Error('EPIPE'));
    p.close(0);
    const r = await h.done;
    expect(r).toMatchObject({ code: 0, stderr: 'seError: EPIPE', aborted: false, killed: false });
    expect(r.pipes.map((b) => [...b])).toEqual([[1, 2, 3], [9]]);
    expect([out, err, piped]).toEqual([
      ['so'],
      ['se'],
      [
        [0, 3],
        [1, 1],
      ],
    ]);
  });

  it('settles with -1 when the start throws or the child closes without a code', async () => {
    const host = new FakeHost();
    host.throws = 'EINVAL';
    expect(await ffSpawn('ffmpeg', [], { host }).done).toEqual({
      code: -1,
      stderr: 'Error: EINVAL',
      pipes: [],
      aborted: false,
      killed: false,
    });
    ffSpawn('ffmpeg', [], { host }).kill();
    host.throws = '';
    const h = ffSpawn('ffmpeg', [], { host });
    host.last.close(null);
    expect((await h.done).code).toBe(-1);
  });

  it('kills at the time limit', async () => {
    const host = new FakeHost();
    const h = ffSpawn('ffmpeg', [], { host, limitMs: 300 });
    await vi.advanceTimersByTimeAsync(299);
    expect(host.last.kills).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(await h.done).toMatchObject({ killed: true, code: -1, aborted: false });
  });

  it('kills when aborted, before or during the run, and kill after the end is harmless', async () => {
    const host = new FakeHost();
    const early = new AbortController();
    early.abort();
    expect(await ffSpawn('ffmpeg', [], { host, signal: early.signal }).done).toMatchObject({
      aborted: true,
      killed: true,
    });
    const ac = new AbortController();
    const h = ffSpawn('ffmpeg', [], { host, signal: ac.signal });
    ac.abort();
    expect(await h.done).toMatchObject({ aborted: true, killed: true });
    h.kill();
    expect(host.last.kills).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cuts reference frames to one check frame each, null when short', async () => {
    const host = new FakeHost();
    const pending = ffReference('ffmpeg', ['-y'], 2, { host });
    host.last.pipe(0, Buffer.concat([frame(7), Buffer.alloc(10)]));
    host.last.pipe(1, Buffer.alloc(10));
    host.last.close(0);
    const ref = await pending;
    expect(ref.frames.map((f) => f?.length ?? null)).toEqual([FRAME_BYTES, null]);
    expect(host.specs[0]?.stdio).toHaveLength(5);
  });
});

describe('ffRun', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const items: BenchItem[] = [
    { file: 'a.mkv', codec: 'h264', depth: 8, res: '2160', frames: 15 },
    { file: 'b.mkv', codec: 'hevc', depth: 8, res: '2160', frames: 15 },
  ];
  const ARGS = ['-hwaccel', 'cuda', '-i', 'x'];
  /** Prints `frames` metadata lines of input i, `ms` apart. */
  const frames = async (p: FakeProc, i: number, count: number, ms = 10): Promise<void> => {
    for (let f = 0; f < count; f++) {
      p.err(`frame:${f}    pts:${f}\nlavfi.vpe=${i}\n`);
      await vi.advanceTimersByTimeAsync(ms);
    }
  };

  it('times each input from its metadata lines and takes its check frame', async () => {
    const host = new FakeHost();
    const pending = ffRun('ffmpeg', ARGS, items, { host });
    expect(host.specs[0]).toMatchObject({ lowerPriority: false, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
    await frames(host.last, 0, 30);
    await frames(host.last, 1, 30, 20);
    host.last.pipe(0, Buffer.concat([frame(1), frame(2)]));
    host.last.close(0);
    const r = await pending;
    expect(r).toMatchObject({ code: 0, fps: [100, 50], done: [true, true], bad: -1, slow: false, aborted: false });
    expect(r.checks.map((c) => c?.[0])).toEqual([1, 2]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops a segment that stalls and rates it from what arrived', async () => {
    const host = new FakeHost();
    const pending = ffRun('ffmpeg', ARGS, items, { host });
    await frames(host.last, 0, 5, 100);
    await vi.advanceTimersByTimeAsync(2600);
    const r = await pending;
    expect(r.slow).toBe(true);
    expect(host.last.kills).toBe(1);
    expect(r.done).toEqual([true, false]);
    expect(r.fps[0]).toBe(10);
    expect(r.checks).toEqual([null, null]);
  });

  it('blames the input whose decoder failed and drops the ones after it', async () => {
    const host = new FakeHost();
    const pending = ffRun('ffmpeg', ARGS, items, { host });
    await frames(host.last, 0, 30);
    await frames(host.last, 1, 2);
    host.last.err(
      'Input stream #0:0 (video): 30 packets read (1 bytes); 30 frames decoded; 0 decode errors\n' +
        'Input stream #1:0 (video): 3 packets read (1 bytes); 2 frames decoded; 1 decode errors\n',
    );
    host.last.close(1);
    const r = await pending;
    expect(r).toMatchObject({ code: 1, bad: 1, done: [true, false] });

    const second = ffRun('ffmpeg', ARGS, items, { host });
    host.last.err('[vist#0:0/h264 @ 1] Error submitting packet to decoder\n');
    host.last.close(69);
    expect(await second).toMatchObject({ bad: 0, done: [false, false] });

    const third = ffRun('ffmpeg', ['-i', 'x'], items, { host });
    host.last.err('something else\n');
    host.last.close(1);
    expect((await third).bad).toBe(-1);
  });

  it('distrusts check frames after a segment that lost frames', async () => {
    const host = new FakeHost();
    const pending = ffRun('ffmpeg', ARGS, items, { host });
    await frames(host.last, 0, 20);
    await frames(host.last, 1, 30);
    host.last.pipe(0, Buffer.concat([frame(1), frame(2)]));
    host.last.close(0);
    const r = await pending;
    expect(r.done).toEqual([true, false]);
    expect(r.checks[0]?.[0]).toBe(1);
    expect(r.checks[1]).toBeNull();
  });
});

describe('runProbe', () => {
  type Behaviour = { fps?: number; fallback?: boolean; wrong?: boolean; fail?: boolean; pending?: boolean };
  const clips = [
    { file: 'h264_8_1080.mkv', codec: 'h264', depth: 8, res: '1080', frames: 30 },
    { file: 'hevc_8_1080.mkv', codec: 'hevc', depth: 8, res: '1080', frames: 30 },
    { file: 'hevc_8_2160.mkv', codec: 'hevc', depth: 8, res: '2160', frames: 15 },
  ];
  const tools = { ffmpeg: '/ff/ffmpeg', version: 'ffmpeg version 8.0 Copyright (c) 2000-2025' };
  const hw = { os: 'linux', gpus: [{ vendor: 'nvidia', name: 'RTX', driver: '581' }] };

  /** A run that answers per method and clip, in the shape ffRun returns. */
  const fakeRun =
    (behaviour: (m: string, file: string) => Behaviour | undefined, calls: string[]) =>
    async (m: string, list: BenchItem[]): Promise<RunOutcome> => {
      calls.push(`${m}:${list.map((c) => c.file).join(',')}`);
      const r = {
        code: 0,
        stderr: '',
        fps: [] as number[],
        checks: [] as (Buffer | null)[],
        done: [] as boolean[],
        bad: -1,
        slow: false,
        aborted: false,
      };
      list.forEach((c, i) => {
        const b = behaviour(m, c.file) ?? {};
        if (b.fail && r.bad < 0) {
          r.bad = i;
          r.code = 1;
          r.stderr += `[vist#${i}:0/x @ 1] Error while decoding: no device\n`;
        }
        const fmt = m === 'none' || b.fallback ? 'yuv420p' : 'nv12';
        r.stderr += `[graph 0 input from stream ${i}:0 @ 1] w:1920 h:1080 pixfmt:${fmt} tb:1/1 fr:${CHECK_RATE + i}/1 sar:1/1\n`;
        r.fps.push(b.fps ?? 0);
        r.checks.push(frame(b.wrong ? 10 : 128));
        r.done.push(!b.pending && !b.fail && r.bad < 0);
      });
      return r;
    };
  const opts = (over: Partial<RunProbeOptions>): RunProbeOptions => ({
    tools,
    hw,
    clipDir: '/clips',
    clips,
    methods: ['cuda', 'none'],
    reference: async (files) => ({ code: 0, stderr: '', aborted: false, frames: files.map(() => frame(128)) }),
    ...over,
  });

  it('times methods in order, skips hopeless 4K runs and keeps the first comfortable choice', async () => {
    const calls: string[] = [];
    const log: string[] = [];
    const progress: number[] = [];
    const rec = await runProbe(
      opts({
        log: (l) => log.push(l),
        onProgress: (share) => progress.push(share),
        run: fakeRun(
          (m, f) => (m === 'cuda' ? (f.startsWith('h264') ? { fps: 150 } : { fps: 40 }) : { fps: 70 }),
          calls,
        ),
      }),
    );
    expect(calls).toEqual(['cuda:h264_8_1080.mkv,hevc_8_1080.mkv', 'none:hevc_8_1080.mkv', 'none:hevc_8_2160.mkv']);
    expect(rec.results['h264/8/1080']).toMatchObject({ method: 'cuda', fps: 150, realtimeFactor: 5, sw: 0 });
    expect(rec.results['hevc/8/1080']).toMatchObject({ method: 'none', sw: 70 });
    expect(rec.results['hevc/8/2160']?.tried.map((t) => t.method)).toEqual(['none']);
    expect(rec).toMatchObject({
      complete: true,
      ffmpeg: tools.version,
      ffmpegPath: tools.ffmpeg,
      gpus: ['RTX (581)'],
      maxHeight: 1080,
    });
    expect(rec.fp).toBe(fingerprint(tools, hw, true));
    expect(progress).toEqual([0, 0, 0.25, 0.5, 0.75, 1]);
    expect(log.filter((l) => l.startsWith('probe '))).toHaveLength(3);
    expect(table(rec)).toMatch(/^ffmpeg probe \(ffmpeg version 8\.0; RTX \(581\)[;)]/);
  });

  it('rejects wrong pictures and silent software fallbacks, and blames a failing decoder', async () => {
    const calls: string[] = [];
    const rec = await runProbe(
      opts({
        clips: clips.slice(0, 2),
        run: fakeRun(
          (m, f) =>
            m === 'none'
              ? { fps: 500 }
              : f.startsWith('h264')
                ? { wrong: true, fps: 300 }
                : { fallback: true, fps: 300 },
          calls,
        ),
      }),
    );
    const tried = (cls: string, m: string): Record<string, unknown> | undefined =>
      rec.results[cls]?.tried.find((t) => t.method === m) as Record<string, unknown> | undefined;
    expect(tried('h264/8/1080', 'cuda')).toMatchObject({ ok: false, psnr: expect.any(Number) as number });
    expect(String(tried('h264/8/1080', 'cuda')?.['error'])).toMatch(/wrong picture/);
    expect(tried('hevc/8/1080', 'cuda')).toMatchObject({ ok: false, fallback: true });

    const retries: string[] = [];
    const failing = await runProbe(
      opts({
        clips: clips.slice(0, 2),
        methods: ['cuda'],
        run: fakeRun((_m, f) => (f.startsWith('hevc') ? { fail: true } : { pending: true }), retries),
      }),
    );
    expect(failing.results['hevc/8/1080']?.tried[0]).toMatchObject({
      ok: false,
      error: 'Error while decoding: no device',
    });
    // The clip before the failing one is retried alone; then nothing finishes at all.
    expect(retries).toEqual(['cuda:h264_8_1080.mkv,hevc_8_1080.mkv', 'cuda:h264_8_1080.mkv']);
    expect(failing.results['h264/8/1080']?.tried[0]).toMatchObject({
      ok: false,
      error: expect.stringMatching(/pixfmt:nv12/) as string,
    });
    expect(failing.fp).toBe(fingerprint(tools, hw, false));
  });

  it('fails every clip when a method does nothing, and clips without a reference picture', async () => {
    const nothing = async (): Promise<RunOutcome> => ({
      code: 1,
      stderr: 'Device creation failed: -1.',
      fps: [],
      checks: [],
      done: [],
      bad: -1,
      slow: false,
      aborted: false,
    });
    const rec = await runProbe(
      opts({
        clips: clips.slice(0, 2),
        methods: ['cuda'],
        run: nothing,
        reference: async (files) => ({
          code: 1,
          stderr: 'boom',
          aborted: false,
          frames: files.map((_f, i) => (i === 0 ? frame(1) : null)),
        }),
      }),
    );
    expect(rec.results['h264/8/1080']).toMatchObject({
      method: null,
      tried: [{ ok: false, error: 'Device creation failed: -1.' }],
    });
    expect(rec.results['hevc/8/1080']?.tried[0]?.error).toMatch(/no reference picture/);
  });

  describe('in the platform order on Windows with Intel graphics', () => {
    const win = { os: 'win32', gpus: [{ vendor: 'intel', name: 'Intel(R) Graphics', driver: '31.0.101.5234' }] };
    const probeWin = (over: Partial<RunProbeOptions>): Promise<BenchRecord> =>
      runProbe({
        tools,
        hw: win,
        clipDir: '/clips',
        reference: async (files) => ({ code: 0, stderr: '', aborted: false, frames: files.map(() => frame(128)) }),
        ...over,
      });
    const methodsOf = (calls: string[], file: string): string[] =>
      calls
        .filter((c) =>
          c
            .slice(c.indexOf(':') + 1)
            .split(',')
            .includes(file),
        )
        .map((c) => c.slice(0, c.indexOf(':')));

    it('times methods until one reaches the stop rate, tries no GPU method on ProRes and one resolution per run', async () => {
      const calls: string[] = [];
      const rec = await probeWin({
        clips: [
          { file: 'h264_8_1080.mkv', codec: 'h264', depth: 8, res: '1080', frames: 30 },
          { file: 'prores_10_1080.mkv', codec: 'prores', depth: 10, res: '1080', frames: 5 },
          { file: 'hevc_10_2160.mkv', codec: 'hevc', depth: 10, res: '2160', frames: 15 },
        ],
        run: fakeRun((m, file) => {
          const table: Record<string, Behaviour> = /hevc_10_2160/.test(file)
            ? {
                d3d11va: { fps: 40 },
                qsv: { wrong: true, fps: 500 },
                dxva2: { fallback: true, fps: 300 },
                none: { fps: 90 },
              }
            : { d3d11va: { fps: 100 }, qsv: { fps: 90 }, dxva2: { fps: 200 }, none: { fps: 600 } };
          return table[m];
        }, calls),
      });
      expect(methodsOf(calls, 'h264_8_1080.mkv')).toEqual(['d3d11va', 'qsv', 'dxva2']);
      expect(methodsOf(calls, 'prores_10_1080.mkv')).toEqual(['none']);
      expect(
        calls.every((c) => {
          const files = c.slice(c.indexOf(':') + 1).split(',');
          return files.every((f) => f.includes('2160')) || files.every((f) => f.includes('1080'));
        }),
      ).toBe(true);
      expect(rec.results['h264/8/1080']).toMatchObject({ method: 'd3d11va', realtimeFactor: 3.33, sw: 0 });
      const hevc = rec.results['hevc/10/2160'];
      expect(String(hevc?.tried.find((t) => t.method === 'qsv')?.error)).toMatch(/wrong picture/);
      expect(hevc?.tried.find((t) => t.method === 'dxva2')).toMatchObject({ ok: false, fallback: true });
      expect(hevc?.method).toBe('none');
      expect(hevc?.bpp).toBe(0);
      expect(rec.complete).toBe(true);
      expect(table(rec)).toMatch(/hevc\/10\/2160\s+none/);
    });

    it('ends a run at a failing decoder and gives the clips after it another run', async () => {
      const calls: string[] = [];
      const clip = (codec: string) => ({
        file: `${codec}_8_2160.mkv`,
        codec,
        depth: 8,
        res: '2160' as const,
        frames: 15,
      });
      const rec = await probeWin({
        methods: ['dxva2', 'none'],
        clips: [clip('h264'), clip('av1'), clip('vp9')],
        run: fakeRun((m, file) => (m === 'dxva2' && /av1/.test(file) ? { fail: true } : { fps: 130 }), calls),
      });
      expect(calls.filter((c) => c.startsWith('dxva2:'))).toEqual([
        'dxva2:h264_8_2160.mkv,av1_8_2160.mkv,vp9_8_2160.mkv',
        'dxva2:vp9_8_2160.mkv',
      ]);
      expect(rec.results['av1/8/2160']?.tried[0]?.error).toMatch(/Error while decoding/);
      expect(rec.results['vp9/8/2160']?.method).toBe('dxva2');
      expect(rec.results['av1/8/2160']?.method).toBe('none');
    });

    it('skips at 4K the GPU methods that failed or were not comfortable at 1080p, and keeps the CPU', async () => {
      const calls: string[] = [];
      const rec = await probeWin({
        clips: [
          { file: 'av1_8_1080.mkv', codec: 'av1', depth: 8, res: '1080', frames: 30 },
          { file: 'av1_8_2160.mkv', codec: 'av1', depth: 8, res: '2160', frames: 15 },
        ],
        run: fakeRun((m, file) => {
          const byMethod: Record<string, Behaviour> = /1080/.test(file)
            ? { d3d11va: { fps: 110 }, qsv: { fps: 40 }, dxva2: { fail: true }, none: { fps: 100 } }
            : { d3d11va: { fps: 30 }, qsv: { fps: 20 }, dxva2: { fps: 20 }, none: { fps: 50 } };
          return byMethod[m];
        }, calls),
      });
      expect([...new Set(methodsOf(calls, 'av1_8_2160.mkv'))].sort()).toEqual(['d3d11va', 'none']);
      expect(rec.results['av1/8/2160']?.method).toBe('none');
    });

    it('times only the CPU when GPU decoding is off, and fingerprints that', async () => {
      const calls: string[] = [];
      const clip1 = { file: 'h264_8_1080.mkv', codec: 'h264', depth: 8, res: '1080' as const, frames: 30 };
      const cpu = await probeWin({ clips: [clip1], methods: ['none'], run: fakeRun(() => ({ fps: 500 }), calls) });
      expect([...new Set(calls.map((c) => c.slice(0, c.indexOf(':'))))]).toEqual(['none']);
      expect(cpu.fp).toBe(fingerprint(tools, win, false));
      expect(cpu.fp).not.toBe(fingerprint(tools, win));
    });
  });

  it('stops on abort without a complete record', async () => {
    const ac = new AbortController();
    const idle = vi.fn(async () => {});
    const rec = await runProbe(
      opts({
        signal: ac.signal,
        idle,
        run: async (m, list) => {
          ac.abort();
          return { ...(await fakeRun(() => ({ fps: 100 }), [])(m, list)), aborted: true };
        },
      }),
    );
    expect(rec.complete).toBe(false);
    expect(idle).toHaveBeenCalledTimes(2);
    const refAborted = await runProbe(
      opts({ reference: async () => ({ code: -1, stderr: '', aborted: true, frames: [] }) }),
    );
    expect(refAborted.complete).toBe(false);
  });

  it('runs its own reference and runs on the host at normal priority, then removes its concat lists', async () => {
    const host = new FakeHost();
    const spawn = host.spawn.bind(host);
    host.spawn = (spec) => {
      const proc = spawn(spec) as FakeProc;
      // The reference answers a picture per input; the timed run prints nothing (the method does not start).
      queueMicrotask(() => {
        if (!spec.args.includes('concat')) for (let i = 0; i < proc.stdio.length - 3; i++) proc.pipe(i, frame(128));
        proc.close(0);
      });
      return proc;
    };
    const rec = await runProbe({ tools, hw, clipDir: dir, methods: ['none'], clips: CLIPS.slice(0, 1), host });
    expect(host.specs.map((s) => s.lowerPriority)).toEqual([false, false]);
    const args = host.specs[1]?.args ?? [];
    const list = args[args.indexOf('concat') + 4] ?? '';
    expect(list).toMatch(/h264_8_1080\.mkv\.6\.ffconcat$/);
    expect(existsSync(list)).toBe(false);
    expect(rec.complete).toBe(true);
    expect(rec.results['h264/8/1080']?.tried).toEqual([{ method: 'none', ok: false, fps: 0, error: 'exit 0' }]);
  });
});

describe('bench-records', () => {
  const memory = (value?: unknown): RecordState & { value: unknown } => {
    const s = {
      value,
      get: (key: string): unknown => (key === STATE_KEY ? s.value : undefined),
      update: (key: string, v: unknown): Promise<void> => {
        if (key === STATE_KEY) s.value = v;
        return Promise.resolve();
      },
    };
    return s;
  };
  const record = (over: Partial<BenchRecord> = {}): BenchRecord => ({
    fp: 'fp1',
    ffmpeg: 'ffmpeg version 8',
    ffmpegPath: '/ff',
    gpus: [],
    at: 1,
    secs: 2,
    maxHeight: 1080,
    complete: true,
    results: {},
    ...over,
  });

  it('serves a stored record only for the same fingerprint and a complete run', async () => {
    const state = memory();
    expect(latest(state)).toBeNull();
    expect(stored(state, 'fp1')).toBeNull();
    await save(state, record());
    expect(stored(state, 'fp1')?.fp).toBe('fp1');
    expect(stored(state, 'fp2')).toBeNull();
    await save(state, record({ complete: false }));
    expect(stored(state, 'fp1')).toBeNull();
    expect(latest(state)?.complete).toBe(false);
  });

  it('prints one row per class with every method tried', () => {
    const t = table({
      gpus: [],
      results: {
        'h264/8/1080': {
          method: null,
          fps: 0,
          realtimeFactor: 0,
          tried: [
            { method: 'cuda', ok: false, fps: 0 },
            { method: 'qsv', ok: false, fps: 0, fallback: true },
            { method: 'none', ok: true, fps: 31 },
          ],
        },
      },
    });
    expect(t.split('\n')[0]).toBe('ffmpeg probe (?; no GPU found)');
    expect(t).toMatch(/h264\/8\/1080\s+-\s+0\s+0×\s+\(cuda fail, qsv fallback, none 31\)/);
  });
});
