import type { HostContext } from './host-context';
import type { ShellAnswer } from './login-shell';
import { FileTrust, UsualFolders, dirOf, type Env, type LocatorFs, type Place, type ToolPair } from './ffmpeg-places';

export type ToolSource = 'setting' | 'downloaded' | 'PATH' | 'found';

export interface CheckedTools {
  readonly ffmpeg: string;
  readonly ffprobe: string;
  readonly version: string;
  readonly cached?: boolean;
}

export type Located<T extends CheckedTools> = T & { readonly source: ToolSource; readonly foundIn?: string };

export interface BrokenChoice {
  readonly source: 'setting' | 'downloaded';
  readonly ffmpeg: string;
}

export type LocatorState<T extends CheckedTools> =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'searching' }
  | { readonly kind: 'found'; readonly tools: Located<T> }
  | { readonly kind: 'missing'; readonly broken?: BrokenChoice };

export interface LocatorChange<T extends CheckedTools> {
  readonly previous: LocatorState<T>;
  readonly current: LocatorState<T>;
}

export interface Disposable {
  dispose(): void;
}

export interface PairMemory {
  get(): unknown;
  set(pair: ToolPair | undefined): PromiseLike<void>;
}

export interface ShellLookup {
  find(signal: AbortSignal): Promise<ShellAnswer>;
}

export interface LocatorDeps<T extends CheckedTools> {
  readonly host: () => HostContext;
  /** Read at each search: VPE_FFMPEG_SEARCH and the folders' variables may change between searches. */
  readonly env: Env;
  readonly fs: LocatorFs;
  readonly uid: number | undefined;
  /** Runs `-version` on the pair ('' = on PATH; an empty ffprobe = beside ffmpeg); null when it does not run. */
  check(ffmpeg: string, ffprobe: string): Promise<T | null>;
  setting(): string;
  managed(): ToolPair | null;
  readonly memory: PairMemory;
  readonly loginShell: ShellLookup;
  log(line: string): void;
}

const UNKNOWN = { kind: 'unknown' } as const;

export function describeTools(t: Located<CheckedTools>): string {
  return `${t.version.replace(/ Copyright.*/, '')} [${t.foundIn ? `found: ${t.foundIn}` : t.source}]`;
}

function asPair(value: unknown): ToolPair | null {
  if (!value || typeof value !== 'object') return null;
  const { ffmpeg, ffprobe } = value as Record<string, unknown>;
  return typeof ffmpeg === 'string' && typeof ffprobe === 'string' && ffmpeg && ffprobe ? { ffmpeg, ffprobe } : null;
}

const samePair = (a: ToolPair | null, b: ToolPair | null): boolean =>
  a === b || (!!a && !!b && a.ffmpeg === b.ffmpeg && a.ffprobe === b.ffprobe);

export class FfmpegLocator<T extends CheckedTools> implements Disposable {
  private current: LocatorState<T> = UNKNOWN;
  private pending: Promise<Located<T> | null> | undefined;
  private generation = 0;
  private background: { readonly abort: AbortController; readonly done: Promise<void> } | undefined;
  private readonly listeners = new Set<(change: LocatorChange<T>) => void>();
  private readonly trust: FileTrust;
  private disposed = false;

  constructor(private readonly deps: LocatorDeps<T>) {
    this.trust = new FileTrust(deps.fs, deps.host().platform, deps.uid);
  }

  get state(): LocatorState<T> {
    return this.current;
  }

  /** Never waits for the login shell: that lookup runs afterwards, in the background. */
  tools(): Promise<Located<T> | null> {
    if (this.disposed) return Promise.resolve(null);
    this.pending ??= this.resolve(this.generation);
    return this.pending;
  }

  /** Also waits for the login shell: for questions such as "offer a download?" that are wrong while it still looks. */
  async settled(): Promise<Located<T> | null> {
    for (;;) {
      const generation = this.generation;
      await this.tools();
      await this.background?.done;
      if (this.disposed) return null;
      if (generation === this.generation) return this.current.kind === 'found' ? this.current.tools : null;
    }
  }

  refresh(): void {
    if (this.disposed) return;
    this.generation++;
    this.background?.abort.abort();
    this.background = undefined;
    this.pending = undefined;
    this.setState(UNKNOWN);
  }

  onDidChange(listener: (change: LocatorChange<T>) => void): Disposable {
    this.listeners.add(listener);
    return { dispose: () => { this.listeners.delete(listener); } };
  }

  /** Not run automatically: another local user could have put it there. */
  async offered(): Promise<Place | null> {
    if (!this.searchOn()) return null;
    for (const p of (await this.usualPlaces()).filter((x) => !x.auto)) {
      if ((await this.trust.exists(p.ffmpeg)) && (await this.trust.exists(p.ffprobe))) return p;
    }
    return null;
  }

  dispose(): void {
    this.disposed = true;
    this.generation++;
    this.background?.abort.abort();
    this.background = undefined;
    this.pending = undefined;
    this.listeners.clear();
  }

  private usualPlaces(): Promise<Place[]> {
    return new UsualFolders(this.deps.host().platform, this.deps.env, this.deps.fs).places();
  }

  private searchOn(): boolean {
    return this.deps.env['VPE_FFMPEG_SEARCH'] !== 'off';
  }

  private async resolve(generation: number): Promise<Located<T> | null> {
    this.setState({ kind: 'searching' });
    let state: LocatorState<T>;
    try {
      state = await this.search(generation);
    } catch (error) {
      this.deps.log(`native ffmpeg: search failed: ${error instanceof Error ? error.message : String(error)}`);
      state = { kind: 'missing' };
    }
    if (generation !== this.generation) return state.kind === 'found' ? state.tools : null;
    this.logState(state);
    this.setState(state);
    if (state.kind === 'missing' && !state.broken) this.lookInLoginShell(generation);
    return state.kind === 'found' ? state.tools : null;
  }

  private async search(generation: number): Promise<LocatorState<T>> {
    const setting = this.deps.setting();
    if (setting) return this.explicit('setting', { ffmpeg: setting, ffprobe: '' });
    const managed = this.deps.managed();
    if (managed) return this.explicit('downloaded', managed);
    const onPath = await this.deps.check('', '');
    if (onPath) return this.found(onPath, 'PATH');
    if (!this.searchOn()) return { kind: 'missing' };
    const stored = this.deps.memory.get();
    const remembered = asPair(stored);
    const hit = await this.searchFolders(remembered);
    const changed = hit ? !samePair(hit.pair, remembered) : stored !== undefined;
    if (changed && generation === this.generation) await this.remember(hit?.pair);
    return hit ? this.found(hit.tools, 'found', dirOf(hit.pair.ffmpeg)) : { kind: 'missing' };
  }

  private async explicit(source: BrokenChoice['source'], pair: ToolPair): Promise<LocatorState<T>> {
    const t = await this.deps.check(pair.ffmpeg, pair.ffprobe);
    return t ? this.found(t, source) : { kind: 'missing', broken: { source, ffmpeg: pair.ffmpeg } };
  }

  private async searchFolders(remembered: ToolPair | null): Promise<{ pair: ToolPair; tools: T } | null> {
    if (remembered && (await this.trust.adoptablePair(remembered))) {
      const t = await this.deps.check(remembered.ffmpeg, remembered.ffprobe);
      if (t) return { pair: remembered, tools: t };
    }
    const places = (await this.usualPlaces()).filter((p) => p.auto && !samePair(p, remembered));
    const usable = await Promise.all(places.map((p) => this.trust.adoptablePair(p)));
    for (const [i, p] of places.entries()) {
      if (!usable[i]) continue;
      const t = await this.deps.check(p.ffmpeg, p.ffprobe);
      if (t) return { pair: { ffmpeg: p.ffmpeg, ffprobe: p.ffprobe }, tools: t };
    }
    return null;
  }

  private lookInLoginShell(generation: number): void {
    if (this.deps.host().kind === 'local' || !this.searchOn()) return;
    const abort = new AbortController();
    const stopped = new Promise<void>((resolve) => { abort.signal.addEventListener('abort', () => resolve(), { once: true }); });
    const work = this.loginShellHit(abort.signal).then(async (hit) => {
      if (!hit || abort.signal.aborted || generation !== this.generation) return;
      await this.remember({ ffmpeg: hit.ffmpeg, ffprobe: hit.ffprobe });
      if (abort.signal.aborted || generation !== this.generation) return;
      const state = this.found(hit, 'found', dirOf(hit.ffmpeg));
      this.pending = Promise.resolve(state.tools);
      this.deps.log(`native ffmpeg: ${describeTools(state.tools)} ${hit.ffmpeg} (login shell PATH)`);
      this.setState(state);
    });
    const done = Promise.race([work, stopped])
      .catch((error: unknown) => { this.deps.log(`native ffmpeg: login shell lookup failed: ${String(error)}`); })
      .finally(() => { if (this.background?.abort === abort) this.background = undefined; });
    this.background = { abort, done };
  }

  private async loginShellHit(signal: AbortSignal): Promise<T | null> {
    try {
      const answer = await this.deps.loginShell.find(signal);
      if (signal.aborted) return null;
      if (answer.kind === 'none') {
        this.deps.log(`native ffmpeg: login shell: ${answer.reason}`);
        return null;
      }
      const { pair } = answer;
      if (!(await this.trust.adoptablePair(pair))) {
        this.deps.log(`native ffmpeg: login shell: ${pair.ffmpeg} is in a folder other users can change; not used`);
        return null;
      }
      const tools = await this.deps.check(pair.ffmpeg, pair.ffprobe);
      if (!tools) this.deps.log(`native ffmpeg: login shell: ${pair.ffmpeg} does not run`);
      return tools;
    } catch (error) {
      this.deps.log(`native ffmpeg: login shell lookup failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  private async remember(pair: ToolPair | undefined): Promise<void> {
    try {
      await this.deps.memory.set(pair);
    } catch (error) {
      this.deps.log(`native ffmpeg: could not store the found pair: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private found(t: T, source: ToolSource, foundIn?: string): { kind: 'found'; tools: Located<T> } {
    return { kind: 'found', tools: { ...t, source, ...(foundIn ? { foundIn } : {}) } };
  }

  private logState(state: LocatorState<T>): void {
    if (state.kind === 'found') {
      const t = state.tools;
      this.deps.log(`native ffmpeg: ${describeTools(t)} ${t.ffmpeg}${t.cached ? ' (checked before)' : ''}`);
    } else if (state.kind === 'missing' && state.broken) {
      const what = state.broken.source === 'setting' ? 'the videoPreviewEnhanced.ffmpegPath setting' : 'the downloaded build';
      this.deps.log(`native ffmpeg: ${what} (${state.broken.ffmpeg}) does not run; not looking elsewhere`);
    } else {
      this.deps.log('native ffmpeg: not found (optional)');
    }
  }

  private setState(next: LocatorState<T>): void {
    const previous = this.current;
    if (previous === next || (previous.kind === 'unknown' && next.kind === 'unknown')) return;
    this.current = next;
    for (const listener of [...this.listeners]) {
      try {
        listener({ previous, current: next });
      } catch (error) {
        this.deps.log(`native ffmpeg: a listener failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}
