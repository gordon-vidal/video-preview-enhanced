import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { FALLBACK_FPS } from '../../media/playback/frameRate';

const SRC = readFileSync(fileURLToPath(new URL('../../media/xray.js', import.meta.url)), 'utf8');

type Listener = (...args: unknown[]) => void;

class FakeEl {
  readonly listeners = new Map<string, Listener[]>();
  readonly style: Record<string, string> = {};
  readonly classList = { toggle: () => {}, remove: () => {}, contains: () => false };
  hidden = false;
  textContent = '';
  innerHTML = '';
  title = '';
  width = 0;
  height = 0;
  clientWidth = 400;
  clientHeight = 40;
  offsetWidth = 10;
  contexts = 0;
  addEventListener(type: string, fn: Listener, o?: { signal?: AbortSignal }): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
    o?.signal?.addEventListener('abort', () => list.splice(list.indexOf(fn), 1), { once: true });
  }

  getBoundingClientRect(): { left: number; width: number } {
    return { left: 0, width: this.clientWidth };
  }
  getContext(): unknown {
    this.contexts++;
    return new Proxy({}, { get: (_t, k) => (k === 'canvas' ? this : () => {}), set: () => true });
  }

  fire(type: string, e: unknown = {}): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(e);
  }
  append(): void {}
  remove(): void {}
}

interface Player {
  playing: boolean;
  t: number;
  presented: Set<() => void>;
}

function rig() {
  const frames = new Map<number, () => void>();
  let next = 1;
  let now = 1000;
  const sizeWatchers: Array<{ cb: () => void; on: boolean }> = [];
  const body = new FakeEl();
  const doc = new FakeEl() as FakeEl & { body: FakeEl; createElement(): FakeEl };
  doc.body = body;
  doc.createElement = () => new FakeEl();
  const win = new FakeEl() as FakeEl & { devicePixelRatio: number };
  win.devicePixelRatio = 1;
  const globals: Record<string, unknown> = {
    document: doc,
    window: win,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    MutationObserver: class {
      observe(): void {}
      disconnect(): void {}
    },
    ResizeObserver: class {
      private readonly w: { cb: () => void; on: boolean };
      constructor(cb: () => void) {
        this.w = { cb, on: false };
        sizeWatchers.push(this.w);
      }
      observe(): void {
        this.w.on = true;
      }
      disconnect(): void {
        this.w.on = false;
      }
    },
    requestAnimationFrame: (fn: () => void) => {
      const id = next++;
      frames.set(id, fn);
      return id;
    },
    cancelAnimationFrame: (id: number) => {
      frames.delete(id);
    },
    performance: { now: () => now },
    VpeModes: undefined,
    VpePlayback: { FALLBACK_FPS },
  };
  const createXray = new Function(...Object.keys(globals), `${SRC}\nreturn createXray;`)(...Object.values(globals)) as (
    env: unknown,
  ) => {
    toggle(on?: boolean): void;
    dispose(): void;
  };
  const state: Player = { playing: false, t: 1, presented: new Set() };
  const player = {
    meta: { duration: 10, size: 1e6 },
    fps: 25,
    startT: 0,
    info: null,
    onWorkerRead: () => {},
    currentTime: () => state.t,
    isPlaying: () => state.playing,
    pause: () => {},
    seekTime: () => {},
    onPresented: (fn: () => void) => {
      state.presented.add(fn);
      return () => {
        state.presented.delete(fn);
      };
    },
  };
  const strip = new FakeEl();
  const canvas = new FakeEl();
  const xr = createXray({
    cfg: { engine: {} },
    parts: { hoverTarget: strip, canvas, legend: new FakeEl(), tip: new FakeEl() },
    keys: false,
    getPlayer: () => player,
    fmtTime: String,
    toast: () => {},
    log: () => {},
  });
  /** Runs the animation frames queued now; the ones they queue wait for the next call. */
  const tick = (): number => {
    const due = [...frames.entries()];
    frames.clear();
    now += 16;
    for (const [, fn] of due) fn();
    return due.length;
  };
  const settle = (): number => {
    let n = 0;
    for (let i = 0; i < 40 && frames.size; i++) n += tick();
    return n;
  };
  return {
    xr,
    state,
    strip,
    canvas,
    frames,
    tick,
    settle,
    present: () => {
      for (const fn of state.presented) fn();
    },
    resize: () => {
      for (const w of sizeWatchers) if (w.on) w.cb();
    },
    watching: () => sizeWatchers.some((w) => w.on),
  };
}

describe('Codec X-ray drawing', () => {
  it('draws once when shown and then asks for no more frames while paused', () => {
    const r = rig();
    r.xr.toggle(true);
    const drawn = r.settle();
    expect(drawn).toBeGreaterThan(0);
    expect(drawn).toBeLessThan(40);
    expect(r.frames.size).toBe(0);
    r.xr.dispose();
  });

  it('redraws on a shown picture, a resize and a hover, each once', () => {
    const r = rig();
    r.xr.toggle(true);
    r.settle();
    r.state.t = 3;
    r.present();
    expect(r.frames.size).toBe(1);
    r.settle();
    r.resize();
    expect(r.frames.size).toBe(1);
    r.settle();
    r.strip.fire('mouseleave');
    expect(r.frames.size).toBe(1);
    r.settle();
    expect(r.frames.size).toBe(0);
    r.xr.dispose();
  });

  it('runs frame by frame while playing and goes idle after a pause', () => {
    const r = rig();
    r.xr.toggle(true);
    r.settle();
    r.state.playing = true;
    r.present();
    for (let i = 0; i < 5; i++) expect(r.tick()).toBe(1);
    r.state.playing = false;
    r.settle();
    expect(r.frames.size).toBe(0);
    r.xr.dispose();
  });

  it('asks the canvas for its 2D context once', () => {
    const r = rig();
    r.xr.toggle(true);
    r.settle();
    for (let t = 2; t < 6; t++) {
      r.state.t = t;
      r.present();
      r.settle();
    }
    expect(r.canvas.contexts).toBe(1);
    r.xr.dispose();
  });

  it('hiding and disposing leave no frame, picture or size listener behind', () => {
    const r = rig();
    r.xr.toggle(true);
    r.present();
    r.xr.toggle(false);
    expect(r.frames.size).toBe(0);
    expect(r.state.presented.size).toBe(0);
    r.xr.toggle(true);
    r.present();
    r.xr.dispose();
    expect(r.frames.size).toBe(0);
    expect(r.state.presented.size).toBe(0);
    expect(r.watching()).toBe(false);
  });
});
