// An independent sequential reference player: what a paused single video shows and keeps after each user operation,
// from the clip's literal picture list and the documented rules (docs/features.md "Frame by frame", the transport's
// settings). It imports nothing from media/ or the simulator: a rule shared with the page would hide its own bug.

/** One picture of a clip: its nominal frame number and its own time, seconds from the clip's first picture. */
export interface Pic {
  readonly i: number;
  readonly t: number;
}

export interface RefClip {
  readonly id: string;
  readonly fps: number;
  /** Nominal frame numbers 0 .. frames - 1. */
  readonly frames: number;
  /** In presentation order; numbers never decrease, two pictures may share one. */
  readonly pics: readonly Pic[];
}

export type OnEnd = 'off' | 'loop';

export interface Settings {
  readonly rate: number;
  readonly volume: number;
  readonly muted: boolean;
  readonly onEnd: OnEnd;
  /** The A mark's frame, null when unset. */
  readonly abA: number | null;
}

export type Op =
  | { readonly k: 'seek'; readonly frame: number }
  | { readonly k: 'step'; readonly n: number }
  | { readonly k: 'play'; readonly ms: number }
  | { readonly k: 'rate'; readonly rate: number }
  | { readonly k: 'volume'; readonly volume: number }
  | { readonly k: 'mute' }
  | { readonly k: 'loop' }
  | { readonly k: 'markA'; readonly frame: number }
  | { readonly k: 'clearAb' }
  | { readonly k: 'replaceDecoder' }
  | { readonly k: 'replaceClip' }
  | { readonly k: 'slow'; readonly ms: number }
  | { readonly k: 'lose' }
  | { readonly k: 'capture' }
  | { readonly k: 'dispose' };

/** Route kinds and whether a frame step reaches each source picture (docs/formats.md, docs/remote.md). */
export const ROUTE_STEPS: Readonly<Record<'webcodecs' | 'wasm' | 'native' | 'remote', 'exact' | 'resampled'>> = {
  webcodecs: 'exact',
  wasm: 'exact',
  native: 'resampled',
  remote: 'resampled',
};

/**
 * The pictures a constant-rate route delivers from `source`: one per slot n of `fps` (n / fps), the newest source
 * picture at or before that slot's time, so a faster stretch drops pictures and a slower one repeats them.
 */
export function resampled(source: RefClip, fps: number): RefClip {
  const pics: Pic[] = [];
  const last = source.pics.at(-1);
  if (!last) return { ...source, fps, pics };
  const slots = Math.floor(last.t * fps + 1e-9) + 1;
  for (let n = 0; n < slots; n++) {
    if (source.pics.some((p) => p.t <= n / fps + 1e-9)) pics.push({ i: n, t: n / fps });
  }
  return { id: `${source.id}@${fps}`, fps, frames: slots, pics };
}

export const DEFAULT_SETTINGS: Settings = Object.freeze({
  rate: 1,
  volume: 0.85,
  muted: false,
  onEnd: 'off',
  abA: null,
});

/** The state after each operation, applied one at a time on a settled player. */
export class ReferencePlayer {
  private k: number;
  /** The session's frame: the number of the picture shown. */
  private frame: number;
  /**
   * A step asked and not yet landed (operations arriving faster than they land): a seek supersedes it and lands on
   * its frame's picture even when that is the frame shown. Settled, a seek to the frame shown changes nothing.
   */
  private stepInFlight = false;
  private fromPlay = false;
  private s: Settings;
  private gone = false;

  constructor(
    private cur: RefClip,
    settings: Settings = DEFAULT_SETTINGS,
    /** The clip a replacement puts in the slot; the one after that brings this one back. */
    private alt: RefClip | null = null,
  ) {
    this.k = cur.pics.length ? 0 : -1;
    this.frame = 0;
    this.s = settings;
  }

  get picture(): Pic | null {
    return this.cur.pics[this.k] ?? null;
  }
  get index(): number {
    return this.k;
  }
  get settings(): Settings {
    return this.s;
  }
  clip(): RefClip {
    return this.cur;
  }
  get disposed(): boolean {
    return this.gone;
  }

  /** Everything asked has landed. */
  settle(): void {
    this.stepInFlight = false;
  }

  /** `rapid`: the operation arrives before the ones before it landed. */
  apply(op: Op, rapid = false): void {
    if (this.gone) return;
    switch (op.k) {
      case 'seek':
        this.seek(op.frame);
        return;
      case 'step':
        this.step(op.n, rapid);
        return;
      case 'rate':
        this.s = { ...this.s, rate: Math.min(4, Math.max(0.25, op.rate)) };
        return;
      case 'volume': {
        const v = Math.min(1, Math.max(0, op.volume));
        this.s = { ...this.s, volume: v, muted: v > 0 ? false : this.s.muted };
        return;
      }
      case 'mute':
        this.s = { ...this.s, muted: !this.s.muted };
        return;
      case 'loop':
        this.s = { ...this.s, onEnd: this.s.onEnd === 'loop' ? 'off' : 'loop' };
        return;
      case 'markA':
        this.s = { ...this.s, abA: Math.min(this.cur.frames - 1, Math.max(0, Math.round(op.frame))) };
        return;
      case 'clearAb':
        this.s = { ...this.s, abA: null };
        return;
      case 'replaceClip':
        if (!this.alt) return;
        [this.cur, this.alt] = [this.alt, this.cur];
        this.k = this.cur.pics.length ? 0 : -1;
        this.frame = 0;
        this.stepInFlight = false;
        this.fromPlay = false;
        this.s = { ...this.s, abA: null };
        return;
      case 'dispose':
        this.gone = true;
        return;
      // A new decoder for the same clip, slower or lost replies and a capture change no picture and no setting.
      case 'replaceDecoder':
      case 'slow':
      case 'lose':
      case 'capture':
      case 'play':
        return;
    }
  }

  /** After Play and Pause: the picture the player rests on, which the caller checked against `playWindow`. */
  adopt(k: number): void {
    const p = this.cur.pics[k];
    if (!p) throw new Error(`no picture ${k} in ${this.cur.id}`);
    this.k = k;
    this.frame = p.i;
    this.stepInFlight = false;
    this.fromPlay = true;
  }

  /** Play on the last picture starts over from the first one (docs/features.md Autoplay: Off stops there). */
  atLastPicture(): boolean {
    return this.k >= 0 && this.k === this.cur.pics.length - 1;
  }

  /** The picture shown came from playing, not from a seek or step that landed on it. */
  get playedOnto(): boolean {
    return this.fromPlay;
  }

  /** Another picture with the shown picture's frame number. */
  hasSibling(): boolean {
    const p = this.picture;
    return !!p && this.cur.pics.filter((x) => x.i === p.i).length > 1;
  }

  /**
   * Where `ms` of playing at the current rate may rest: Play starts between the shown picture's time and the next
   * picture's (a pause stops the clock inside a picture's slot), or over from the first picture on the last one; a
   * picture is due by then or two frames before; past the end without a loop it rests on the last picture.
   * Null: unbounded (it wraps).
   */
  playWindow(ms: number): { readonly lo: number; readonly hi: number } | null {
    const pics = this.cur.pics;
    const k = this.atLastPicture() ? 0 : this.k;
    const from = pics[k];
    const last = pics.at(-1);
    if (!from || !last) return null;
    const run = (ms / 1000) * this.s.rate;
    const fps = this.cur.fps;
    const reachLo = from.t + run;
    const reachHi = (pics[k + 1]?.t ?? from.t + 1 / fps) + run;
    const end = last.t + 1 / fps;
    const due = (t: number) => {
      let n = 0;
      while (n + 1 < pics.length && (pics[n + 1]?.t ?? Infinity) <= t + 1e-9) n++;
      return n;
    };
    if (reachHi >= end - 1e-9 && this.wraps()) return null;
    // Starting over seeks first: a slow seek may still be on its way when Pause comes.
    return { lo: k === this.k ? Math.max(k, due(reachLo - 2 / fps)) : k, hi: due(reachHi + 0.5 / fps) };
  }

  /** Playing on past the end starts again: Loop, or an A mark (an A-B loop always repeats; A alone runs to the end). */
  wraps(): boolean {
    return this.s.onEnd === 'loop' || this.s.abA !== null;
  }

  private seek(target: number): void {
    const pics = this.cur.pics;
    if (!pics.length || !Number.isFinite(target)) return;
    const f = Math.max(0, Math.min(this.cur.frames - 1, Math.round(target)));
    if (f === this.frame && !this.stepInFlight) return;
    const dir = Math.sign(f - this.frame);
    // A frame number names the middle of its slot: of two pictures with that number, the one showing there.
    const mid = (f + 0.5) / this.cur.fps;
    let covering = -1;
    pics.forEach((p, n) => {
      if (p.i === f && p.t <= mid + 1e-9) covering = n;
    });
    const exact = covering >= 0 ? covering : pics.findIndex((p) => p.i === f);
    const after = pics.findIndex((p) => p.i > f);
    let before = -1;
    pics.forEach((p, n) => {
      if (p.i < f) before = n;
    });
    const k = exact >= 0 ? exact : dir > 0 ? (after >= 0 ? after : before) : before >= 0 ? before : after;
    this.k = k;
    this.frame = pics[k]?.i ?? f;
    this.stepInFlight = false;
    this.fromPlay = false;
  }

  private step(n: number, rapid: boolean): void {
    if (!Number.isFinite(n) || Math.trunc(n) === 0) return;
    this.stepInFlight = rapid;
    this.fromPlay = false;
    if (!this.cur.pics.length) return;
    this.k = Math.max(0, Math.min(this.cur.pics.length - 1, this.k + Math.trunc(n)));
    this.frame = this.cur.pics[this.k]?.i ?? this.frame;
  }
}
