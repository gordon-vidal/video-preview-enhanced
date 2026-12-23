import { bestEffort } from '../playback/best-effort';
import type { ChapterMark } from '../session/HostPorts';
import type { XrayParts } from '../ui/inspectionPort';
import type { ChapterEntry, PacketEntry } from '../ui/InspectionTools';
import type { PageConfig, PageDecoder } from './types';

/** media/xray.js's index of the file, as its `_state()` shows it. */
interface XrayState {
  readonly n: number;
  readonly p: PageDecoder;
  readonly base?: unknown;
  readonly pts: ArrayLike<number>;
  readonly key: ArrayLike<unknown>;
  readonly chapters?: unknown;
}

/** media/xray.js createXray(). */
interface Xray {
  toggle(on: boolean): void;
  isShown(): boolean;
  indexKeys?(dir: number): unknown;
  chapterTicks?(): void;
  dispose?(): void;
  _state?(): XrayState | null;
}

type CreateXray = (env: { readonly [name: string]: unknown }) => Xray;

export interface XrayStripDeps {
  readonly cfg: PageConfig;
  readonly doc: Document;
  readonly players: ReadonlyMap<string, PageDecoder>;
  widget(name: string): unknown;
  find(id: string): Element | null;
  elOf(id: string): unknown;
  clockPlayer(): PageDecoder | null;
  fmtTime(seconds: number): string;
  seek(seconds: number): void;
  toast(text: unknown, ms?: unknown): void;
  log(line: string): void;
  disposed(): boolean;
}

const READS = new Set<PropertyKey>(['filter', 'map', 'forEach', 'find', 'slice', Symbol.iterator]);

const offsetOf = (p: PageDecoder, fallback: unknown): number =>
  p.startT !== null && p.startT !== undefined ? Number(p.startT) || 0 : Number(fallback) || 0;

/** The codec X-ray: its own strip until the Svelte bar lends one, and the keyframe and chapter lists it indexes. */
export class XrayStrip {
  private xr: Xray | null = null;
  /** The Svelte player lends the strip: no strip of our own then, only the one it adopts. */
  private external = false;
  private want = false;
  /** The controller keeps the first answer: each list grows in place. */
  private readonly keyLists = new Map<string, PacketEntry[]>();

  constructor(private readonly deps: XrayStripDeps) {}

  readonly show = (): void => {
    this.want = true;
    const x = this.make();
    if (x && !x.isShown()) x.toggle(true);
  };

  readonly hide = (): void => {
    this.want = false;
    if (this.xr?.isShown()) this.xr.toggle(false);
  };

  /** From here on only adopted strips draw; a strip already made goes. */
  readonly useExternal = (): void => {
    if (this.external) return;
    this.external = true;
    this.drop();
  };

  /** `parts` become the strip; returns its release, which ends it. */
  readonly adopt = (parts: XrayParts, onChapters?: (list: readonly ChapterMark[]) => void): (() => void) => {
    const create = this.factory();
    if (!create || this.deps.disposed()) return () => {};
    this.drop();
    const mine = this.start(create, { parts, ...(onChapters ? { onChapters } : {}) });
    if (!mine) return () => {};
    if (this.want && !mine.isShown()) mine.toggle(true);
    return () => {
      if (this.xr === mine) this.drop();
      else bestEffort(() => mine.dispose?.());
    };
  };

  readonly packetIndex = (id: string): readonly PacketEntry[] | null => {
    const p = this.deps.players.get(id);
    if (!p || typeof p.onWorkerRead !== 'function' || (!this.external && !this.make())) return null;
    return this.keyLists.get(id) ?? this.keyList(id);
  };

  /** Indexes the keyframe before (-1) or after (1) the shown picture, X-ray on or off; packetIndex then lists it. */
  readonly indexKeys = (id: string, dir: number): Promise<boolean> => {
    const p = this.deps.players.get(id);
    if (!p || typeof p.onWorkerRead !== 'function') return Promise.resolve(false);
    const x = this.xr || (this.external ? this.makeHeadless() : this.make());
    if (!x || typeof x.indexKeys !== 'function') return Promise.resolve(false);
    try {
      return Promise.resolve(x.indexKeys(dir) as boolean | Promise<boolean>);
    } catch {
      return Promise.resolve(false);
    }
  };

  readonly tick = (): void => {
    bestEffort(() => this.xr?.chapterTicks?.());
  };

  readonly state = (): XrayState | null => {
    try {
      return this.xr?._state?.() ?? null;
    } catch {
      return null;
    }
  };

  readonly chaptersOf = (id: string): readonly ChapterEntry[] => {
    const p = this.deps.players.get(id);
    if (!p) return [];
    try {
      if (typeof p.chapters === 'function') return p.chapters() || [];
    } catch {
      return [];
    }
    const t0 = offsetOf(p, 0);
    return this.rawChapters(p)
      .map((c) => ({ start: Number(c.start) - t0, ...(c.title ? { title: c.title } : {}) }))
      .filter((c) => Number.isFinite(c.start));
  };

  readonly dispose = (): void => {
    this.drop();
    this.want = false;
    this.keyLists.clear();
  };

  private rawChapters(p: PageDecoder): readonly { readonly start?: unknown; readonly title?: string }[] {
    const info = p.info?.chapters;
    if (Array.isArray(info) && info.length) return info;
    const st = this.state();
    return st && st.p === p && Array.isArray(st.chapters) ? st.chapters : [];
  }

  private keyList(id: string): PacketEntry[] {
    const arr: PacketEntry[] = [];
    const refresh = () => {
      arr.length = 0;
      const st = this.state();
      if (!st || !st.n || st.p !== this.deps.players.get(id)) return;
      const t0 = offsetOf(st.p, st.base);
      for (let i = 0; i < st.n; i++) if (st.key[i]) arr.push({ key: true, t: (st.pts[i] as number) - t0 });
    };
    const list = new Proxy(arr, {
      get: (t, k, r) => {
        if (READS.has(k)) refresh();
        return Reflect.get(t, k, r);
      },
    });
    this.keyLists.set(id, list);
    return list;
  }

  private factory(): CreateXray | null {
    const create = this.deps.widget('createXray');
    return typeof create === 'function' ? (create as CreateXray) : null;
  }

  private make(): Xray | null {
    if (this.xr || this.deps.disposed() || this.external) return this.xr;
    const create = this.factory();
    const seek = this.deps.find('seek');
    if (!create || !seek?.parentElement) return null;
    return this.start(create, { ui: { seek, tip: this.deps.elOf('tip') } });
  }

  /** With the Svelte strip off: an index of its own, on detached elements, until a strip is adopted. */
  private makeHeadless(): Xray | null {
    const create = this.factory();
    const { doc } = this.deps;
    if (this.xr || this.deps.disposed() || !create || typeof doc.createElement !== 'function') return this.xr;
    const el = (tag: string) => doc.createElement(tag);
    return this.start(create, {
      parts: { hoverTarget: el('div'), canvas: el('canvas'), legend: el('div'), tip: el('div') },
    });
  }

  private start(create: CreateXray, surface: { readonly [name: string]: unknown }): Xray | null {
    const { deps } = this;
    try {
      this.xr = create({
        cfg: deps.cfg,
        ...surface,
        seek: (seconds: number) => deps.seek(seconds),
        getPlayer: () => deps.clockPlayer(),
        fmtTime: (seconds: number) => deps.fmtTime(seconds),
        // The controller toasts on / off itself.
        toast: (text: unknown, ms: unknown) => {
          if (!/^Codec X-ray (on|off)\b/.test(String(text))) deps.toast(text, ms);
        },
        log: (line: string) => deps.log(line),
      });
    } catch (err) {
      deps.log(`xray: ${(err as { message?: unknown } | null)?.message || err}`);
      this.xr = null;
    }
    return this.xr;
  }

  private drop(): void {
    bestEffort(() => this.xr?.dispose?.());
    this.xr = null;
  }
}
