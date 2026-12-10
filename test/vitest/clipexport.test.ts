import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  STALE_STAGE_MS,
  exportClips,
  inspectSource,
  makeClip,
  publish,
  sweepStaleStages,
} from '../../src/ts/clipexport';
import type { ClipExportVscode, ClipSource, ClipTools, ExportUri } from '../../src/ts/clipexport';

interface Reply {
  readonly code?: number | null;
  readonly stdout?: string;
  readonly stderr?: string;
}

const fake = vi.hoisted(() => ({
  reply: (_cmd: string, _args: readonly string[]): { code?: number | null; stdout?: string; stderr?: string } => ({}),
  calls: [] as { cmd: string; args: readonly string[] }[],
  playlist: false,
  linkError: '',
  trims: [] as [string, number, boolean][],
}));

vi.mock('../../src/ts/ffmpeg', () => ({
  inputArgs: (file: string): string[] => ['-i', file],
  isPlaylistFile: (): Promise<boolean> => Promise.resolve(fake.playlist),
  run: (cmd: string, args: readonly string[]): Promise<{ code: number | null; stdout: string; stderr: string }> => {
    fake.calls.push({ cmd, args });
    const r = fake.reply(cmd, args);
    return Promise.resolve({ code: r.code === undefined ? 0 : r.code, stdout: r.stdout ?? '', stderr: r.stderr ?? '' });
  },
}));

vi.mock('../../src/ts/clipmovie', () => ({
  trimMovie: (file: string, duration: number, singleVideoSync = false): Promise<void> => {
    fake.trims.push([file, duration, singleVideoSync]);
    return Promise.resolve();
  },
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    link: (from: string, to: string): Promise<void> =>
      fake.linkError
        ? Promise.reject(Object.assign(new Error(`${fake.linkError}: link`), { code: fake.linkError }))
        : real.link(from, to),
  };
});

const dir = mkdtempSync(join(tmpdir(), 'vpe-clipexport-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let dirs = 0;
const freshDir = (): string => {
  const d = join(dir, `d${++dirs}`);
  mkdirSync(d);
  return d;
};

const tools: ClipTools = { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' };
const source = join(dir, 'src.mp4');
writeFileSync(source, Buffer.alloc(64));

const FPS = 25;
const at = (i: number): number => Number((i / FPS).toFixed(6));
const frameList = (count: number, keyEvery = 25, from = 0): object[] =>
  Array.from({ length: count }, (_, i) => ({
    best_effort_timestamp_time: at(from + i).toFixed(6),
    duration_time: (1 / FPS).toFixed(6),
    key_frame: (from + i) % keyEvery === 0 ? 1 : 0,
  }));

const VIDEO = {
  index: 0,
  codec_type: 'video',
  codec_name: 'h264',
  time_base: '1/12800',
  start_time: '0.000000',
  duration: '4.000000',
};
const FORMAT = { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', start_time: '0.000000', duration: '4.000000' };
const json = (value: unknown): Reply => ({ stdout: JSON.stringify(value) });
const inputOf = (args: readonly string[]): string => args[args.indexOf('-i') + 1] ?? '';
const range = (a: number, b: number): { a: number; b: number; early: number } => ({ a, b, early: 0 });

interface Fixture {
  /** Frames the clip decodes to, by index into the source frames. */
  readonly clipFrames?: (copy: readonly string[]) => readonly number[];
  readonly clipHash?: string;
  readonly streams?: readonly object[];
  readonly probeFails?: (args: readonly string[]) => string | undefined;
  readonly format?: string;
}

/** A 4 s, 25 fps H.264 MP4 with a keyframe every second, and an ffmpeg that copies whatever it is asked. */
function useSource(fx: Fixture = {}): void {
  let lastCopy: readonly string[] = [];
  fake.reply = (cmd, args) => {
    const failed = fx.probeFails?.(args);
    if (failed) return { code: 1, stderr: failed };
    const input = inputOf(args);
    if (cmd === 'ffprobe') {
      if (args.includes('-show_format'))
        return json({
          streams: fx.streams ?? [VIDEO],
          format: { ...FORMAT, format_name: fx.format ?? FORMAT.format_name },
        });
      if (args.includes('-show_streams')) return json({ streams: fx.streams ?? [VIDEO] });
      if (input === source) return json({ frames: frameList(100) });
      const kept = fx.clipFrames?.(lastCopy) ?? [];
      const first = kept[0] ?? 0;
      return json({
        frames: kept.map((i) => ({ best_effort_timestamp_time: (at(i) - at(first)).toFixed(6), key_frame: 1 })),
      });
    }
    if (args.includes('framemd5')) {
      const hash = input === source ? 'aaa' : (fx.clipHash ?? 'aaa');
      return {
        stdout: `#tb 0: 1/12800\n0,          0,          0,        1,   100, ${hash}\n0,        512,        512,        1,   100, bbb\n`,
      };
    }
    lastCopy = args;
    writeFileSync(args.at(-1) ?? '', 'clip');
    return {};
  };
}

const seeksOf = (): (string | undefined)[] =>
  fake.calls
    .filter((c) => c.cmd === 'ffmpeg' && c.args.includes('copy'))
    .map((c) => (c.args.includes('-ss') ? c.args[c.args.indexOf('-ss') + 1] : undefined));

const span = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);

beforeEach(() => {
  fake.calls.length = 0;
  fake.trims.length = 0;
  fake.playlist = false;
  fake.linkError = '';
  useSource();
});

describe('inspectSource', () => {
  it('maps the A-B range onto source frames', async () => {
    const src = await inspectSource(tools, source, range(1, 1.96));
    expect(src).toMatchObject({
      first: 25,
      last: 49,
      start: 1,
      end: 2,
      origin: 0,
      begin: -1,
      format: FORMAT.format_name,
    });
    expect(src.tick).toBeCloseTo(1 / 12800, 12);
    expect(src.frames.length).toBe(100);
    expect(src.frames[25]).toEqual({ t: 1, duration: 0.04, key: true });
    expect(src.audio).toEqual([]);
    const intervals = fake.calls
      .filter((c) => c.args.includes('-read_intervals'))
      .map((c) => c.args[c.args.indexOf('-read_intervals') + 1]);
    expect(intervals).toEqual(['%2.000000', '%3.960000']);
  });

  it.each<[string, unknown, RegExp]>([
    ['no range', null, /Set an A-B loop/],
    ['B before A', { a: 2, b: 1, early: 0 }, /Set an A-B loop/],
    ['a native-playback range', { a: 1, b: 2, early: 0, native: true }, /native playback or Live transcode/],
  ])('refuses %s', async (_what, r, why) => {
    await expect(inspectSource(tools, source, r as Parameters<typeof inspectSource>[2])).rejects.toThrow(why);
    expect(fake.calls).toEqual([]);
  });

  it('refuses relative paths, UNC shares, folders and playlists', async () => {
    const refusal = /regular video file on this host/;
    await expect(inspectSource(tools, 'clip.mp4', range(0, 1))).rejects.toThrow(refusal);
    await expect(inspectSource(tools, '\\\\server\\share\\clip.mp4', range(0, 1))).rejects.toThrow(refusal);
    await expect(inspectSource(tools, dir, range(0, 1))).rejects.toThrow(refusal);
    fake.playlist = true;
    await expect(inspectSource(tools, source, range(0, 1))).rejects.toThrow(refusal);
  });

  it('refuses a file without video or without frames', async () => {
    useSource({ streams: [{ index: 0, codec_type: 'audio', codec_name: 'aac', time_base: '1/48000' }] });
    await expect(inspectSource(tools, source, range(0, 1))).rejects.toThrow('There is no video stream to export');
    fake.reply = (cmd, args) => (args.includes('-show_format') ? json({ streams: [VIDEO], format: FORMAT }) : json({}));
    await expect(inspectSource(tools, source, range(0, 1))).rejects.toThrow('Could not find the first video timestamp');
  });

  it('refuses a range past the end of the video', async () => {
    await expect(inspectSource(tools, source, range(1, 4))).rejects.toThrow('the mapped range falls outside the video');
  });

  it('re-probes H.264 from the file start when a seek lands in an open GOP', async () => {
    useSource({
      probeFails: (args) =>
        args.includes('1.000000%5.000000') ? 'decode error\nmissing reference\nthird\nfourth' : undefined,
    });
    const src = await inspectSource(tools, source, range(3, 3));
    expect(src.begin).toBe(0);
    expect(fake.calls.at(-1)?.args).toContain('%5.000000');
  });

  it('passes the probe error on for other codecs, three lines at most', async () => {
    useSource({
      streams: [{ ...VIDEO, codec_name: 'hevc' }],
      probeFails: (args) =>
        args.includes('1.000000%5.000000') ? 'decode error\nmissing reference\nthird\nfourth' : undefined,
    });
    await expect(inspectSource(tools, source, range(3, 3))).rejects.toThrow(/^decode error missing reference third$/);
  });

  it('reports a failed tool without stderr and stops on abort', async () => {
    fake.reply = () => ({ code: null });
    await expect(inspectSource(tools, source, range(0, 1))).rejects.toThrow('Native ffmpeg did not complete');
    const aborted = AbortSignal.abort();
    await expect(inspectSource(tools, source, range(0, 1), aborted)).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('makeClip', () => {
  it('copies an exact clip and checks its frames and boundaries', async () => {
    useSource({ clipFrames: () => span(25, 49) });
    const src = await inspectSource(tools, source, range(1, 1.96));
    const out = join(freshDir(), 'clip.mp4');
    expect(await makeClip(tools, source, out, src, { exact: true })).toEqual({
      startDelta: 0,
      endDelta: 0,
      missing: 0,
    });
    expect(seeksOf()).toEqual(['1.000000']);
    expect(fake.trims).toEqual([[out, 1, false]]);
  });

  it('cuts at the keyframe before A and counts omitted frames', async () => {
    useSource({ clipFrames: () => [...span(25, 39), ...span(41, 49)] });
    const src: ClipSource = await inspectSource(tools, source, range(1.2, 1.96));
    const r = await makeClip(tools, source, join(freshDir(), 'clip.mkv'), src, { exact: false });
    expect(r.startDelta).toBeCloseTo(-0.2, 9);
    expect(r.endDelta).toBeCloseTo(0, 9);
    expect(r.missing).toBe(1);
    expect(fake.trims).toEqual([]);
  });

  it('retries an H.264 exact clip from the previous keyframe, then from the start', async () => {
    useSource({ clipFrames: () => span(50, 74), clipHash: 'zzz' });
    const src = await inspectSource(tools, source, range(2, 2.96));
    await expect(makeClip(tools, source, join(freshDir(), 'clip.mp4'), src, { exact: true })).rejects.toThrow(
      'Decoded clip boundary pictures did not match the source',
    );
    expect(seeksOf()).toEqual(['2.000000', '1.000000', undefined]);
    expect(fake.trims.map(([, , moved]) => moved)).toEqual([false, true, true]);
  });

  it('succeeds on a retry once the copy decodes', async () => {
    let copies = 0;
    useSource({ clipFrames: () => (++copies === 1 ? span(50, 73) : span(50, 74)) });
    const src = await inspectSource(tools, source, range(2, 2.96));
    expect(await makeClip(tools, source, join(freshDir(), 'clip.mp4'), src, { exact: true })).toEqual({
      startDelta: 0,
      endDelta: 0,
      missing: 0,
    });
    expect(seeksOf()).toEqual(['2.000000', '1.000000']);
  });

  it('does not retry a lost stream', async () => {
    let probes = 0;
    useSource({ clipFrames: () => span(50, 74) });
    const reply = fake.reply;
    fake.reply = (cmd, args) =>
      args.includes('-show_streams') && !args.includes('-show_format') && ++probes > 0
        ? json({ streams: [] })
        : reply(cmd, args);
    const src = await inspectSource(tools, source, range(2, 2.96));
    await expect(makeClip(tools, source, join(freshDir(), 'clip.mp4'), src, { exact: true })).rejects.toThrow(
      'The output did not retain all selected streams',
    );
    expect(seeksOf()).toEqual(['2.000000']);
  });
});

describe('publish', () => {
  it('links the clip under its name', async () => {
    const d = freshDir();
    writeFileSync(join(d, 'tmp'), 'clip');
    await publish(join(d, 'tmp'), join(d, 'out.mp4'), new AbortController().signal);
    expect(readFileSync(join(d, 'out.mp4'), 'utf8')).toBe('clip');
  });

  it('never overwrites a file', async () => {
    const d = freshDir();
    writeFileSync(join(d, 'tmp'), 'clip');
    writeFileSync(join(d, 'out.mp4'), 'mine');
    await expect(publish(join(d, 'tmp'), join(d, 'out.mp4'), new AbortController().signal)).rejects.toMatchObject({
      code: 'EEXIST',
    });
    fake.linkError = 'EPERM';
    await expect(publish(join(d, 'tmp'), join(d, 'out.mp4'), new AbortController().signal)).rejects.toMatchObject({
      code: 'EEXIST',
    });
    expect(readFileSync(join(d, 'out.mp4'), 'utf8')).toBe('mine');
  });

  it('reserves the name and renames where hard links fail', async () => {
    const d = freshDir();
    writeFileSync(join(d, 'tmp'), 'clip');
    fake.linkError = 'EPERM';
    await publish(join(d, 'tmp'), join(d, 'out.mp4'), new AbortController().signal);
    expect(readFileSync(join(d, 'out.mp4'), 'utf8')).toBe('clip');
    expect(existsSync(join(d, 'tmp'))).toBe(false);
  });

  it('drops the placeholder when the rename fails', async () => {
    const d = freshDir();
    fake.linkError = 'EXDEV';
    await expect(publish(join(d, 'missing'), join(d, 'out.mp4'), new AbortController().signal)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(readdirSync(d)).toEqual([]);
  });

  it('writes nothing once aborted', async () => {
    const d = freshDir();
    writeFileSync(join(d, 'tmp'), 'clip');
    await expect(publish(join(d, 'tmp'), join(d, 'out.mp4'), AbortSignal.abort())).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(existsSync(join(d, 'out.mp4'))).toBe(false);
  });
});

describe('sweepStaleStages', () => {
  const NOW = Date.UTC(2026, 0, 2);
  const stage = (folder: string, name: string, ageMs: number, files: Readonly<Record<string, number>> = {}): string => {
    const d = join(folder, name);
    mkdirSync(d);
    for (const [file, fileAge] of Object.entries(files)) {
      writeFileSync(join(d, file), 'x');
      utimesSync(join(d, file), (NOW - fileAge) / 1000, (NOW - fileAge) / 1000);
    }
    utimesSync(d, (NOW - ageMs) / 1000, (NOW - ageMs) / 1000);
    return d;
  };

  it('removes staging folders untouched for a day, with what a crashed export left in them', async () => {
    const d = freshDir();
    const old = stage(d, '.vpe-clip-AbC123', STALE_STAGE_MS + 1000, { 'src_A-B.mp4': STALE_STAGE_MS + 2000 });
    expect(await sweepStaleStages(d, NOW)).toEqual([old]);
    expect(readdirSync(d)).toEqual([]);
  });

  it('keeps a folder an export is still writing into, even when the folder itself is old', async () => {
    const d = freshDir();
    stage(d, '.vpe-clip-fresh1', 1000);
    stage(d, '.vpe-clip-busy01', STALE_STAGE_MS * 2, { 'src_A-B.mp4': 60_000 });
    expect(await sweepStaleStages(d, NOW)).toEqual([]);
    expect(readdirSync(d).sort()).toEqual(['.vpe-clip-busy01', '.vpe-clip-fresh1']);
  });

  it('touches only folders named like its own staging folders', async () => {
    const d = freshDir();
    const old = STALE_STAGE_MS * 3;
    stage(d, '.vpe-clip-toolong1', old);
    stage(d, '.vpe-clip-', old);
    stage(d, 'vpe-clip-AbC123', old);
    stage(d, 'Holiday clips', old);
    writeFileSync(join(d, '.vpe-clip-file01'), 'a file');
    const outside = freshDir();
    writeFileSync(join(outside, 'mine.mp4'), 'x');
    symlinkSync(outside, join(d, '.vpe-clip-link01'), 'junction');
    expect(await sweepStaleStages(d, NOW + old)).toEqual([]);
    expect(readdirSync(d).sort()).toEqual([
      '.vpe-clip-',
      '.vpe-clip-file01',
      '.vpe-clip-link01',
      '.vpe-clip-toolong1',
      'Holiday clips',
      'vpe-clip-AbC123',
    ]);
    expect(readdirSync(outside)).toEqual(['mine.mp4']);
  });

  it('returns nothing for a folder it cannot read', async () => {
    expect(await sweepStaleStages(join(freshDir(), 'missing'), NOW)).toEqual([]);
  });
});

describe('exportClips', () => {
  interface Ui {
    readonly vscode: ClipExportVscode;
    readonly infos: string[];
    readonly warnings: string[];
    readonly picks: string[][];
    readonly cancel: () => void;
  }

  function ui(opts: { folder?: ExportUri; cancelled?: boolean; pick?: string; confirm?: boolean } = {}): Ui {
    const infos: string[] = [];
    const warnings: string[] = [];
    const picks: string[][] = [];
    const listeners: (() => void)[] = [];
    let cancelled = !!opts.cancelled;
    const vscode: ClipExportVscode = {
      ProgressLocation: { Notification: 15 },
      window: {
        showOpenDialog: () => Promise.resolve(opts.folder ? [opts.folder] : undefined),
        showInformationMessage: (m) => {
          infos.push(m);
          return undefined;
        },
        showWarningMessage: (title, _o, action) => {
          warnings.push(title);
          return Promise.resolve(opts.confirm ? action : undefined);
        },
        showQuickPick: (items) => {
          picks.push(items.map((i) => i.label));
          return Promise.resolve(items.find((i) => i.label === opts.pick));
        },
        withProgress: (_o, task) =>
          task(
            { report: () => {} },
            {
              get isCancellationRequested() {
                return cancelled;
              },
              onCancellationRequested: (l) => {
                listeners.push(l);
                return { dispose: () => {} };
              },
            },
          ),
      },
    };
    return {
      vscode,
      infos,
      warnings,
      picks,
      cancel: () => {
        cancelled = true;
        for (const l of listeners) l();
      },
    };
  }

  const folderUri = (fsPath: string): ExportUri => ({ scheme: 'file', authority: '', fsPath });
  const base = { tools, log: (): void => {}, announce: (): void => {}, defaultUri: folderUri(dir) };

  it('does nothing when no folder is chosen', async () => {
    const { vscode } = ui();
    expect(await exportClips({ ...base, vscode, jobs: [] })).toBeUndefined();
  });

  it('refuses a folder on another host', async () => {
    const { vscode } = ui();
    const testFolder = { scheme: 'vscode-remote', authority: 'ssh-remote+other', fsPath: '/x' };
    await expect(
      exportClips({
        ...base,
        vscode,
        jobs: [],
        testFolder,
        defaultUri: { ...testFolder, authority: 'ssh-remote+box' },
      }),
    ).rejects.toThrow('Choose an export folder on the video’s extension host');
    await expect(
      exportClips({ ...base, vscode, jobs: [], testFolder: { ...testFolder, scheme: 'untitled' } }),
    ).rejects.toThrow(/export folder/);
  });

  it('exports an exact clip and reports it', async () => {
    useSource({ clipFrames: () => span(25, 49) });
    const d = freshDir();
    const { vscode, infos } = ui({ folder: folderUri(d) });
    const announced: string[] = [];
    const written = await exportClips({
      ...base,
      vscode,
      announce: (m) => announced.push(m),
      jobs: [{ uri: { fsPath: source }, range: range(1, 1.96) }],
    });
    expect(written).toBe(1);
    expect(readdirSync(d)).toEqual(['src_A-B.mp4']);
    expect(infos).toEqual([`A–B export to ${d}\nsrc_A-B.mp4: start exact, end exact`]);
    expect(announced).toEqual(infos);
  });

  it('skips a job that cannot be exported and cleans its staging folder', async () => {
    const d = freshDir();
    const { vscode, infos } = ui();
    const written = await exportClips({
      ...base,
      vscode,
      testFolder: folderUri(d),
      jobs: [{ uri: { fsPath: source }, range: null, letter: 'B' }],
    });
    expect(written).toBe(0);
    expect(infos).toEqual([`A–B export to ${d}\nSkipped B · src: Set an A-B loop first with A and B`]);
    expect(readdirSync(d)).toEqual([]);
  });

  it('sweeps stale staging folders a crashed export left in the folder', async () => {
    useSource({ clipFrames: () => span(25, 49) });
    const d = freshDir();
    const left = join(d, '.vpe-clip-Crash1');
    mkdirSync(left);
    writeFileSync(join(left, 'src_A-B.mp4'), 'half a clip');
    const past = (Date.now() - STALE_STAGE_MS - 60_000) / 1000;
    utimesSync(join(left, 'src_A-B.mp4'), past, past);
    utimesSync(left, past, past);
    const busy = join(d, '.vpe-clip-Other1');
    mkdirSync(busy);
    const logged: string[] = [];
    const { vscode } = ui();
    expect(
      await exportClips({
        ...base,
        vscode,
        log: (m) => logged.push(m),
        testFolder: folderUri(d),
        jobs: [{ uri: { fsPath: source }, range: range(1, 1.96) }],
      }),
    ).toBe(1);
    expect(readdirSync(d).sort()).toEqual(['.vpe-clip-Other1', 'src_A-B.mp4']);
    expect(logged).toContain(`removed stale clip staging folder ${left}`);
  });

  it('skips a clip whose name is taken', async () => {
    useSource({ clipFrames: () => span(25, 49) });
    const d = freshDir();
    writeFileSync(join(d, 'src_A-B.mp4'), 'mine');
    const { vscode, infos } = ui();
    expect(
      await exportClips({
        ...base,
        vscode,
        testFolder: folderUri(d),
        jobs: [{ uri: { fsPath: source }, range: range(1, 1.96) }],
      }),
    ).toBe(0);
    expect(infos[0]).toMatch(/Skipped src_A-B\.mp4: a file with this name already exists$/);
    expect(readFileSync(join(d, 'src_A-B.mp4'), 'utf8')).toBe('mine');
  });

  it('offers a keyframe cut when the exact copy fails, and asks before writing it', async () => {
    useSource({ clipFrames: (copy) => (copy.includes('make_zero') ? span(25, 49) : []), format: 'matroska,webm' });
    const d = freshDir();
    const { vscode, picks, warnings, infos } = ui({ pick: 'Try a keyframe cut (.mkv)', confirm: true });
    const written = await exportClips({
      ...base,
      vscode,
      testFolder: folderUri(d),
      jobs: [{ uri: { fsPath: source }, range: range(1.2, 1.96) }],
    });
    expect(picks).toEqual([['Try a keyframe cut (.mkv)']]);
    expect(warnings).toEqual(['Export this keyframe cut?']);
    expect(written).toBe(1);
    expect(infos[0]).toMatch(/src_A-B\.mkv: start 0\.200 s early \(keyframe\), end exact$/);
    expect(readdirSync(d)).toEqual(['src_A-B.mkv']);
    expect(seeksOf()).toEqual(['1.200000', undefined, '1.200000']);
  });

  it('stops without writing when the keyframe cut is declined', async () => {
    useSource({ clipFrames: (copy) => (copy.includes('make_zero') ? span(25, 49) : []), format: 'matroska,webm' });
    const d = freshDir();
    const { vscode, infos } = ui({ pick: 'Try a keyframe cut (.mkv)', confirm: false });
    expect(
      await exportClips({
        ...base,
        vscode,
        testFolder: folderUri(d),
        jobs: [{ uri: { fsPath: source }, range: range(1.2, 1.96) }],
      }),
    ).toBeUndefined();
    expect(infos).toEqual([]);
    expect(readdirSync(d)).toEqual([]);
  });

  it('reports a cancelled export', async () => {
    const d = freshDir();
    const { vscode, infos } = ui({ cancelled: true });
    expect(
      await exportClips({
        ...base,
        vscode,
        testFolder: folderUri(d),
        jobs: [{ uri: { fsPath: source }, range: range(1, 1.96) }],
      }),
    ).toBeUndefined();
    expect(infos).toEqual(['A–B export cancelled']);
    expect(fake.calls).toEqual([]);
  });

  it('cancels mid-export and removes the staged clips', async () => {
    const d = freshDir();
    const u = ui();
    useSource({ clipFrames: () => span(25, 49) });
    const reply = fake.reply;
    fake.reply = (cmd, args) => {
      if (args.includes('framemd5')) u.cancel();
      return reply(cmd, args);
    };
    expect(
      await exportClips({
        ...base,
        vscode: u.vscode,
        testFolder: folderUri(d),
        jobs: [{ uri: { fsPath: source }, range: range(1, 1.96) }],
      }),
    ).toBeUndefined();
    expect(u.infos).toEqual(['A–B export cancelled']);
    expect(readdirSync(d)).toEqual([]);
  });

  it('asks before exporting only some Compare tiles', async () => {
    useSource({ clipFrames: () => span(25, 49) });
    const d = freshDir();
    const { vscode, warnings, infos } = ui({ confirm: true });
    const jobs = [
      { uri: { fsPath: source }, range: range(1, 1.96), letter: 'A' },
      { uri: { fsPath: source }, range: null, letter: 'B' },
    ];
    expect(await exportClips({ ...base, vscode, compare: true, testFolder: folderUri(d), jobs })).toBe(1);
    expect(warnings).toEqual(['Export only the eligible Compare tiles?']);
    expect(readdirSync(d)).toEqual(['A_src_A-B.mp4']);
    expect(infos[0]).toMatch(/Skipped B · src: Set an A-B loop/);
  });
});
