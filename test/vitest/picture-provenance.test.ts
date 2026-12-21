/// <reference lib="dom" />
// One committed-picture boundary (media/ui/PictureProvenance.ts) for frame capture, the pixel inspector and the
// scopes: every read is stamped with (clip, sink lifetime, revision) and a late answer never lands on a replacement
// clip or a newer picture, even when both sit at frame 0 / revision 1.
import { createRequire } from 'node:module';
import { signal } from '@preact/signals-core';
import { describe, expect, it, vi } from 'vitest';
import { NullVideoSink, type PresentationMeta } from '../../media/engine/video-sink';
import { nextSinkLifetime } from '../../media/playback/decoder-port';
import { committedOf } from '../../media/page/ExactFrames';
import { InspectionSurface, type ExactPicture, type ProbePlayer } from '../../media/page/InspectionSurface';
import type { ClipId, ExportFrameAnswer, IPageFiles, PageEvent } from '../../media/session/contracts';
import type { InspectionControls, InspectionView } from '../../media/session/HostPorts';
import { FIRST_PICTURE_WAIT_MS, FrameCapture, STALE_GRAB, type Picture } from '../../media/ui/FrameCapture';
import {
  type CommittedPicture,
  displayToSource,
  type PictureKind,
  type PictureProvenance,
  PictureReads,
  provenanceOf,
} from '../../media/ui/PictureProvenance';
import type { Yuv } from '../../media/ui/PixelProbe';

const META: PresentationMeta = {
  pts: 0,
  srcPts: 0,
  sourceTime: 0,
  frame: 0,
  width: 1920,
  height: 1080,
  sourceWidth: 1920,
  sourceHeight: 1080,
  rotation: 0,
  quality: 'full',
  gen: 1,
};

function deferred<T>(): { promise: Promise<T>; resolve(v: T): void } {
  let resolve: (v: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** One clip slot whose decoder can be replaced: each decoder draws through its own sink. */
class Slot {
  sink = new NullVideoSink();
  present(meta: Partial<PresentationMeta> = {}): void {
    this.sink.presentYuv({ width: 2, height: 2 }, { ...META, ...meta });
  }
  replace(): void {
    this.sink.dispose();
    this.sink = new NullVideoSink();
    this.present();
  }
}

describe('sink lifetime', () => {
  it('a recreated sink at revision 1 is never the earlier one; the frame player counts on the same page-wide lifetimes', () => {
    const a = new Slot();
    a.present();
    const frames = nextSinkLifetime();
    const b = new Slot();
    b.present();
    const [ra, rb] = [a.sink.committed(), b.sink.committed()];
    expect([ra?.revision, rb?.revision]).toEqual([1, 1]);
    expect(frames).toBe((ra?.sink ?? 0) + 1);
    expect(rb?.sink).toBe(frames + 1);
    a.sink.dispose();
    expect(a.sink.committed()).toBeNull();
  });

  it('a stamp holds for its picture only: a newer revision or a replacement at frame 0 / revision 1 does not', () => {
    const slot = new Slot();
    slot.present();
    const reads = new PictureReads(() => slot.sink.committed());
    const first = reads.stamp('a', 'display-rgb');
    expect(first && reads.holds(first)).toBe(true);
    slot.replace();
    expect(first && reads.holds(first)).toBe(false);
    expect(first && reads.sameSource(first)).toBe(false);
    const second = reads.stamp('a', 'display-rgb');
    slot.present({ frame: 1 });
    expect(second && reads.holds(second)).toBe(false);
    expect(second && reads.sameSource(second)).toBe(true);
  });
});

describe('picture kinds', () => {
  const full: CommittedPicture = { ...META, sink: 1, revision: 1 };
  it('only the host original or full-size, full-quality decoded planes claim the file’s own values', () => {
    expect(provenanceOf('a', full, 'host-original').original).toBe(true);
    expect(provenanceOf('a', full, 'decoded-planes').original).toBe(true);
    expect(provenanceOf('a', full, 'display-rgb').original).toBe(false);
    expect(provenanceOf('a', { ...full, width: 960, height: 540 }, 'decoded-planes').original).toBe(false);
    expect(provenanceOf('a', { ...full, quality: 'quick' }, 'decoded-planes').original).toBe(false);
  });

  it('lossy Live transcode or native planes at the source size never claim the file’s own values', () => {
    const lossy = { ...full, lossy: true };
    expect(provenanceOf('a', lossy, 'decoded-planes').original).toBe(false);
    expect(provenanceOf('a', lossy, 'host-original').original).toBe(true);
    expect(committedOf({ committedPicture: () => full, nativeLossy: true })?.lossy).toBe(true);
    expect(committedOf({ committedPicture: () => full })?.lossy).toBeUndefined();
  });

  it('maps display pixels of a turned picture to the source (GLRenderer’s shader rotation)', () => {
    // A 4x2 source turned 90° clockwise shows 2x4: display top-left is source bottom-left.
    const turned = (x: number, y: number, w: number, h: number, rot: number) =>
      displayToSource(x, y, { width: w, height: h, rot }, { width: 4, height: 2 });
    expect(turned(0, 0, 2, 4, 90)).toEqual([0, 1]);
    expect(turned(1, 0, 2, 4, 90)).toEqual([0, 0]);
    expect(turned(0, 3, 2, 4, 90)).toEqual([3, 1]);
    expect(turned(0, 0, 4, 2, 180)).toEqual([3, 1]);
    expect(turned(0, 0, 2, 4, 270)).toEqual([3, 0]);
    expect(turned(3, 1, 4, 2, 0)).toEqual([3, 1]);
    expect(provenanceOf('a', { ...full, rotation: 45 }, 'display-rgb').rotation).toBe(0);
  });
});

class Files implements IPageFiles {
  readonly saved: number[] = [];
  readonly answers: ExportFrameAnswer[] = [];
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

function capture(
  slot: Slot,
  still: (picture: PictureProvenance) => Promise<Picture | null>,
  signal = new AbortController().signal,
) {
  const files = new Files();
  const toasts: string[] = [];
  let emit: (e: PageEvent) => void = () => {};
  const x = new FrameCapture({
    engine: { still, landFrame: async (_id, k) => ({ kind: 'landed', frame: k, receipt: slot.sink.committed() }) },
    pictures: new PictureReads(() => slot.sink.committed()),
    files,
    clipboard: null,
    events: {
      subscribe: (fn) => {
        emit = fn;
        return () => {};
      },
    },
    signal,
    timers: globalThis,
    // The session's own position: never a capture's frame.
    context: () => ({ clipId: 'a', frame: 77, t: 77 / 25, fps: 25 }),
    tiles: () => ['a'],
    toast: (t) => toasts.push(t),
    pause: () => {},
    range: () => null,
  });
  return { x, files, toasts, emit: (e: PageEvent) => emit(e) };
}

describe('FrameCapture through the boundary', () => {
  it('a snapshot that answers after the clip was replaced at frame 0 / revision 1 saves nothing', async () => {
    const slot = new Slot();
    slot.present();
    const late = deferred<Picture | null>();
    const c = capture(slot, () => late.promise);
    const save = c.x.saveFrame();
    slot.replace();
    late.resolve(new Uint8Array([1]));
    expect(await save).toBe(false);
    expect(c.files.saved).toEqual([]);
    expect(c.toasts).toEqual(['Save cancelled: the frame changed']);
  });

  it('the picture is taken in the turn it is stamped, and saved when it still holds', async () => {
    const slot = new Slot();
    slot.present();
    const taken: number[] = [];
    const c = capture(slot, async () => {
      taken.push(slot.sink.committed()?.revision ?? 0);
      return new Uint8Array([1]);
    });
    const save = c.x.saveFrame();
    expect(taken).toEqual([1]);
    expect(await save).toBe(true);
    expect(c.files.saved).toEqual([0]);
  });

  it('a same-frame sharp still bumping revision mid-grab does not cancel save', async () => {
    const slot = new Slot();
    slot.present({ frame: 12, quality: 'full' });
    const late = deferred<Picture | null>();
    const c = capture(slot, () => late.promise);
    const save = c.x.saveFrame();
    slot.present({ frame: 12, quality: 'sharp' });
    late.resolve(new Uint8Array([1]));
    expect(await save).toBe(true);
    expect(c.toasts).toEqual([]);
  });

  it('Save is made from the one stamped receipt: its still, its source time and its frame, never the session position', async () => {
    const slot = new Slot();
    slot.present({ pts: 10 + 1 / 60, sourceTime: 10, frame: 300, quality: 'quick' });
    const asked: PictureProvenance[] = [];
    const late = deferred<Picture | null>();
    const c = capture(slot, (picture) => {
      asked.push(picture);
      return late.promise;
    });
    const save = c.x.saveFrame();
    slot.present({ pts: 10 + 1 / 60, sourceTime: 10, frame: 300, quality: 'full' });
    late.resolve(new Uint8Array([1]));
    expect(await save).toBe(true);
    expect(asked.map((p) => [p.frame, p.sourceTime, p.provisional, p.revision])).toEqual([[300, 10, true, 1]]);
    expect(c.files.saved).toEqual([300]);
  });

  it('a quick still whose own pixels cannot be had is refused, and the page says the frame is still loading', async () => {
    const slot = new Slot();
    slot.present({ frame: 300, quality: 'quick' });
    const c = capture(slot, async () => null);
    expect(await c.x.saveFrame()).toBe(false);
    expect(c.files.saved).toEqual([]);
    expect(c.toasts).toEqual(['Save cancelled: the frame is still loading']);
  });

  it('a still refused because another picture replaced the stamped one says the frame changed', async () => {
    const slot = new Slot();
    slot.present({ frame: 300, pts: 10 });
    const late = deferred<Picture | null>();
    const c = capture(slot, () => late.promise);
    const save = c.x.saveFrame();
    slot.present({ frame: 301, pts: 10 + 1 / 30 });
    late.resolve(null);
    expect(await save).toBe(false);
    expect(c.toasts).toEqual(['Save cancelled: the frame changed']);
  });

  it('Save pressed just before the first picture waits for it and saves that picture', async () => {
    vi.useFakeTimers();
    try {
      const slot = new Slot();
      const asked: PictureProvenance[] = [];
      const c = capture(slot, async (picture) => {
        asked.push(picture);
        return new Uint8Array([1]);
      });
      const save = c.x.saveFrame();
      await vi.advanceTimersByTimeAsync(100);
      expect(asked).toEqual([]);
      slot.present({ frame: 0 });
      await vi.advanceTimersByTimeAsync(50);
      expect(await save).toBe(true);
      expect([asked.length, c.files.saved, c.toasts]).toEqual([1, [0], []]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('no picture ever shows: after the wait nothing is asked for or saved, and the page says so', async () => {
    vi.useFakeTimers();
    try {
      const slot = new Slot();
      let asked = 0;
      const c = capture(slot, async () => {
        asked++;
        return new Uint8Array([1]);
      });
      const save = c.x.saveFrame();
      await vi.advanceTimersByTimeAsync(FIRST_PICTURE_WAIT_MS - 100);
      expect(c.toasts).toEqual([]);
      await vi.advanceTimersByTimeAsync(200);
      expect(await save).toBe(false);
      expect([asked, c.files.saved]).toEqual([0, []]);
      expect(c.toasts).toEqual(['Save cancelled: no frame to save yet']);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the page closes while Save waits for the first picture: the wait ends and leaves no timer', async () => {
    vi.useFakeTimers();
    try {
      const slot = new Slot();
      const life = new AbortController();
      const c = capture(slot, async () => new Uint8Array([1]), life.signal);
      const save = c.x.saveFrame();
      await vi.advanceTimersByTimeAsync(100);
      life.abort();
      expect(await save).toBe(false);
      expect([vi.getTimerCount(), c.files.saved, c.toasts]).toEqual([0, [], []]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an export grab whose picture is replaced before its snapshot answers errors instead of sending it', async () => {
    const slot = new Slot();
    slot.present();
    const late = deferred<Picture | null>();
    const asked = deferred<void>();
    const c = capture(slot, () => {
      asked.resolve();
      return late.promise;
    });
    c.emit({ type: 'exportGrab', id: 7, frame: 0, clipId: null });
    await asked.promise;
    slot.replace();
    late.resolve(new Uint8Array([1]));
    await c.x.idle();
    expect(c.files.answers).toEqual([{ id: 7, frame: 0, error: STALE_GRAB }]);
  });
});

const VIEW: InspectionView = {
  scopes: null,
  inspector: 'loupe',
  stats: false,
  xray: false,
  xrayAvailable: true,
  multi: false,
};

function inspection(slot: Slot, player: ProbePlayer, exact: ExactPicture | null = null) {
  const controls: InspectionControls = {
    state: signal(VIEW),
    statsText: signal(''),
    setScopes: () => {},
    setInspector: () => {},
    toggleStats: () => {},
    toggleXray: () => {},
    stepKey: () => {},
    pickAt: () => false,
  };
  const yuvAt = vi.fn((_f: unknown, x: number, y: number): Yuv => ({ y: x * 10 + y, u: 128, v: 128, depth: 8 }));
  const surface = new InspectionSurface({
    controls,
    tools: {
      scopesHost: { useExternal: () => {}, adopt: () => null },
      xrayHost: { useExternal: () => {}, adopt: () => () => {} },
      pixelHost: { useExternal: () => {} },
      exactHost: {
        of: () => exact,
        ctxOf: () => ({ getImageData: () => new ImageDataLike(15, 15) }),
      },
      clockPlayer: () => player,
    },
    pictures: new PictureReads(() => slot.sink.committed()),
    engine: { hasPicture: () => true, pixelAt: () => ({ r: 1, g: 2, b: 3 }) },
    inspect: {
      yuvAt,
      vfSample: (_format, buf) => ({ y: buf[0] ?? 0, u: 128, v: 128, depth: 8 }),
    },
    doc: null,
    canvasOf: () => null,
    clockId: () => 'a',
    win: { getComputedStyle: () => ({ objectFit: 'fill' }) },
  });
  return { surface, yuvAt };
}

class ImageDataLike implements ImageData {
  readonly colorSpace = 'srgb' as const;
  readonly data: Uint8ClampedArray<ArrayBuffer>;
  constructor(
    readonly width: number,
    readonly height: number,
  ) {
    this.data = new Uint8ClampedArray(width * height * 4);
  }
}

/** A WebCodecs frame whose copyTo answers when the test says so. */
function slowFrame() {
  const copied = deferred<unknown>();
  const vf = {
    format: 'I420',
    codedWidth: 4,
    codedHeight: 4,
    allocationSize: () => 6,
    copyTo: (buf: Uint8Array) => {
      buf[0] = 77;
      return copied.promise;
    },
  };
  return { vf, land: () => copied.resolve([]) };
}

describe('the pixel inspector through the boundary', () => {
  it('a YUV copy that lands after a newer picture, or after a replacement at revision 1, answers null', async () => {
    const slot = new Slot();
    slot.present();
    const slow = slowFrame();
    const { surface } = inspection(slot, { cv: { width: 4, height: 4 }, lastShown: { vf: slow.vf } });
    const read = surface.probe(1, 1);
    expect(read?.provenance?.kind).toBe('display-rgb');
    expect(read?.provenance?.original).toBe(false);
    expect(read?.rgb).toEqual([1, 2, 3]);
    slot.present({ frame: 1 });
    slow.land();
    expect(await read?.yuv).toBeNull();

    const again = surface.probe(1, 1);
    slot.replace();
    expect(await again?.yuv).toBeNull();

    const kept = surface.probe(1, 1);
    expect(kept?.planes?.kind).toBe('decoded-planes');
    expect(await kept?.yuv).toEqual({ y: 77, u: 128, v: 128, depth: 8 });
  });

  it('reads YUV through the committed picture’s rotation, and a scaled picture never claims original planes', () => {
    const slot = new Slot();
    slot.present({ rotation: 90, width: 2, height: 1, sourceWidth: 4, sourceHeight: 2 });
    const planes = { width: 4, height: 2 };
    const { surface, yuvAt } = inspection(slot, { cv: { width: 2, height: 4 }, lastShown: { yuv: planes } });
    const read = surface.probe(0, 0);
    expect(read?.rot).toBe(90);
    expect(yuvAt).toHaveBeenCalledWith(planes, 0, 1);
    expect(read?.planes?.original).toBe(false);
  });

  it('a held exact frame is the host original; with no committed picture nothing is read', () => {
    const slot = new Slot();
    slot.present();
    const { surface } = inspection(slot, { cv: { width: 4, height: 4 } }, { w: 4, h: 4 });
    const read = surface.probe(1, 1);
    expect(read?.provenance?.kind).toBe('host-original');
    expect(read?.provenance?.original).toBe(true);
    slot.sink.dispose();
    expect(surface.probe(1, 1)).toBeNull();
  });
});

describe('scopes through the boundary', () => {
  const require = createRequire(import.meta.url);

  /** Any member is a no-op function unless given. */
  const stub = <T extends object>(own: T): T =>
    new Proxy(own, { get: (t, k) => (k in t ? Reflect.get(t, k) : () => undefined) });

  function scopes(slot: Slot) {
    const ctx2d = stub({
      createImageData: (w: number, h: number) => new ImageDataLike(w, h),
      getImageData: (_x: number, _y: number, w: number, h: number) => new ImageDataLike(w, h),
    });
    const canvasOf = () => stub({ width: 64, height: 36, getContext: () => ctx2d });
    vi.stubGlobal('document', stub({ createElement: canvasOf }));
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));
    const gl = stub({ getBufferSubData: (_t: number, _o: number, buf: Uint8Array) => buf.fill(200) });
    const reads = new PictureReads(() => slot.sink.committed());
    const { create } = require('../../media/scopes.js');
    const sc = create({
      canvas: { width: 64, height: 36 },
      view: canvasOf(),
      panel: null,
      log: () => {},
      getPlayer: () => ({
        gl: { gl },
        isPlaying: () => false,
        shownMatrix: () => 709,
        currentFrame: () => 0,
        shownCount: 1,
      }),
      picture: (kind: PictureKind) => reads.stamp('a', kind),
      sameSource: (p: PictureProvenance) => reads.sameSource(p),
    });
    sc.setMode('waveform');
    return sc;
  }

  it('a GPU read that lands after a replacement at revision 1 is dropped', () => {
    const slot = new Slot();
    slot.present();
    const sc = scopes(slot);
    slot.replace();
    sc.tick(1000);
    expect(sc.analysis()).toBeNull();
  });

  it('a GPU read that lands after a newer picture keeps the label of the picture it sampled', () => {
    const slot = new Slot();
    slot.present();
    const sc = scopes(slot);
    const sampled = slot.sink.committed();
    slot.present({ frame: 1 });
    sc.tick(1000);
    expect(sc.analysis()?.picture).toMatchObject({ clip: 'a', sink: sampled?.sink, revision: 1 });
  });
});
