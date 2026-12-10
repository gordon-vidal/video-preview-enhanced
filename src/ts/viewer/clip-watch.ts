// Reloads a file clip when the file on disk is rewritten (debounced; only a changed mtime counts).
import * as nodeFs from 'node:fs';
import type { TimerHandle } from '../platform/clock';
import { isFileClip } from './clip-prepare';
import type { ViewerClip } from './ports';
import type { ViewerCore } from './viewer-core';
import { messageOf } from '../activation/errors';

const WATCH_DELAY_MS = 800;

export class ClipWatch {
  private readonly watchers = new Map<string, { close(): void }>();
  private readonly stamps = new Map<string, number>();
  private readonly timers = new Map<string, TimerHandle>();

  /** `reload(id, why)`: prepares the clip again and swaps it in. */
  constructor(
    private readonly core: ViewerCore,
    private readonly reload: (id: string, why: string) => Promise<unknown>,
  ) {}

  ids(): string[] {
    return [...this.watchers.keys()];
  }

  watch(c: ViewerClip): void {
    const { core } = this;
    const watchFile = core.deps.watchFile;
    if (!watchFile || this.watchers.has(c.id) || !isFileClip(c)) return;
    const file = c.fsPath;
    // The mtime the clip was read at: a stat from here could already see a rewrite that comes right after opening.
    if (typeof c.mtime === 'number' && Number.isFinite(c.mtime) && !this.stamps.has(file))
      this.stamps.set(file, c.mtime);
    else
      nodeFs.promises.stat(file).then(
        (st) => {
          if (!this.stamps.has(file)) this.stamps.set(file, st.mtimeMs);
        },
        () => {},
      );
    const delay = core.deps.watchDelayMs !== undefined ? core.deps.watchDelayMs : WATCH_DELAY_MS;
    try {
      const w = watchFile(
        file,
        () => {
          if (core.disposed || !core.session.clipOf(c.id)) return;
          core.clock.clear(this.timers.get(c.id));
          this.timers.set(
            c.id,
            core.clock.set(() => {
              this.timers.delete(c.id);
              nodeFs.promises
                .stat(file)
                .then(
                  (st) => {
                    if (core.disposed || !core.session.clipOf(c.id) || st.mtimeMs === this.stamps.get(file))
                      return undefined;
                    this.stamps.set(file, st.mtimeMs);
                    return this.reload(c.id, 'file changed');
                  },
                  () => {},
                )
                .catch((e: unknown) => core.log(`${c.label}: reload failed: ${messageOf(e)}`));
            }, delay),
          );
        },
        (e) => core.log(`${c.label}: cannot watch for changes: ${messageOf(e)}`),
      );
      this.watchers.set(c.id, w);
    } catch (e) {
      core.log(`${c.label}: cannot watch for changes: ${messageOf(e)}`);
    }
  }

  unwatch(id: string): void {
    const w = this.watchers.get(id);
    this.watchers.delete(id);
    this.core.clock.clear(this.timers.get(id));
    this.timers.delete(id);
    if (w) {
      try {
        w.close();
      } catch {
        /* already closed */
      }
    }
  }

  closeAll(): void {
    for (const id of this.ids()) this.unwatch(id);
  }
}
