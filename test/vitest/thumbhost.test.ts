import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { createThumbHost, fitBox, thumbArgs } from '../../src/ts/thumb-decode';
import type { ThumbDecoder, ThumbProcess, ThumbSpawn } from '../../src/ts/thumb-decode';
import { fallbackReason } from '../../src/ts/hwaccel';

class FakeProc extends EventEmitter implements ThumbProcess {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly pid = undefined;
  readonly kills: Array<NodeJS.Signals | number | undefined> = [];

  kill(signal?: NodeJS.Signals | number): boolean {
    this.kills.push(signal);
    return true;
  }

  out(data: Buffer | string): void {
    this.stdout.emit('data', Buffer.from(data));
  }
  err(text: string): void {
    this.stderr.emit('data', Buffer.from(text));
  }
  close(): void {
    this.emit('close', 0, null);
  }
}

interface Rig {
  readonly host: ReturnType<typeof createThumbHost>;
  readonly procs: FakeProc[];
  readonly calls: Array<{ command: string; args: string[] }>;
  readonly last: () => FakeProc;
}

const rig = (): Rig => {
  const procs: FakeProc[] = [];
  const calls: Array<{ command: string; args: string[] }> = [];
  const spawn: ThumbSpawn = (command, args) => {
    calls.push({ command, args });
    const p = new FakeProc();
    procs.push(p);
    return p;
  };
  return {
    host: createThumbHost(spawn),
    procs,
    calls,
    last: () => {
      const p = procs.at(-1);
      if (!p) throw new Error('nothing spawned');
      return p;
    },
  };
};

const showinfo = (n: number, t: number) =>
  `[Parsed_showinfo_1 @ 0x1] n:   ${n} pts:  ${t * 1000} pts_time:${t} duration: 1\n`;
const jpeg = (size: number, fill = 0): Buffer => {
  const b = Buffer.alloc(size, fill);
  b.set([0xff, 0xd8]);
  b.set([0xff, 0xd9], size - 2);
  return b;
};
const argAfter = (args: readonly string[], flag: string): string | undefined => args[args.indexOf(flag) + 1];
const tools = { ffmpeg: 'ffmpeg' };

describe('fitBox', () => {
  it('fits inside the box, keeps the aspect, and rounds each side to an even number of at least 2', () => {
    expect(fitBox(1920, 1080, 160, 90)).toEqual({ w: 160, h: 90 });
    expect(fitBox(1080, 1920, 160, 160)).toEqual({ w: 90, h: 160 });
    expect(fitBox(1001, 3, 160, 160)).toEqual({ w: 160, h: 2 });
  });

  it('never enlarges a small picture', () => {
    expect(fitBox(64, 48, 160, 90)).toEqual({ w: 64, h: 48 });
  });

  it('answers the box itself when the source size is unknown', () => {
    expect(fitBox(0, 1080, 160, 90)).toEqual({ w: 160, h: 90 });
    expect(fitBox(Number.NaN, 10, 32, 18)).toEqual({ w: 32, h: 18 });
  });
});

describe('thumbArgs', () => {
  it('decodes only keyframes in key mode and writes RGBA to stdout', () => {
    const a = thumbArgs('in.mp4', 12.3456, 160, 90);
    expect(a).toEqual(expect.arrayContaining(['-skip_frame', 'nokey', '-noaccurate_seek', '-fps_mode', 'passthrough']));
    expect(argAfter(a, '-ss')).toBe('12.346');
    expect(argAfter(a, '-i')).toBe('in.mp4');
    expect(argAfter(a, '-map')).toBe('0:v:0');
    expect(argAfter(a, '-threads')).toBe('2');
    expect(argAfter(a, '-frames:v')).toBe('1');
    expect(argAfter(a, '-vf')).toBe('scale=160:90:flags=bilinear,showinfo');
    expect(a.slice(-5)).toEqual(['-f', 'rawvideo', '-pix_fmt', 'rgba', '-']);
    expect(a).not.toContain('-benchmark');
    expect(argAfter(a, '-protocol_whitelist')).toBe('file');
  });

  it('uses -vsync 0 for a legacy ffmpeg, the given stream, and MJPEG on a pipe for jpeg', () => {
    const a = thumbArgs('in.mp4', 1, 32, 18, true, 3, 'jpeg', 'near');
    expect(a).toEqual(expect.arrayContaining(['-vsync', '0']));
    expect(a).not.toContain('-fps_mode');
    expect(argAfter(a, '-map')).toBe('0:3');
    expect(argAfter(a, '-frames:v')).toBe('2');
    expect(a.slice(-9)).toEqual(['-pix_fmt', 'yuvj420p', '-c:v', 'mjpeg', '-q:v', '6', '-f', 'image2pipe', '-']);
  });

  it('decodes reference frames only, fast, in exact mode', () => {
    const a = thumbArgs('in.mp4', 0, 32, 18, false, 'v:0', 'rgba', 'exact');
    expect(a).toEqual(expect.arrayContaining(['-skip_frame', 'noref', '-skip_loop_filter', 'all', '-flags2', 'fast']));
    expect(a).not.toContain('-noaccurate_seek');
    expect(argAfter(a, '-vf')).toBe('scale=32:18:flags=fast_bilinear,showinfo');
  });

  it('decodes 8 keyframes for a run and one thread with -benchmark for a pass', () => {
    const a = thumbArgs('in.mp4', 0, 32, 18, false, 'v:0', 'jpeg', 'run', { pass: true });
    expect(argAfter(a, '-frames:v')).toBe('8');
    expect(argAfter(a, '-threads')).toBe('1');
    expect(a).toContain('-benchmark');
  });

  it('selects one frame per step for a sweep, starting just before T, at most 240 pictures', () => {
    const a = thumbArgs('in.mp4', 5, 32, 18, false, 'v:0', 'jpeg', 'sweep', { from: 5, step: 0.5, count: 1000 });
    expect(argAfter(a, '-ss')).toBe('4.990');
    expect(argAfter(a, '-frames:v')).toBe('240');
    const vf = argAfter(a, '-vf') ?? '';
    expect(vf.startsWith("select='gte(t,4.999000)*(isnan(prev_selected_t)+gte(floor((t-4.999000)/0.500000)")).toBe(
      true,
    );
    expect(vf.endsWith('scale=32:18:flags=fast_bilinear,showinfo')).toBe(true);
    expect(argAfter(thumbArgs('in.mp4', 0, 32, 18, false, 'v:0', 'jpeg', 'sweep', { count: 0 }), '-frames:v')).toBe(
      '1',
    );
    expect(argAfter(thumbArgs('in.mp4', 0.001, 32, 18, false, 'v:0', 'jpeg', 'sweep'), '-ss')).toBe('0.000');
  });

  it('decodes a sweep on the GPU and downloads only the kept frames', () => {
    const a = thumbArgs('in.mp4', 1, 32, 18, false, 'v:0', 'jpeg', 'sweep', {
      step: 1,
      count: 4,
      hw: { method: 'd3d12va', depth: 10 },
    });
    expect(a).toEqual(expect.arrayContaining(['-hwaccel', 'd3d12va', '-hwaccel_output_format', 'd3d12']));
    expect(a).not.toContain('-skip_frame');
    expect(argAfter(a, '-vf')).toMatch(/,hwdownload,format=p010le,scale=32:18:flags=fast_bilinear,showinfo$/);
    const nv = thumbArgs('in.mp4', 1, 32, 18, false, 'v:0', 'jpeg', 'sweep', { hw: { method: 'vaapi', depth: 8 } });
    expect(argAfter(nv, '-vf')).toMatch(/,hwdownload,format=nv12,scale=/);
    const cuda = thumbArgs('in.mp4', 1, 32, 18, false, 'v:0', 'jpeg', 'sweep', {
      hw: { method: 'cuda', depth: 8, scaleCuda: true },
    });
    expect(argAfter(cuda, '-vf')).toMatch(/,scale_cuda=32:18:format=nv12,hwdownload,format=nv12,showinfo$/);
  });

  it('ignores a GPU method outside a sweep or without a known surface', () => {
    expect(
      thumbArgs('in.mp4', 1, 32, 18, false, 'v:0', 'jpeg', 'run', { hw: { method: 'cuda', depth: 8 } }),
    ).not.toContain('-hwaccel');
    expect(
      thumbArgs('in.mp4', 1, 32, 18, false, 'v:0', 'jpeg', 'sweep', { hw: { method: 'qsv', depth: 8 } }),
    ).not.toContain('-hwaccel');
  });
});

describe('decodeThumb', () => {
  it('cuts RGBA output into pictures of the fitted size and reads the keyframe time', async () => {
    const r = rig();
    const done = r.host.decodeThumb(tools, 'in.mp4', { w: 4, h: 2, lead: 0.5 }, 1, 4, 2);
    const p = r.last();
    expect(r.calls[0]?.command).toBe('ffmpeg');
    expect(argAfter(r.calls[0]?.args ?? [], '-ss')).toBe('1.500');
    p.err(showinfo(0, 1.25));
    p.out(Buffer.alloc(4 * 2 * 4, 7));
    p.close();
    const got = await done;
    expect(got).toEqual({ kt: 1.25, w: 4, h: 2, data: Buffer.alloc(32, 7) });
  });

  it('answers null when nothing came out, and logs what ffmpeg said', async () => {
    const r = rig();
    const logs: string[] = [];
    const done = r.host.decodeThumb(tools, 'in.mp4', { w: 4, h: 2 }, 2, 4, 2, (m) => logs.push(m));
    r.last().err('Invalid data found\n');
    r.last().close();
    expect(await done).toBeNull();
    expect(logs).toEqual(['thumb at 2.00 s: Invalid data found']);
  });

  it('gives the second keyframe as next in near mode', async () => {
    const r = rig();
    const done = r.host.decodeThumb(tools, 'in.mp4', { w: 2, h: 2 }, 0, 2, 2, undefined, undefined, 'rgba', 'near');
    const p = r.last();
    p.err(showinfo(0, 1) + showinfo(1, 3));
    p.out(Buffer.concat([Buffer.alloc(16, 1), Buffer.alloc(16, 2)]));
    p.close();
    expect(await done).toEqual({
      kt: 1,
      w: 2,
      h: 2,
      data: Buffer.alloc(16, 1),
      next: { kt: 3, data: Buffer.alloc(16, 2) },
    });
  });

  it('splits JPEG output at each end marker and keeps the timed pictures of a run, with end when fewer came', async () => {
    const r = rig();
    const done = r.host.decodeThumb(tools, 'in.mp4', { w: 2, h: 2 }, 0, 2, 2, undefined, undefined, 'jpeg', 'run');
    const p = r.last();
    p.err(showinfo(0, 0) + showinfo(1, 2));
    p.err(showinfo(2, 4));
    p.out(Buffer.concat([jpeg(10, 1), jpeg(12, 2)]));
    p.out(jpeg(8, 3));
    p.close();
    const got = await done;
    expect(got).toEqual({
      kt: 0,
      w: 2,
      h: 2,
      data: jpeg(10, 1),
      more: [
        { kt: 2, data: jpeg(12, 2) },
        { kt: 4, data: jpeg(8, 3) },
      ],
      end: true,
    });
  });

  it('stops a run at the first picture without a time', async () => {
    const r = rig();
    const done = r.host.decodeThumb(tools, 'in.mp4', { w: 2, h: 2 }, 0, 2, 2, undefined, undefined, 'jpeg', 'run');
    const p = r.last();
    p.err(showinfo(0, 0) + showinfo(2, 9));
    p.out(Buffer.concat([jpeg(10), jpeg(10), jpeg(10)]));
    p.close();
    const got = await done;
    expect(got && 'more' in got ? got.more : undefined).toEqual([]);
  });

  it('drops output larger than its pictures can be, whole', async () => {
    const r = rig();
    const done = r.host.decodeThumb(tools, 'in.mp4', { w: 2, h: 2 }, 0, 2, 2);
    r.last().out(Buffer.alloc(17));
    r.last().close();
    expect(await done).toBeNull();
    const big = r.host.decodeThumb(tools, 'in.mp4', { w: 2, h: 2 }, 0, 2, 2, undefined, undefined, 'jpeg');
    r.last().out(jpeg(100 * 1024 + 1));
    r.last().close();
    expect(await big).toBeNull();
  });

  it('reports CPU time from -benchmark, plus the GPU start-up it misses', async () => {
    const r = rig();
    const sw = r.host.decodeThumb(tools, 'in.mp4', { w: 2, h: 2 }, 0, 2, 2, undefined, undefined, 'jpeg', 'key', {
      pass: true,
    });
    r.last().out(jpeg(10));
    r.last().err('bench: utime=0.120s stime=0.030s rtime=0.3s\n');
    r.last().close();
    expect(await sw).toMatchObject({ cpu: 150 });
    const hw = r.host.decodeThumb(tools, 'in.mp4', { w: 2, h: 2 }, 0, 2, 2, undefined, undefined, 'jpeg', 'sweep', {
      pass: true,
      step: 1,
      count: 1,
      hw: { method: 'cuda', depth: 8 },
    });
    r.last().out(jpeg(10));
    r.last().err('bench: utime=0.100s stime=0.000s rtime=0.3s\n');
    r.last().close();
    expect(await hw).toMatchObject({ cpu: 300 });
  });

  it('turns a GPU decode without pictures into a failure the caller can fall back from', async () => {
    const r = rig();
    const opts = { step: 1, count: 2, hw: { method: 'cuda', depth: 8 } };
    const empty = r.host.decodeThumb(
      tools,
      'in.mp4',
      { w: 2, h: 2 },
      0,
      2,
      2,
      undefined,
      undefined,
      'jpeg',
      'sweep',
      opts,
    );
    const err = '[h264 @ 0x1] No device available for decoder: device type cuda needed\nlast words\n';
    r.last().err(err);
    r.last().close();
    expect(fallbackReason(err)).not.toBe('');
    expect(await empty).toEqual({ failed: fallbackReason(err) });
    const odd = r.host.decodeThumb(
      tools,
      'in.mp4',
      { w: 2, h: 2 },
      0,
      2,
      2,
      undefined,
      undefined,
      'jpeg',
      'sweep',
      opts,
    );
    r.last().err('first line\nsomething odd\n');
    r.last().close();
    expect(await odd).toEqual({ failed: 'something odd' });
    const silent = r.host.decodeThumb(
      tools,
      'in.mp4',
      { w: 2, h: 2 },
      0,
      2,
      2,
      undefined,
      undefined,
      'jpeg',
      'sweep',
      opts,
    );
    r.last().close();
    expect(await silent).toEqual({ failed: 'no picture' });
    const broken = r.host.decodeThumb(
      tools,
      'in.mp4',
      { w: 2, h: 2 },
      0,
      2,
      2,
      undefined,
      undefined,
      'jpeg',
      'sweep',
      opts,
    );
    r.last().emit('error', new Error('spawn ENOENT'));
    expect(await broken).toEqual({ failed: 'spawn ENOENT' });
  });

  it('logs a spawn error and answers null in software', async () => {
    const r = rig();
    const logs: string[] = [];
    const done = r.host.decodeThumb(tools, 'in.mp4', { w: 2, h: 2 }, 0, 2, 2, (m) => logs.push(m));
    r.last().emit('error', new Error('spawn ENOENT'));
    expect(await done).toBeNull();
    expect(logs).toEqual(['thumb ffmpeg: spawn ENOENT']);
  });

  it('starts nothing when already aborted', async () => {
    const r = rig();
    const ctl = new AbortController();
    ctl.abort();
    expect(await r.host.decodeThumb(tools, 'in.mp4', { w: 2, h: 2 }, 0, 2, 2, undefined, ctl.signal)).toBeNull();
    expect(r.procs).toHaveLength(0);
  });

  it('answers null and kills once on abort, ignoring the late output', async () => {
    const r = rig();
    const ctl = new AbortController();
    const done = r.host.decodeThumb(tools, 'in.mp4', { w: 2, h: 2 }, 0, 2, 2, undefined, ctl.signal);
    const p = r.last();
    ctl.abort();
    ctl.abort();
    p.out(Buffer.alloc(16));
    p.close();
    expect(await done).toBeNull();
    expect(p.kills).toEqual(['SIGKILL']);
  });
});

describe('nativeThumb', () => {
  const video = { width: 1920, height: 1080, codec: 'h264', pixFmt: 'yuv420p', index: 0, startTime: 10 };
  const decoder: ThumbDecoder = { tools, file: 'in.mp4', pr: { video } };

  it('refuses requests it cannot answer', () => {
    const r = rig();
    expect(r.host.nativeThumb({ tools, file: 'in.mp4', pr: {} }, { t: 1, w: 160, h: 90 })).toBeNull();
    expect(r.host.nativeThumb({ tools, file: null, pr: { video } }, { t: 1, w: 160, h: 90 })).toBeNull();
    for (const req of [
      { t: '1', w: 160, h: 90 },
      { t: 1, w: 321, h: 180 },
      { t: 1, w: 160, h: 0 },
      { t: 1, w: 1.5, h: 90 },
      { t: Number.NaN, w: 16, h: 9 },
      { t: 1, w: 16, h: 9, mode: 'sweep' },
      { t: 1, w: 16, h: 9, mode: 'sweep', step: 1, to: 1 },
      { t: 1, w: 16, h: 9, mode: 'sweep', step: 0, to: 5 },
    ]) {
      expect(r.host.nativeThumb(decoder, req)).toBeNull();
    }
    expect(r.procs).toHaveLength(0);
  });

  it("asks ffmpeg for the seek preview's full 320 x 240 box, twice its 228 x 128 card", async () => {
    const r = rig();
    const done = r.host.nativeThumb(decoder, { t: 2, w: 320, h: 240 });
    expect(argAfter(r.calls[0]?.args ?? [], '-vf')).toBe('scale=320:180:flags=bilinear,showinfo');
    r.last().err(showinfo(0, 11.5));
    r.last().out(jpeg(11 * 1024, 4));
    r.last().close();
    expect((await done)?.w).toBe(320);
  });

  it('decodes one JPEG at the source stream and times it from the stream start', async () => {
    const r = rig();
    const done = r.host.nativeThumb(decoder, { t: 2, w: 160, h: 90, mode: 'bogus' });
    const args = r.calls[0]?.args ?? [];
    expect(argAfter(args, '-map')).toBe('0:0');
    expect(argAfter(args, '-frames:v')).toBe('1');
    expect(argAfter(args, '-c:v')).toBe('mjpeg');
    r.last().err(showinfo(0, 11.5));
    r.last().out(jpeg(20, 4));
    r.last().close();
    const got = await done;
    expect(got).toEqual({ w: 160, h: 90, data: new Uint8Array(jpeg(20, 4)), fmt: 'jpeg', kt: 11.5, rel: 1.5 });
    expect(got?.data).toBeInstanceOf(Uint8Array);
    expect(Buffer.isBuffer(got?.data)).toBe(false);
  });

  it('marks near mode without a later keyframe with kn: null', async () => {
    const r = rig();
    const done = r.host.nativeThumb(decoder, { t: 2, w: 16, h: 9, mode: 'near' });
    r.last().out(jpeg(20));
    r.last().close();
    expect(await done).toMatchObject({ kt: null, rel: null, kn: null });
  });

  it('decodes a sweep in software unless it is a pass that may use the GPU', async () => {
    const r = rig();
    const done = r.host.nativeThumb(
      decoder,
      { t: 0, w: 16, h: 9, mode: 'sweep', step: 0.5, to: 2 },
      undefined,
      undefined,
      { os: 'win32', gpus: [] },
    );
    const args = r.calls[0]?.args ?? [];
    expect(args).not.toContain('-hwaccel');
    expect(argAfter(args, '-frames:v')).toBe('4');
    expect(argAfter(args, '-vf')).toMatch(/^select='gte\(t,9\.999000\)/);
    r.last().err(showinfo(0, 10) + showinfo(1, 10.5));
    r.last().out(Buffer.concat([jpeg(10, 1), jpeg(10, 2)]));
    r.last().close();
    expect(await done).toEqual({
      w: 16,
      h: 10,
      data: new Uint8Array(jpeg(10, 1)),
      fmt: 'jpeg',
      kt: 10,
      rel: 0,
      more: [{ kt: 10.5, rel: 0.5, data: new Uint8Array(jpeg(10, 2)) }],
      end: true,
    });
  });

  it('takes the first preview GPU method for a pass sweep and names it in the answer', async () => {
    const r = rig();
    const done = r.host.nativeThumb(
      decoder,
      { t: 0, w: 16, h: 9, mode: 'sweep', step: 1, to: 2, pass: true },
      undefined,
      undefined,
      { os: 'win32', gpus: [{ vendor: 'nvidia' }] },
    );
    expect(r.calls[0]?.args).toEqual(expect.arrayContaining(['-hwaccel', 'd3d12va']));
    r.last().out(jpeg(10));
    r.last().err('bench: utime=0.0s stime=0.0s rtime=0.1s\n');
    r.last().close();
    expect(await done).toMatchObject({ gpu: 'd3d12va', cpu: 200 });
  });

  it('skips the GPU when the page says start-up would cost more', () => {
    const r = rig();
    void r.host.nativeThumb(
      decoder,
      { t: 0, w: 16, h: 9, mode: 'sweep', step: 1, to: 2, pass: true, gpu: false },
      undefined,
      undefined,
      { os: 'win32' },
    );
    expect(r.calls[0]?.args).not.toContain('-hwaccel');
  });

  it('falls back to software when the GPU finds nothing, and skips that method for the codec from then on', async () => {
    const r = rig();
    const logs: string[] = [];
    const hw = { os: 'win32', gpus: [{ vendor: 'nvidia' }] };
    const req = { t: 0, w: 16, h: 9, mode: 'sweep', step: 1, to: 2, pass: true };
    const done = r.host.nativeThumb(decoder, req, (m) => logs.push(m), undefined, hw);
    r.last().err('Failed setup for format d3d12: hwaccel initialisation returned error.\n');
    r.last().close();
    await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    expect(r.procs).toHaveLength(2);
    expect(r.calls[1]?.args).not.toContain('-hwaccel');
    r.last().out(jpeg(10));
    r.last().close();
    const got = await done;
    expect(got).not.toHaveProperty('gpu');
    expect(logs).toEqual([
      expect.stringMatching(
        /^seek-bar previews: GPU decoding with d3d12va failed \(.+\); software for h264 from now on$/,
      ),
    ]);
    void r.host.nativeThumb(decoder, req, undefined, undefined, hw);
    expect(r.calls[2]?.args).toEqual(expect.arrayContaining(['-hwaccel', 'cuda']));
    const fresh = rig();
    void fresh.host.nativeThumb(decoder, req, undefined, undefined, hw);
    expect(fresh.calls[0]?.args).toEqual(expect.arrayContaining(['-hwaccel', 'd3d12va']));
  });

  it('keeps a GPU method when software finds nothing either (an empty stretch)', async () => {
    const r = rig();
    const hw = { os: 'linux', vaapi: true };
    const req = { t: 0, w: 16, h: 9, mode: 'sweep', step: 1, to: 2, pass: true };
    const done = r.host.nativeThumb(decoder, req, undefined, undefined, hw);
    r.last().close();
    await new Promise((resolve) => setImmediate(resolve));
    r.last().close();
    expect(await done).toBeNull();
    void r.host.nativeThumb(decoder, req, undefined, undefined, hw);
    expect(r.calls[2]?.args).toEqual(expect.arrayContaining(['-hwaccel', 'vaapi']));
  });
});
