import { describe, expect, it } from 'vitest';
import {
  POSITION_WRITE_MS,
  POSITIONS_KEY,
  PositionStore,
  STAT_WAIT_MS,
  type FileStamp,
} from '../../src/ts/activation/position-store';
import type { HostClock, TimerHandle } from '../../src/ts/platform/clock';
import type { Memento } from '../../src/ts/settings';

type Stored = Record<string, { t: number; d: number; size: number; mtime: number; at: number }>;

class FakeClock implements HostClock {
  private t = 1000;
  private seq = 0;
  private readonly timers = new Map<number, { at: number; fn: () => void; unref: boolean }>();
  now(): number {
    return this.t;
  }
  set(fn: () => void, ms: number, unref = false): TimerHandle {
    const id = ++this.seq;
    this.timers.set(id, { at: this.t + ms, fn, unref });
    return id as unknown as TimerHandle;
  }
  clear(handle: TimerHandle | null | undefined): void {
    if (handle != null) this.timers.delete(handle as unknown as number);
  }
  advance(ms: number): void {
    this.t += ms;
    for (const [id, x] of [...this.timers].sort((a, b) => a[1].at - b[1].at)) {
      if (x.at > this.t || !this.timers.delete(id)) continue;
      x.fn();
    }
  }
  get pending(): number {
    return this.timers.size;
  }
  get allUnref(): boolean {
    return [...this.timers.values()].every((x) => x.unref);
  }
}

class FakeMemento implements Memento {
  readonly values = new Map<string, unknown>();
  writes = 0;
  failNext = false;
  get<T>(key: string): T | undefined {
    return this.values.get(key) as T | undefined;
  }
  update(key: string, value: unknown): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      return Promise.reject(new Error('storage closed'));
    }
    this.writes++;
    this.values.set(key, value);
    return Promise.resolve();
  }
  stored(): Stored {
    return (this.values.get(POSITIONS_KEY) ?? {}) as Stored;
  }
}

interface Harness {
  store: PositionStore;
  clock: FakeClock;
  state: FakeMemento;
  logs: string[];
  files: Map<string, FileStamp>;
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
};

function harness(stat?: (file: string) => Promise<FileStamp>): Harness {
  const clock = new FakeClock();
  const state = new FakeMemento();
  const logs: string[] = [];
  const files = new Map<string, FileStamp>([
    ['/v/a.mp4', { size: 10, mtimeMs: 5 }],
    ['/v/b.mp4', { size: 20, mtimeMs: 6 }],
  ]);
  const store = new PositionStore({
    state,
    clock,
    log: (m) => logs.push(m),
    stat:
      stat ??
      (async (file) => {
        const st = files.get(file);
        if (!st) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return st;
      }),
  });
  return { store, clock, state, logs, files };
}

describe('PositionStore', () => {
  it('batches saves of several files into one debounced write', async () => {
    const h = harness();
    await h.store.save('/v/a.mp4', { t: 12, d: 60 });
    await h.store.save('/v/b.mp4', { t: 30, d: 90 });
    await h.store.save('/v/a.mp4', { t: 14, d: 60 });
    expect(h.state.writes).toBe(0);
    expect(h.clock.pending).toBe(1);
    expect(h.clock.allUnref).toBe(true);
    h.clock.advance(POSITION_WRITE_MS);
    await settle();
    expect(h.state.writes).toBe(1);
    expect(h.clock.pending).toBe(0);
    expect(h.state.stored()).toEqual({
      '/v/a.mp4': { t: 14, d: 60, size: 10, mtime: 5, at: 1000 },
      '/v/b.mp4': { t: 30, d: 90, size: 20, mtime: 6, at: 1000 },
    });
  });

  it('resumes from a pending save before it is written, and only for the same file contents', async () => {
    const h = harness();
    await h.store.save('/v/a.mp4', { t: 12, d: 60 });
    expect(await h.store.resumeAt('/v/a.mp4')).toEqual({ t: 12, d: 60 });
    h.clock.advance(POSITION_WRITE_MS);
    await settle();
    expect(await h.store.resumeAt('/v/a.mp4')).toEqual({ t: 12, d: 60 });
    h.files.set('/v/a.mp4', { size: 10, mtimeMs: 7 });
    expect(await h.store.resumeAt('/v/a.mp4')).toBeNull();
    expect(await h.store.resumeAt('/v/b.mp4')).toBeNull();
    expect(await h.store.resumeAt('')).toBeNull();
  });

  it('does not resume near the start or the end', async () => {
    const h = harness();
    await h.store.save('/v/a.mp4', { t: 4, d: 60 });
    expect(await h.store.resumeAt('/v/a.mp4')).toBeNull();
    await h.store.save('/v/a.mp4', { t: 56, d: 60 });
    expect(await h.store.resumeAt('/v/a.mp4')).toBeNull();
  });

  it('keeps the newest position when an older stat answers last', async () => {
    const answers: Array<() => void> = [];
    const h = harness(
      (file) =>
        new Promise<FileStamp>((resolve) => {
          answers.push(() => resolve({ size: file.length, mtimeMs: 1 }));
        }),
    );
    const first = h.store.save('/v/a.mp4', { t: 10, d: 60 });
    const second = h.store.save('/v/a.mp4', { t: 20, d: 60 });
    answers[1]?.();
    await second;
    answers[0]?.();
    await first;
    await h.store.dispose();
    expect(h.state.stored()['/v/a.mp4']?.t).toBe(20);
  });

  it('skips files it cannot stat and positions without a time', async () => {
    const h = harness();
    await h.store.save('/v/gone.mp4', { t: 10, d: 60 });
    await h.store.save('/v/a.mp4', { t: Number.NaN, d: 60 });
    await h.store.save('', { t: 10, d: 60 });
    expect(h.clock.pending).toBe(0);
    await h.store.dispose();
    expect(h.state.writes).toBe(0);
  });

  it('writes pending and in-flight saves on dispose, leaves no timer, and writes later saves at once', async () => {
    const h = harness();
    await h.store.save('/v/a.mp4', { t: 12, d: 60 });
    const late = h.store.save('/v/b.mp4', { t: 30, d: 90 });
    expect(h.clock.pending).toBe(1);
    await h.store.dispose();
    await late;
    expect(h.clock.pending).toBe(0);
    expect(h.state.writes).toBe(1);
    expect(Object.keys(h.state.stored()).sort()).toEqual(['/v/a.mp4', '/v/b.mp4']);
    await h.store.save('/v/a.mp4', { t: 20, d: 60 });
    await settle();
    expect(h.clock.pending).toBe(0);
    expect(h.state.writes).toBe(2);
    expect(h.state.stored()['/v/a.mp4']?.t).toBe(20);
  });

  it('keeps the 200 most recent files', async () => {
    const h = harness(async () => ({ size: 1, mtimeMs: 1 }));
    const old: Stored = {};
    for (let i = 0; i < 200; i++) old[`/old/${i}.mp4`] = { t: 10, d: 60, size: 1, mtime: 1, at: i };
    h.state.values.set(POSITIONS_KEY, old);
    await h.store.save('/v/new.mp4', { t: 10, d: 60 });
    await h.store.flush();
    const kept = Object.keys(h.state.stored());
    expect(kept).toHaveLength(200);
    expect(kept).toContain('/v/new.mp4');
    expect(kept).not.toContain('/old/0.mp4');
  });

  it('does not let a stat that never answers hold up dispose', async () => {
    const files = new Map<string, FileStamp>([['/v/a.mp4', { size: 10, mtimeMs: 5 }]]);
    const h = harness((file) => {
      const st = files.get(file);
      return st ? Promise.resolve(st) : new Promise<FileStamp>(() => {});
    });
    await h.store.save('/v/a.mp4', { t: 12, d: 60 });
    void h.store.save('/net/dead.mp4', { t: 30, d: 60 });
    let done = false;
    const disposed = h.store.dispose().then(() => {
      done = true;
    });
    await settle();
    h.clock.advance(STAT_WAIT_MS - 1);
    await settle();
    expect(done).toBe(false);
    h.clock.advance(1);
    await disposed;
    expect(Object.keys(h.state.stored())).toEqual(['/v/a.mp4']);
    expect(h.logs).toEqual([
      `playback positions: a file did not answer within ${STAT_WAIT_MS} ms; its position is not stored`,
    ]);
    expect(h.clock.pending).toBe(0);
  });

  it('logs a failed write instead of throwing', async () => {
    const h = harness();
    h.state.failNext = true;
    await h.store.save('/v/a.mp4', { t: 12, d: 60 });
    await h.store.flush();
    expect(h.logs).toEqual(['cannot store playback positions: storage closed']);
  });
});
