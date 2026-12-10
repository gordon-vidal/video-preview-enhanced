import * as fs from 'node:fs';
import { systemClock, type HostClock, type TimerHandle } from '../platform/clock';
import type { Memento } from '../settings';
import type { SavedPos } from '../unified-session';
import { fireAndLog } from '../best-effort';
import { messageOf } from './errors';

export const POSITIONS_KEY = 'videoPreviewEnhanced.positions';
export const POSITION_WRITE_MS = 1000;
// A stat on a dead network share can hang for minutes; deactivate must not wait on it.
export const STAT_WAIT_MS = 2000;
const MAX_FILES = 200;

interface StoredPos {
  readonly t: number;
  readonly d: number;
  readonly size: number;
  readonly mtime: number;
  readonly at: number;
}

export interface FileStamp {
  readonly size: number;
  readonly mtimeMs: number;
}

export interface PositionStoreDeps {
  readonly state: Memento;
  readonly log: (msg: string) => void;
  readonly stat?: ((file: string) => Promise<FileStamp>) | undefined;
  readonly clock?: HostClock | undefined;
}

/** Resume positions per file in globalState: files are stat'ed asynchronously, writes batched and flushed on dispose. */
export class PositionStore {
  private readonly pending = new Map<string, StoredPos>();
  private readonly latest = new Map<string, number>();
  private readonly inflight = new Set<Promise<void>>();
  private readonly state: Memento;
  private readonly log: (msg: string) => void;
  private readonly stat: (file: string) => Promise<FileStamp>;
  private readonly clock: HostClock;
  private timer: TimerHandle | null = null;
  private seq = 0;
  private disposed = false;

  constructor(deps: PositionStoreDeps) {
    this.state = deps.state;
    this.log = deps.log;
    this.stat = deps.stat ?? ((file) => fs.promises.stat(file));
    this.clock = deps.clock ?? systemClock;
  }

  async resumeAt(file: string): Promise<SavedPos | null> {
    if (!file) return null;
    const e = this.pending.get(file) ?? this.stored()[file];
    if (!e) return null;
    let st: FileStamp;
    try {
      st = await this.stat(file);
    } catch {
      return null;
    }
    if (e.size !== st.size || e.mtime !== st.mtimeMs) return null;
    return e.t > 5 && e.d - e.t > 5 ? { t: e.t, d: e.d } : null;
  }

  save(file: string, pos: SavedPos): Promise<void> {
    if (!file || !(pos.t >= 0)) return Promise.resolve();
    const n = ++this.seq;
    const at = this.clock.now();
    this.latest.set(file, n);
    // A slower stat of an older save must not overwrite a newer position.
    const done: Promise<void> = this.stat(file)
      .then(
        (st) => {
          if (this.latest.get(file) !== n) return;
          this.pending.set(file, { t: pos.t, d: pos.d, size: st.size, mtime: st.mtimeMs, at });
          this.schedule();
        },
        () => {},
      )
      .finally(() => {
        if (this.latest.get(file) === n) this.latest.delete(file);
        this.inflight.delete(done);
      });
    this.inflight.add(done);
    return done;
  }

  async flush(): Promise<void> {
    this.cancelTimer();
    if (this.inflight.size && !(await this.statsDone()))
      this.log(`playback positions: a file did not answer within ${STAT_WAIT_MS} ms; its position is not stored`);
    this.cancelTimer();
    if (!this.pending.size) return;
    const all: Record<string, StoredPos> = { ...this.stored() };
    for (const [file, e] of this.pending) all[file] = e;
    this.pending.clear();
    const keys = Object.keys(all).sort((x, y) => (all[y]?.at ?? 0) - (all[x]?.at ?? 0));
    for (const k of keys.slice(MAX_FILES)) delete all[k];
    try {
      await this.state.update(POSITIONS_KEY, all);
    } catch (e) {
      this.log(`cannot store playback positions: ${messageOf(e)}`);
    }
  }

  /** Writes what is pending; later saves write at once, so nothing waits on a timer after the activation ends. */
  dispose(): Promise<void> {
    this.disposed = true;
    return this.flush();
  }

  /** False when saves are still waiting on their stat after STAT_WAIT_MS. */
  private async statsDone(): Promise<boolean> {
    let timer: TimerHandle | undefined;
    const late = new Promise<false>((resolve) => {
      timer = this.clock.set(() => resolve(false), STAT_WAIT_MS, true);
    });
    try {
      while (this.inflight.size) {
        const snap = [...this.inflight];
        if (!(await Promise.race([Promise.all(snap).then(() => true as const), late]))) {
          for (const p of snap) this.inflight.delete(p);
          return false;
        }
      }
      return true;
    } finally {
      this.clock.clear(timer);
    }
  }

  private stored(): Readonly<Record<string, StoredPos>> {
    return this.state.get<Readonly<Record<string, StoredPos>>>(POSITIONS_KEY) || {};
  }

  private schedule(): void {
    if (this.disposed) {
      fireAndLog(this.flush(), 'flush playback positions', this.log);
      return;
    }
    if (this.timer) return;
    this.timer = this.clock.set(
      () => {
        this.timer = null;
        fireAndLog(this.flush(), 'flush playback positions', this.log);
      },
      POSITION_WRITE_MS,
      true,
    );
  }

  private cancelTimer(): void {
    this.clock.clear(this.timer);
    this.timer = null;
  }
}
