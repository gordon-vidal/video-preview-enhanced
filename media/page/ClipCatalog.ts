import { bestEffort } from '../playback/best-effort';
import type { StreamQualityView } from '../session/HostPorts';
import { descriptorOf } from './clipSpecs';
import type { ClipSpec, PageEngine } from './types';

/** What the host sent to open a clip with (frames meta, sound, libav meta): kept for each restart. */
export type OpenWith = { readonly [key: string]: unknown };

type Rec = { readonly [key: string]: unknown };

/** The page's clips: what each is, the order they joined in, told to the engine as they come and go. */
export class ClipCatalog {
  readonly specs: Map<string, ClipSpec>;
  readonly registered: Set<string>;
  readonly openWith = new Map<string, OpenWith>();
  readonly streams = new Map<string, StreamQualityView>();
  private order: string[];

  constructor(
    clips: readonly ClipSpec[],
    private readonly engine: Pick<PageEngine, 'registerClip' | 'unregisterClip'>,
    private readonly log: (line: string) => void,
  ) {
    this.specs = new Map(clips.map((c) => [c.id, c]));
    this.order = [...this.specs.keys()];
    this.registered = new Set(this.specs.keys());
  }

  learn(spec: ClipSpec): void {
    try {
      this.engine.registerClip(spec);
      this.registered.add(spec.id);
    } catch (err) {
      this.log(`registerClip ${spec.id}: ${(err as { message?: unknown } | null)?.message || err}`);
    }
  }

  forget(id: string): void {
    if (!this.registered.has(id)) return;
    this.registered.delete(id);
    this.specs.delete(id);
    this.openWith.delete(id);
    this.streams.delete(id);
    bestEffort(() => this.engine.unregisterClip(id));
  }

  update(id: string, spec: ClipSpec): void {
    this.specs.set(id, spec);
    this.learn(spec);
  }

  add(m: Rec): void {
    const id = m['clipId'];
    if (typeof id !== 'string') return;
    const prev = this.specs.get(id);
    // Full descriptor: a decoder made from a bare { id, name } would boot at size 0.
    const next: ClipSpec = { ...(prev || {}), ...descriptorOf(m), id };
    if (typeof m['label'] === 'string' && !next.name) next.name = m['label'];
    if (!prev || JSON.stringify(prev) !== JSON.stringify(next) || !this.registered.has(id)) {
      this.update(id, next);
    }
  }

  joined(): readonly string[] {
    return this.order;
  }

  join(id: string): void {
    if (!this.order.includes(id)) this.order = [...this.order, id];
  }

  replaceJoined(oldId: unknown, id: string): boolean {
    if (typeof oldId !== 'string' || !this.order.includes(oldId)) return false;
    this.order = this.order.map((x) => (x === oldId ? id : x));
    return true;
  }

  /** Each tile's place in the order the clips joined: the debug probe loads them in it. */
  loadOrder(tiles: readonly string[]): number[] {
    const at = (id: string) => {
      const i = this.order.indexOf(id);
      return i < 0 ? this.order.length + tiles.indexOf(id) : i;
    };
    const ranked = tiles.slice().sort((a, b) => at(a) - at(b));
    return tiles.map((id) => ranked.indexOf(id));
  }
}
