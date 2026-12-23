/** A text cue as the worker sends it (absolute seconds). */
export interface WorkerTextCue {
  readonly start: number;
  readonly end: number;
  readonly text?: string;
  readonly ass?: string;
}

/** A picture as the worker sends it; without an end it stays until the next one. */
export interface WorkerPictureCue {
  readonly start: number;
  readonly end: number | null;
  readonly rects: unknown;
  readonly frame?: unknown;
}

export type SubsMessage =
  | { readonly id: number; readonly bitmap?: false; readonly cues: readonly WorkerTextCue[] }
  | {
      readonly id: number;
      /** PGS, VobSub: shown as they come and never kept, since a seek decodes them again. */
      readonly bitmap: true;
      readonly cues: readonly WorkerPictureCue[];
      readonly span: number;
      readonly gen?: number;
    };

/** A cue as the page draws it: seconds from the clip's first picture. */
export interface PlayerTextCue {
  readonly start: number;
  readonly end: number;
  readonly text: string | undefined;
  readonly track: number;
  readonly ass?: string;
}

/** A picture on screen in its span; `rects: null` clears what an older span or gen left. */
export interface PlayerPictureCue {
  readonly track: number;
  readonly span: number;
  readonly gen: number | undefined;
  readonly rects: unknown;
  readonly start?: number;
  readonly end?: number | null;
  readonly frame?: unknown;
}

export type PlayerCue = PlayerTextCue | PlayerPictureCue;

export interface SubtitleCuesOptions {
  readonly selected: () => number | null | undefined;
  /** Before the first picture there is no start time to count from: cues wait for release(). */
  readonly holding: () => boolean;
  /** Seconds from the clip's first picture. */
  readonly rel: (t: number) => number;
  readonly deliver: (cue: PlayerCue) => void;
  readonly log: (message: string) => void;
}

/** A cue on its way out; its times are counted only then, once the start time is known. */
interface Outgoing {
  readonly track: number;
  readonly cue: () => PlayerCue;
}

/** The embedded subtitles' cues: text cues are kept per track, so choosing a track again needs no second read. */
export class SubtitleCues {
  private readonly kept = new Map<number, Map<string, WorkerTextCue>>();
  private held: Outgoing[] = [];

  constructor(private readonly options: SubtitleCuesOptions) {}

  receive(m: SubsMessage): void {
    if (m.bitmap) {
      if (m.id !== this.options.selected()) return;
      const span = { track: m.id, span: m.span, gen: m.gen };
      this.emit({ track: m.id, cue: () => ({ ...span, rects: null }) });
      for (const c of m.cues) this.emit({ track: m.id, cue: () => ({ ...span, ...this.picture(c) }) });
      return;
    }
    let kept = this.kept.get(m.id);
    if (!kept) this.kept.set(m.id, (kept = new Map()));
    for (const c of m.cues) {
      const key = `${c.start.toFixed(3)}|${c.ass || c.text}`;
      if (kept.has(key)) continue;
      kept.set(key, c);
      if (m.id === this.options.selected()) this.emit({ track: m.id, cue: () => this.text(m.id, c) });
    }
  }

  /** Track `id` was chosen: what waited for the last one is dropped, its own kept cues go out again. */
  replay(id: number | null): void {
    this.held = [];
    if (id !== null) for (const c of this.textOf(id)) this.emit({ track: id, cue: () => this.text(id, c) });
  }

  /** The first picture gave the start time: the chosen track's waiting cues go out. */
  release(): void {
    const { held } = this;
    this.held = [];
    for (const out of held) if (out.track === this.options.selected()) this.emit(out);
  }

  /** The chosen track's text cues so far, by start. */
  list(): PlayerTextCue[] {
    const id = this.options.selected();
    if (id === null || id === undefined || this.options.holding()) return [];
    return this.textOf(id).map((c) => this.text(id, c));
  }

  private textOf(id: number): WorkerTextCue[] {
    return [...(this.kept.get(id)?.values() ?? [])].sort((a, b) => a.start - b.start);
  }

  private text(track: number, c: WorkerTextCue): PlayerTextCue {
    const { rel } = this.options;
    return {
      start: rel(c.start),
      end: rel(c.end),
      text: c.text,
      track,
      ...(c.ass !== undefined ? { ass: c.ass } : {}),
    };
  }

  private picture(c: WorkerPictureCue): Pick<PlayerPictureCue, 'rects' | 'start' | 'end' | 'frame'> {
    if (!c.rects) return { rects: c.rects };
    const { rel } = this.options;
    return { rects: c.rects, start: rel(c.start), end: c.end === null ? null : rel(c.end), frame: c.frame };
  }

  private emit(out: Outgoing): void {
    if (this.options.holding()) {
      this.held.push(out);
      return;
    }
    try {
      this.options.deliver(out.cue());
    } catch (e) {
      this.options.log(`onSubCue: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
