// Pure: which clips a session shows, in which order, and which of them the page has not listed yet.
export interface UriLike {
  toString(): string;
}

export interface RosterInput {
  readonly id?: string | undefined;
  readonly uri?: UriLike | string | undefined;
  readonly label?: string | undefined;
  readonly fsPath?: string | undefined;
}

export interface RosterClip extends RosterInput {
  readonly id: string;
  readonly label: string;
}

/** A clip before the roster settles its id and label. */
export type Unsettled<TClip extends RosterClip> = RosterInput & Omit<TClip, 'id' | 'label'>;

const MAX_ID_CHARS = 200;
const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= MAX_ID_CHARS;

const baseName = (p: string): string =>
  p
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .pop() || p;

const fileKeyOf = (c: RosterInput): string => (c.uri ? String(c.uri) : c.fsPath || '');

/** Never empty. Callers ask `full` and `duplicateOf` before they add or replace, to say why they refuse. */
export class ClipRoster<TClip extends RosterClip> {
  private shown: readonly TClip[];
  private nextId = 0;
  /** Clips posted to the page that its tile reports have not listed yet. */
  private readonly pending = new Set<string>();

  constructor(
    first: Unsettled<TClip>,
    private readonly max: number,
  ) {
    this.shown = [this.settle(first)];
  }

  get clips(): TClip[] {
    return [...this.shown];
  }

  get first(): TClip | null {
    return this.shown[0] ?? null;
  }

  get ids(): string[] {
    return this.shown.map((c) => c.id);
  }

  get size(): number {
    return this.shown.length;
  }

  get full(): boolean {
    return this.shown.length >= this.max;
  }

  get(id: unknown): TClip | null {
    return this.shown.find((c) => c.id === id) ?? null;
  }

  readonly has = (id: unknown): id is string => this.shown.some((c) => c.id === id);

  /** A shown clip with the same id or file, other than `except`. */
  duplicateOf(c: Unsettled<TClip>, except?: string): TClip | null {
    const key = fileKeyOf(c);
    return this.shown.find((x) => x.id !== except && (x.id === c.id || (key && fileKeyOf(x) === key))) ?? null;
  }

  /** Under a fresh id when its own is shown already. */
  add(clip: Unsettled<TClip>): TClip {
    let id = clip.id;
    for (let k = 2; this.has(id); k++) id = `${clip.id}s${k}`;
    const c = this.settle({ ...clip, id });
    this.shown = [...this.shown, c];
    this.pending.add(c.id);
    return c;
  }

  replace(oldId: string, clip: Unsettled<TClip>): TClip {
    const c = this.settle(clip);
    this.shown = this.shown.map((x) => (x.id === oldId ? c : x));
    this.pending.delete(oldId);
    this.pending.add(c.id);
    return c;
  }

  /** Never under the old id (nor another shown one): the page must drop the old decoder and its cached frames. */
  reload(oldId: string, clip: Unsettled<TClip>): TClip {
    return this.replace(oldId, { ...clip, id: this.has(clip.id) ? undefined : clip.id });
  }

  /** Never the last remaining clip. */
  remove(id: string): boolean {
    if (this.size < 2 || !this.has(id)) return false;
    this.shown = this.shown.filter((c) => c.id !== id);
    this.pending.delete(id);
    return true;
  }

  keepOnly(id: string): boolean {
    if (!this.has(id)) return false;
    this.shown = this.shown.filter((c) => c.id === id);
    this.pending.clear();
    return true;
  }

  /** Takes the page's order, only as a permutation of what is shown. */
  reorder(ids: readonly unknown[]): boolean {
    const next = this.pick(ids);
    if (ids.length !== this.size || next.length !== this.size) return false;
    this.shown = next;
    this.pending.clear();
    return true;
  }

  /** Drops what the page closed: its list, then the clips it has not listed yet, which an older report cannot drop. */
  sync(ids: readonly unknown[]): void {
    const listed = this.pick(ids);
    for (const c of listed) this.pending.delete(c.id);
    const next = [...listed, ...this.shown.filter((c) => this.pending.has(c.id))];
    // The page never shows no video: an empty or foreign list is not one of ours.
    if (next.length) this.shown = next;
  }

  private pick(ids: readonly unknown[]): TClip[] {
    return [...new Set(ids)].map((id) => this.get(id)).filter((c): c is TClip => !!c);
  }

  private settle(c: Unsettled<TClip>): TClip {
    const id = isId(c.id) ? c.id : `clip${++this.nextId}`;
    const label = c.label || baseName(c.fsPath || (c.uri ? String(c.uri) : '')) || id;
    return { ...c, id, label } as unknown as TClip;
  }
}
