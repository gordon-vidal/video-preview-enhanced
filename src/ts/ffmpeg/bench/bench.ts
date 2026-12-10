import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as hwaccel from '../../hwaccel';
import type { MediaProcessHost } from '../../platform/process/media-process-host';
import {
  CHECK_RATE,
  CLIPS,
  CLIP_FPS,
  COMFORT_FPS,
  MIN_PSNR,
  STOP_FPS,
  fingerprint,
  firstError,
  outSize,
  pickMethod,
  referenceArgs,
  runArgs,
  type BenchClip,
  type BenchHw,
  type BenchItem,
  type BenchTools,
  type Tried,
} from './bench-args';
import type { BenchRecord, ClassResult } from './bench-records';
import { bestEffort } from '../../best-effort';
import { ffReference, ffRun, type BenchRunResult, type ReferenceResult } from './bench-run';

export type RunOutcome = Pick<
  BenchRunResult,
  'code' | 'stderr' | 'fps' | 'checks' | 'done' | 'bad' | 'slow' | 'aborted'
>;
type Reference = Pick<ReferenceResult, 'code' | 'stderr' | 'aborted' | 'frames'>;

export interface RunProbeOptions {
  readonly tools: BenchTools & { readonly ffmpeg: string };
  readonly hw: BenchHw;
  readonly clipDir: string;
  readonly signal?: AbortSignal | undefined;
  readonly reference?: (files: string[], sizes: [number, number][]) => Promise<Reference>;
  readonly run?: (method: string, items: BenchItem[], size: [number, number]) => Promise<RunOutcome>;
  readonly log?: (line: string) => void;
  /** Waits while the machine is busy (native playback): its timings would read too low. */
  readonly idle?: () => Promise<void>;
  readonly onProgress?: (share: number, message: string) => void;
  readonly maxHeight?: number;
  readonly methods?: readonly string[];
  readonly clips?: readonly BenchClip[];
  /** Where the default reference and runs start ffmpeg. */
  readonly host?: MediaProcessHost | undefined;
}

interface Clip extends BenchItem {
  readonly path: string;
  readonly cls: string;
  readonly tried: Record<string, Tried>;
  ref?: Buffer | null | undefined;
}

export function clipBpp(file: string, clip: Pick<BenchClip, 'res' | 'frames'>): number {
  try {
    const px = clip.res === '2160' ? 3840 * 2160 : 1920 * 1080;
    return Math.round(((fs.statSync(file).size * 8) / (clip.frames || 30) / px) * 10000) / 10000;
  } catch {
    return 0;
  }
}

function classResult(c: Clip, order: readonly string[]): ClassResult {
  const tried = order.map((m) => c.tried[m]).filter((t): t is Tried => !!t);
  const bpp = clipBpp(c.path, c);
  // The stored choice is for a typical file (hwaccel.TYPICAL_BPP), not the light clip, scaled as decide.ts does.
  const typical = tried.map((t) =>
    t.method === 'none' && t.ok ? { ...t, fps: t.fps * hwaccel.bitrateFactor('none', bpp, {}) } : t,
  );
  const pickT = pickMethod(typical);
  const best = pickT && tried.find((t) => t.method === pickT.method);
  const sw = tried.find((x) => x.method === 'none' && x.ok);
  return best
    ? {
        method: best.method,
        fps: best.fps,
        realtimeFactor: Math.round((best.fps / CLIP_FPS) * 100) / 100,
        sw: sw ? sw.fps : 0,
        bpp,
        tried,
      }
    : { method: null, fps: 0, realtimeFactor: 0, sw: 0, bpp, tried };
}

/** Times every decode method on the test clips and checks its picture against software decoding. */
export async function runProbe(opts: RunProbeOptions): Promise<BenchRecord> {
  const { tools, hw, clipDir, signal, host } = opts;
  const t0 = Date.now();
  const reference =
    opts.reference ||
    ((files: string[], sizes: [number, number][]) =>
      ffReference(tools.ffmpeg, referenceArgs(files, sizes), files.length, { signal, host }));
  let listDir: string | null = null;
  const run =
    opts.run ||
    ((m: string, items: BenchItem[], size: [number, number]) => {
      listDir ??= fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-probe-'));
      return ffRun(tools.ffmpeg, runArgs(m, items, size, listDir, tools.gpuFilters), items, { signal, host });
    });
  const log = opts.log || ((): void => {});
  const idle = opts.idle || (async (): Promise<void> => {});
  const progress = opts.onProgress || ((): void => {});
  const maxHeight = opts.maxHeight || 1080;
  const order = opts.methods || hwaccel.methodOrder(hw);
  const clips: Clip[] = (opts.clips || CLIPS).map((c) => ({
    ...c,
    path: path.join(clipDir, c.file),
    cls: hwaccel.classOf(c.codec, c.depth, c.res === '2160' ? 3840 : 1920, c.res === '2160' ? 2160 : 1080),
    tried: {},
  }));
  const aborted = (): boolean => !!signal?.aborted;
  const fail = (c: Clip, m: string, error: string, extra: Partial<Tried> = {}): void => {
    c.tried[m] = { method: m, ok: false, fps: 0, error, ...extra };
  };

  const finish = (complete: boolean): BenchRecord => {
    if (listDir) {
      const dir = listDir;
      bestEffort(() => fs.rmSync(dir, { recursive: true, force: true }));
      listDir = null;
    }
    const results: Record<string, ClassResult> = {};
    for (const c of clips) {
      const r = classResult(c, order);
      results[c.cls] = r;
      if (complete)
        log(
          `probe ${c.cls}: ${r.tried.map((x) => `${x.method} ${x.ok ? `${x.fps} fps` : `failed (${x.error})`}`).join(', ')} -> ${r.method || 'none works'}`,
        );
    }
    progress(1, 'done');
    return {
      fp: fingerprint(tools, hw, !opts.methods || opts.methods.length > 1),
      ffmpeg: tools.version,
      ffmpegPath: tools.ffmpeg,
      gpus: (hw.gpus || []).map((g) => `${g.name}${g.driver ? ` (${g.driver})` : ''}`),
      at: Date.now(),
      secs: Math.round((Date.now() - t0) / 100) / 10,
      maxHeight,
      complete: complete && !aborted(),
      results,
    };
  };

  const judge = (c: Clip, m: string, r: RunOutcome, i: number): void => {
    const fps = r.fps[i] ?? 0;
    if (m === 'none') {
      if (!(fps > 0)) fail(c, m, firstError(r.stderr) || 'not timed');
      else c.tried[m] = { method: m, ok: true, fps };
      return;
    }
    const fb = hwaccel.checkFallback(m, r.stderr, { rate: CHECK_RATE + i, codec: c.codec });
    if (!fb.hw) {
      fail(c, m, `fell back to software: ${fb.reason}`, { fallback: !!fb.pixFmt });
      return;
    }
    const check = r.checks[i];
    const db = check ? hwaccel.psnr(c.ref, check) : 0;
    const psnr = db === Infinity ? 99 : Math.round(db * 10) / 10;
    if (db < MIN_PSNR) {
      fail(
        c,
        m,
        check
          ? `wrong picture (PSNR ${psnr} dB against software decoding)`
          : r.slow
            ? `too slow (${fps} fps)`
            : 'no picture to check',
        { psnr },
      );
      return;
    }
    if (!(fps > 0)) {
      fail(c, m, firstError(r.stderr) || 'not timed', { psnr });
      return;
    }
    c.tried[m] = { method: m, ok: true, fps, psnr };
  };

  progress(0, 'decoding the test clips on the CPU');
  await idle();
  if (aborted()) return finish(false);
  const ref = await reference(
    clips.map((c) => c.path),
    clips.map((c) => outSize(c.res, maxHeight)),
  );
  if (ref.aborted || aborted()) return finish(false);
  clips.forEach((c, i) => {
    c.ref = ref.frames[i];
    if (!c.ref) log(`probe ${c.file}: software decoding failed: ${firstError(ref.stderr) || `exit ${ref.code}`}`);
  });

  const fast = (c: Clip): boolean => Object.values(c.tried).some((t) => t.ok && t.fps >= STOP_FPS);
  const small = (c: Clip): Clip | undefined =>
    c.res === '2160' ? clips.find((s) => s.res === '1080' && s.codec === c.codec && s.depth === c.depth) : undefined;
  // 4K: a GPU method that failed or wasn't comfortable at 1080p has a quarter of the headroom at best: not timed.
  // Not timed at 1080p (an earlier method was fast enough there): unknown, so timed.
  const hopeless = (c: Clip, m: string): boolean => {
    const t = m !== 'none' ? small(c)?.tried[m] : undefined;
    return !!t && (!t.ok || t.fps < COMFORT_FPS);
  };
  const runs = order.length * 2;
  let done = 0;
  for (const m of order) {
    for (const res of ['1080', '2160']) {
      if (aborted()) return finish(false);
      progress(done++ / runs, `${m === 'none' ? 'CPU' : m}, ${res === '2160' ? '4K' : '1080p'}`);
      let todo = clips.filter(
        (c) => c.res === res && hwaccel.methodMayDecode(m, c.codec) && !fast(c) && !hopeless(c, m),
      );
      for (const c of todo.filter((x) => !x.ref))
        fail(c, m, 'software decoding of this clip failed (no reference picture)');
      todo = todo.filter((c) => c.ref);
      for (let attempt = 0; todo.length && attempt < 6; attempt++) {
        await idle();
        if (aborted()) return finish(false);
        const r = await run(m, todo, outSize(res, maxHeight));
        if (r.aborted || aborted()) return finish(false);
        const rest: Clip[] = [];
        todo.forEach((c, i) => {
          if (i === r.bad) {
            const fb =
              m === 'none' ? null : hwaccel.checkFallback(m, r.stderr, { rate: CHECK_RATE + i, codec: c.codec });
            const soft = !!(fb && !fb.hw && fb.pixFmt);
            fail(
              c,
              m,
              soft && fb ? `fell back to software: ${fb.reason}` : firstError(r.stderr) || `exit ${r.code}`,
              soft ? { fallback: true } : {},
            );
          } else if (r.done[i]) judge(c, m, r, i);
          else rest.push(c);
        });
        if (r.bad < 0 && !r.done.some(Boolean)) {
          // Nothing at all (the method doesn't start, e.g. no device): every clip fails with it.
          for (const c of todo) fail(c, m, firstError(r.stderr) || `exit ${r.code}`);
          todo = [];
        } else todo = rest;
      }
      for (const c of todo) fail(c, m, 'not timed');
    }
  }
  return finish(true);
}
