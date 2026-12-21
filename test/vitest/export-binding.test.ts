/// <reference lib="dom" />
// An export frame is bound to its own request and to the pixels of the picture that answered it: the playback core's
// landing (media/playback/frame-landing.ts) answers only the request it sent, or a typed interruption, and FrameCapture
// takes the snapshot only while that very picture (sink and presentation time, never a nominal frame number) is on
// screen. Once taken, its bytes are its own: a later picture of the same clip does not spoil them.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NullVideoSink, type PresentationMeta } from '../../media/engine/video-sink';
import type { PortReceipt } from '../../media/playback/decoder-port';
import { type FrameLanding, type FrameLandingCore, landFrame } from '../../media/playback/frame-landing';
import type { FrameRequest } from '../../media/playback/player';
import type { Events } from '../../media/playback/player-model';
import type { ClipId, ExportFrameAnswer, IPageFiles, PageEvent } from '../../media/session/contracts';
import {
  EXPORT_FRAME_TIMEOUT_MS,
  type ExportLanding,
  FrameCapture,
  type Picture,
  STALE_GRAB,
  SUPERSEDED_GRAB,
} from '../../media/ui/FrameCapture';
import { PictureReads, samePicture } from '../../media/ui/PictureProvenance';

afterEach(() => {
  vi.useRealTimers();
});

const META: PresentationMeta = {
  pts: 0,
  srcPts: 0,
  frame: 0,
  width: 1280,
  height: 720,
  sourceWidth: 1280,
  sourceHeight: 720,
  rotation: 0,
  quality: 'full',
  gen: 1,
};

/**
 * A VFR clip: pictures 12a, 12b, 12c (half a millisecond after 12a) and 12d (a microsecond after 12a) all carry the
 * nominal frame number 12.
 */
const PICS = {
  f40: { pts: 40 / 30, frame: 40 },
  f41: { pts: 41 / 30, frame: 41 },
  f12a: { pts: 0.4, frame: 12 },
  f12b: { pts: 0.42, frame: 12 },
  f12c: { pts: 0.4005, frame: 12 },
  f12d: { pts: 0.400001, frame: 12 },
} as const;
type Pic = keyof typeof PICS;

function deferred<T>(): { promise: Promise<T>; resolve(v: T): void } {
  let resolve: (v: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** One clip's stage: each picture shown is a new revision of its sink; the snapshot reads the picture on stage. */
class Stage {
  sink = new NullVideoSink();
  shown: Pic = 'f40';
  show(pic: Pic, quality: PresentationMeta['quality'] = 'full'): void {
    this.shown = pic;
    this.sink.presentYuv({ width: 2, height: 2 }, { ...META, ...PICS[pic], quality });
  }
  replace(): void {
    this.sink.dispose();
    this.sink = new NullVideoSink();
    this.show(this.shown);
  }
  receipt(): PortReceipt {
    const c = this.sink.committed();
    if (!c) throw new Error('nothing on stage');
    return { pts: c.pts, frame: c.frame, quality: c.quality, gen: c.gen, sink: c.sink, revision: c.revision };
  }
  /** The marker byte of the picture on stage now. */
  pixels(): Uint8Array {
    return Uint8Array.of(Object.keys(PICS).indexOf(this.shown) + 1);
  }
}
const marker = (pic: Pic): number[] => [Object.keys(PICS).indexOf(pic) + 1];

class Files implements IPageFiles {
  readonly answers: ExportFrameAnswer[] = [];
  readonly saved: number[] = [];
  saveFrame(frame: number): void {
    this.saved.push(frame);
  }
  saveShownFrame(): void {}
  copyShownFrame(): void {}
  copyText(): void {}
  copyLink(): void {}
  requestRange(): void {}
  answerFrame(answer: ExportFrameAnswer): void {
    this.answers.push(answer);
  }
}

const view = (a: ExportFrameAnswer) =>
  'data' in a ? { id: a.id, frame: a.frame, pixels: [...a.data] } : { id: a.id, frame: a.frame, error: a.error };

function capture(
  stage: Stage,
  o: {
    land?: (clip: ClipId, k: number, signal: AbortSignal) => Promise<ExportLanding>;
    snapshot?: () => Promise<Picture | null>;
    timers?: Pick<Window, 'setTimeout' | 'clearTimeout'>;
  } = {},
) {
  const files = new Files();
  const life = new AbortController();
  const snaps: Pic[] = [];
  const lands: number[] = [];
  let emit: (e: PageEvent) => void = () => {};
  const x = new FrameCapture({
    engine: {
      snapshot: () => {
        snaps.push(stage.shown);
        return o.snapshot ? o.snapshot() : Promise.resolve(stage.pixels());
      },
      landFrame: (clip, k, { signal }) => {
        lands.push(k);
        return o.land
          ? o.land(clip, k, signal)
          : Promise.resolve({ kind: 'landed', frame: k, receipt: stage.receipt() });
      },
    },
    pictures: new PictureReads(() => stage.sink.committed()),
    files,
    clipboard: null,
    events: {
      subscribe: (fn) => {
        emit = fn;
        return () => {
          emit = () => {};
        };
      },
    },
    signal: life.signal,
    timers: o.timers ?? globalThis,
    context: () => ({ clipId: 'a', frame: PICS[stage.shown].frame, t: PICS[stage.shown].pts, fps: 30 }),
    tiles: () => ['a'],
    toast: () => {},
    pause: () => {},
    range: () => null,
  });
  const grab = (id: number, frame: number) => emit({ type: 'exportGrab', id, frame, clipId: 'a' });
  return { x, files, snaps, lands, life, grab };
}

describe('the picture identity (sink and presentation time)', () => {
  it('a sharp still of the same picture is the same picture; another VFR picture with the same frame number is not', () => {
    const stage = new Stage();
    stage.show('f12a', 'quick');
    const quick = stage.receipt();
    stage.show('f12a', 'sharp');
    const sharp = stage.receipt();
    stage.show('f12b');
    const other = stage.receipt();
    stage.show('f12c');
    const dense = stage.receipt();
    expect([quick.frame, sharp.frame, other.frame, dense.frame]).toEqual([12, 12, 12, 12]);
    expect(samePicture(quick, sharp)).toBe(true);
    expect(samePicture(quick, other)).toBe(false);
    expect(samePicture(quick, dense)).toBe(false);
    stage.show('f12d');
    expect(samePicture(quick, stage.receipt())).toBe(false);
    const redrawn: PortReceipt = { ...quick, revision: quick.revision + 7 };
    expect(samePicture(quick, redrawn)).toBe(true);
    expect(samePicture({ ...sharp, pts: sharp.pts + 1e-7, replaces: quick.pts }, quick)).toBe(true);
    expect(samePicture(quick, { ...quick, sink: quick.sink + 1 })).toBe(false);
  });
});

describe('export: the snapshot is taken only of the answered picture', () => {
  it('a display change between the landing and the snapshot start is rejected before any bytes are read', async () => {
    const stage = new Stage();
    stage.show('f40');
    const c = capture(stage, {
      land: async () => {
        const answered: ExportLanding = { kind: 'landed', frame: 40, receipt: stage.receipt() };
        // A user step lands after the export's landing answered and before FrameCapture takes the snapshot.
        queueMicrotask(() => stage.show('f41'));
        return answered;
      },
    });
    c.grab(1, 40);
    await c.x.idle();
    expect(c.files.answers.map(view)).toEqual([{ id: 1, frame: 40, error: SUPERSEDED_GRAB }]);
    expect(c.snaps).toEqual([]);
  });

  it('a display change while the snapshot encodes keeps the picture already taken', async () => {
    const stage = new Stage();
    stage.show('f40');
    const late = deferred<Picture | null>();
    const asked = deferred<void>();
    const c = capture(stage, {
      snapshot: () => {
        const taken = stage.pixels();
        asked.resolve();
        return late.promise.then(() => taken);
      },
    });
    c.grab(2, 40);
    await asked.promise;
    stage.show('f41');
    late.resolve(null);
    await c.x.idle();
    expect(c.files.answers.map(view)).toEqual([{ id: 2, frame: 40, pixels: marker('f40') }]);
    expect(c.snaps).toEqual(['f40']);
  });

  it('a decoder replaced while the snapshot encodes answers the stale error, never its bytes', async () => {
    const stage = new Stage();
    stage.show('f40');
    const late = deferred<Picture | null>();
    const asked = deferred<void>();
    const c = capture(stage, {
      snapshot: () => {
        asked.resolve();
        return late.promise;
      },
    });
    c.grab(3, 40);
    await asked.promise;
    stage.replace();
    late.resolve(stage.pixels());
    await c.x.idle();
    expect(c.files.answers.map(view)).toEqual([{ id: 3, frame: 40, error: STALE_GRAB }]);
  });

  it('bytes the producer reuses after the answer never change the bytes sent', async () => {
    const stage = new Stage();
    stage.show('f40');
    const buffer = stage.pixels();
    const c = capture(stage, { snapshot: async () => buffer });
    c.grab(4, 40);
    await c.x.idle();
    buffer[0] = 99;
    expect(c.files.answers.map(view)).toEqual([{ id: 4, frame: 40, pixels: marker('f40') }]);
  });

  it('VFR: a confirmed sharp still of the answered picture is taken', async () => {
    const stage = new Stage();
    stage.show('f12a', 'quick');
    const c = capture(stage, {
      land: async () => {
        const answered: ExportLanding = { kind: 'landed', frame: 12, receipt: stage.receipt() };
        queueMicrotask(() => stage.show('f12a', 'sharp'));
        return answered;
      },
    });
    c.grab(5, 12);
    await c.x.idle();
    expect(c.files.answers.map(view)).toEqual([{ id: 5, frame: 12, pixels: marker('f12a') }]);
  });

  it.each([
    ['a nominal frame apart', 'f12b'],
    ['half a millisecond apart', 'f12c'],
    ['a microsecond apart', 'f12d'],
  ] as const)('VFR: another picture with the same frame number on screen is rejected (%s)', async (_what, next) => {
    const stage = new Stage();
    stage.show('f12a');
    const c = capture(stage, {
      land: async () => {
        const answered: ExportLanding = { kind: 'landed', frame: 12, receipt: stage.receipt() };
        queueMicrotask(() => stage.show(next));
        return answered;
      },
    });
    c.grab(6, 12);
    await c.x.idle();
    expect(c.files.answers.map(view)).toEqual([{ id: 6, frame: 12, error: SUPERSEDED_GRAB }]);
    expect(c.snaps).toEqual([]);
  });

  it.each([
    ['superseded', SUPERSEDED_GRAB],
    ['dropped', 'frame 8 did not show'],
  ] as const)('an interruption (%s) answers one typed error and takes no snapshot', async (reason, error) => {
    const stage = new Stage();
    stage.show('f40');
    const c = capture(stage, { land: async () => ({ kind: 'interrupted', reason }) });
    c.grab(7, 7);
    await c.x.idle();
    expect(c.files.answers.map(view)).toEqual([{ id: 7, frame: 7, error }]);
    expect(c.snaps).toEqual([]);
  });

  it('a landing that rejects answers the frame did not show', async () => {
    const stage = new Stage();
    stage.show('f40');
    const c = capture(stage, { land: () => Promise.reject(new Error('boom')) });
    c.grab(8, 40);
    await c.x.idle();
    expect(c.files.answers.map(view)).toEqual([{ id: 8, frame: 40, error: 'frame 41 did not show' }]);
  });

  it('a landing that never answers times out once, stops its landing and leaves no timer', async () => {
    vi.useFakeTimers();
    const stage = new Stage();
    stage.show('f40');
    let seen: AbortSignal | null = null;
    const c = capture(stage, {
      timers: globalThis,
      land: (_clip, _k, signal) => {
        seen = signal;
        return new Promise<ExportLanding>(() => {});
      },
    });
    c.grab(9, 40);
    await vi.advanceTimersByTimeAsync(EXPORT_FRAME_TIMEOUT_MS);
    await c.x.idle();
    expect(c.files.answers.map(view)).toEqual([{ id: 9, frame: 40, error: 'frame 41 did not show' }]);
    expect(seen && (seen as AbortSignal).aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancel and the mount end mid-wait answer nothing and leave no timer', async () => {
    vi.useFakeTimers();
    const stage = new Stage();
    stage.show('f40');
    const signals: AbortSignal[] = [];
    const c = capture(stage, {
      land: (_clip, _k, signal) => {
        signals.push(signal);
        return new Promise<ExportLanding>(() => {});
      },
    });
    c.grab(10, 40);
    await vi.advanceTimersByTimeAsync(0);
    c.x.cancelExport();
    await c.x.idle();
    c.grab(11, 41);
    await vi.advanceTimersByTimeAsync(0);
    c.life.abort();
    await c.x.idle();
    c.grab(12, 42);
    await c.x.idle();
    expect(c.files.answers).toEqual([]);
    expect(signals.map((s) => s.aborted)).toEqual([true, true]);
    expect(c.lands).toEqual([40, 41]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

/** The core seen by landFrame: its requests and events are driven by the test, as a delayed decoder would. */
class FakeCore implements FrameLandingCore {
  private readonly listeners = new Map<keyof Events, Set<(e: never) => void>>();
  readonly pending = new Set<number>();
  next: (frame: number) => FrameRequest | null = () => {
    const request = this.pending.size + 1;
    this.pending.add(request);
    return { kind: 'sent', request };
  };
  on = <K extends keyof Events>(event: K, cb: (e: Events[K]) => void): (() => void) => {
    const set = this.listeners.get(event) ?? new Set();
    this.listeners.set(event, set);
    set.add(cb as (e: never) => void);
    return () => {
      set.delete(cb as (e: never) => void);
    };
  };
  requestFrame = (_id: string, frame: number): FrameRequest | null => this.next(frame);
  requestPending = (_id: string, request: number): boolean => this.pending.has(request);
  emit<K extends keyof Events>(event: K, e: Events[K]): void {
    for (const cb of [...(this.listeners.get(event) ?? [])]) (cb as (e: Events[K]) => void)(e);
  }
  live(): number {
    let n = 0;
    for (const set of this.listeners.values()) n += set.size;
    return n;
  }
}

const receipt = (pts: number, frame: number, revision = 1): PortReceipt => ({
  pts,
  frame,
  quality: 'full',
  gen: 1,
  sink: 7,
  revision,
});
const landedEvent = (request: number | null, r: PortReceipt, settled = true): Events['landed'] => ({
  id: 'A',
  gen: 1,
  frame: r.frame ?? 0,
  request,
  receipt: r,
  settled,
});

describe('landFrame answers its own request, once', () => {
  const run = (core: FakeCore, signal = new AbortController().signal) => {
    const answers: FrameLanding[] = [];
    const done = landFrame(core, 'A', 40, signal).then((a) => {
      answers.push(a);
      return a;
    });
    return { answers, done };
  };

  it('a settled landing of a later request (a user seek to 100 or Next to 41) never answers it', async () => {
    const core = new FakeCore();
    const r = run(core);
    core.pending.delete(1);
    core.pending.add(2);
    core.emit('landed', landedEvent(2, receipt(100 / 30, 100)));
    await Promise.resolve();
    expect(r.answers).toEqual([{ kind: 'interrupted', reason: 'superseded' }]);
    expect(core.live()).toBe(0);
  });

  it('its own landing answers with its receipt even while a later move waits; a duplicate delivery changes nothing', async () => {
    const core = new FakeCore();
    const r = run(core);
    const own = receipt(40 / 30, 40);
    core.emit('landed', landedEvent(1, own, false));
    core.emit('landed', landedEvent(1, own, false));
    core.emit('landed', landedEvent(2, receipt(41 / 30, 41)));
    await r.done;
    expect(r.answers).toEqual([{ kind: 'landed', frame: 40, receipt: own }]);
    expect(core.live()).toBe(0);
  });

  it('a request landed inline, before requestFrame returned, answers at once with no listener left', async () => {
    const core = new FakeCore();
    const own = receipt(40 / 30, 40);
    core.next = () => {
      core.emit('landed', landedEvent(1, own));
      return { kind: 'landed', frame: 40, receipt: own };
    };
    const r = run(core);
    await r.done;
    expect(r.answers).toEqual([{ kind: 'landed', frame: 40, receipt: own }]);
    expect(core.live()).toBe(0);
  });

  it('a state change without a redraw keeps waiting while its request is still on its way', async () => {
    const core = new FakeCore();
    const r = run(core);
    core.emit('state', {} as Events['state']);
    await Promise.resolve();
    expect(r.answers).toEqual([]);
    core.pending.clear();
    core.emit('state', {} as Events['state']);
    await r.done;
    expect(r.answers).toEqual([{ kind: 'interrupted', reason: 'superseded' }]);
  });

  it('waits while playing and asks again once the tile runs paused', async () => {
    const core = new FakeCore();
    const asks: number[] = [];
    let playing = true;
    core.next = (frame) => {
      asks.push(frame);
      return playing ? { kind: 'waiting' } : { kind: 'landed', frame, receipt: receipt(frame / 30, frame) };
    };
    const r = run(core);
    playing = false;
    core.emit('state', {} as Events['state']);
    await r.done;
    expect(asks).toEqual([40, 40]);
    expect(r.answers.map((a) => a.kind)).toEqual(['landed']);
  });

  it.each([
    ['dropped', (core: FakeCore) => core.emit('dropped', { id: 'A' })],
    ['aborted', (_core: FakeCore, ac: AbortController) => ac.abort()],
  ] as const)('%s while it waits: one interruption, no listener left', async (reason, cut) => {
    const core = new FakeCore();
    const ac = new AbortController();
    const r = run(core, ac.signal);
    cut(core, ac);
    core.emit('landed', landedEvent(1, receipt(40 / 30, 40)));
    await r.done;
    expect(r.answers).toEqual([{ kind: 'interrupted', reason }]);
    expect(core.live()).toBe(0);
  });

  it('no live tile: dropped at once', async () => {
    const core = new FakeCore();
    core.next = () => null;
    expect(await landFrame(core, 'A', 40, new AbortController().signal)).toEqual({
      kind: 'interrupted',
      reason: 'dropped',
    });
    expect(core.live()).toBe(0);
  });
});
