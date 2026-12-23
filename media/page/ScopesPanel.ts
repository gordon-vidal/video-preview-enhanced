import { bestEffort } from '../playback/best-effort';
import type { ScopesHandle } from '../ui/inspectionPort';
import type { PictureBoundary, PictureKind, PictureProvenance } from '../ui/PictureProvenance';
import type { PageDecoder } from './types';

/** media/scopes.js VpeScopes.create(). */
interface Scopes {
  setMode(name: string | null): void;
  tick?(now: number): void;
  mode?(): unknown;
  analysis?(): unknown;
  perf?(): unknown;
  dispose(): void;
}

interface ScopesModule {
  create(env: { readonly [name: string]: unknown }): Scopes;
}

export interface ScopesPanelDeps {
  readonly doc: Document;
  readonly pictures: PictureBoundary;
  widget(name: string): unknown;
  clockId(): string | null;
  clockPlayer(): PageDecoder | null;
  realCanvas(): HTMLCanvasElement | null;
  exactOf(p: PageDecoder | null): unknown;
  log(line: string): void;
  disposed(): boolean;
  scheduleTick(): void;
}

/** The scopes: one instance over the clock tile's canvas, or the one the Svelte player draws into its own card. */
export class ScopesPanel {
  private inst: Scopes | null = null;
  private instCanvas: HTMLCanvasElement | null = null;
  private want: string | null = null;
  /** The Svelte player draws the scopes into its own card and ticks them: only its instance counts then. */
  private external = false;
  private adopted: Scopes | null = null;

  constructor(private readonly deps: ScopesPanelDeps) {}

  readonly setMode = (name: string | null): void => {
    this.want = name || null;
    const sc = this.want ? this.ensure() : this.current();
    sc?.setMode(this.want);
    this.deps.scheduleTick();
  };

  readonly tick = (now: number): void => {
    if (!this.want || this.external) return;
    this.tickOne(this.ensure(), now);
  };

  readonly active = (): boolean => !!this.want;
  readonly mode = (): unknown => (this.want ? this.read('mode') : null);
  readonly analysis = (): unknown => this.read('analysis');
  readonly perf = (): unknown => this.read('perf');

  readonly useExternal = (): void => {
    if (this.external) return;
    this.external = true;
    this.drop();
  };

  /** Scopes over `source` drawn into `view`, in the wanted mode; null without media/scopes.js. */
  readonly adopt = (view: HTMLCanvasElement, source: HTMLCanvasElement): ScopesHandle | null => {
    const VS = this.module();
    if (!VS || this.deps.disposed()) return null;
    const playerOf = () => {
      const p = this.deps.clockPlayer();
      return p && (p.cv || p.canvas) === source ? p : null;
    };
    let sc: Scopes;
    try {
      sc = VS.create({
        canvas: source,
        view,
        panel: null,
        getPlayer: playerOf,
        getExact: () => this.deps.exactOf(playerOf()),
        log: (line: string) => this.deps.log(line),
        ...this.stamps(),
      });
    } catch (err) {
      this.report('scopes', err);
      return null;
    }
    this.adopted = sc;
    if (this.want) sc.setMode(this.want);
    return {
      tick: (now) => {
        if (this.adopted === sc && this.want) this.tickOne(sc, now);
      },
      dispose: () => {
        if (this.adopted === sc) this.adopted = null;
        bestEffort(() => sc.dispose());
      },
    };
  };

  readonly dispose = (): void => {
    this.want = null;
    this.drop();
    const { adopted } = this;
    if (!adopted) return;
    bestEffort(() => adopted.dispose());
    this.adopted = null;
  };

  private current(): Scopes | null {
    return this.external ? this.adopted : this.inst;
  }

  private read(member: 'mode' | 'analysis' | 'perf'): unknown {
    try {
      return this.current()?.[member]?.() ?? null;
    } catch {
      return null;
    }
  }

  private module(): ScopesModule | null {
    const VS = this.deps.widget('VpeScopes') as Partial<ScopesModule> | undefined;
    return VS && typeof VS.create === 'function' ? (VS as ScopesModule) : null;
  }

  /** Each sample is stamped with the clock tile's committed picture (media/ui/PictureProvenance.ts). */
  private stamps() {
    const { pictures } = this.deps;
    return {
      picture: (kind: PictureKind) => {
        const id = this.deps.clockId();
        return id === null ? null : pictures.stamp(id, kind);
      },
      sameSource: (pv: PictureProvenance) => pictures.sameSource(pv),
    };
  }

  // media/scopes.js samples one real canvas: rebuild the panel when the clock tile's decoder canvas changes.
  private ensure(): Scopes | null {
    if (this.external) return this.adopted;
    const VS = this.module();
    const cv = this.deps.realCanvas();
    const stage = this.deps.doc.getElementById?.('stage');
    if (!VS || !cv || !stage) return null;
    if (this.inst && this.instCanvas === cv) return this.inst;
    this.drop();
    const same = () => this.deps.realCanvas() === cv;
    try {
      this.inst = VS.create({
        stage,
        canvas: cv,
        getPlayer: () => (same() ? this.deps.clockPlayer() : null),
        getExact: () => (same() ? this.deps.exactOf(this.deps.clockPlayer()) : null),
        ...this.stamps(),
        toast: () => {},
        log: (line: string) => this.deps.log(line),
        returnFocus: () => this.deps.doc.getElementById('play')?.focus?.(),
      });
      this.instCanvas = cv;
      if (this.want) this.inst.setMode(this.want);
    } catch (err) {
      this.report('scopes', err);
      this.inst = null;
    }
    return this.inst;
  }

  private tickOne(sc: Scopes | null, now: number): void {
    try {
      sc?.tick?.(now);
    } catch (err) {
      this.report('scopes tick', err);
    }
  }

  private report(what: string, err: unknown): void {
    this.deps.log(`${what}: ${(err as { message?: unknown } | null)?.message || err}`);
  }

  private drop(): void {
    const { inst } = this;
    if (!inst) return;
    bestEffort(() => inst.setMode(null));
    this.deps.doc.getElementById?.('scopes')?.remove?.();
    this.inst = null;
    this.instCanvas = null;
  }
}
