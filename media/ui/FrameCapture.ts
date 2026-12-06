import type {
  ClipId, ClipRangeEntry, IImageClipboard, IPageFiles, PageEvent, RangeRequestKind, RangeSpec,
} from '../session/contracts';

export const EXPORT_FRAME_TIMEOUT_MS = 20000;
/** The answer for a grab whose clip was replaced or closed while it waited: never another clip's picture. */
export const STALE_GRAB = 'the video changed';

/** m:ss.mmm, or h:mm:ss.mmm from an hour. */
export function fmtStamp(t: number): string {
  const ms = Math.max(0, Math.round((Number(t) || 0) * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor(ms / 60000) % 60;
  const s = Math.floor(ms / 1000) % 60;
  const frac = String(ms % 1000).padStart(3, '0');
  const ss = String(s).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}.${frac}` : `${m}:${ss}.${frac}`;
}

export interface FrameContext {
  readonly clipId: ClipId;
  /** 0-based. */
  readonly frame: number;
  readonly t: number;
  readonly fps?: number;
  readonly transcoded?: boolean;
  readonly compare?: boolean;
}

type Picture = Uint8Array | ArrayBuffer | { arrayBuffer(): Promise<ArrayBuffer> };

/** The decoder's still and exact-frame hooks: null when this page's decoders have none. */
export interface CaptureEngine {
  readonly snapshot: ((clipId: ClipId) => Picture | null | Promise<Picture | null>) | null;
  readonly showFrame: ((clipId: ClipId, frame: number, o: { readonly signal: AbortSignal }) => number | null | Promise<number | null>) | null;
}

export interface FrameCaptureOptions {
  readonly engine: CaptureEngine;
  readonly files: IPageFiles;
  readonly clipboard: IImageClipboard | null;
  /** The page platform's events: the host's exportGrab and abQuery. */
  readonly events: { subscribe(listener: (event: PageEvent) => void): () => void };
  readonly signal: AbortSignal;
  readonly timers: Pick<Window, 'setTimeout' | 'clearTimeout'>;
  /** The frame on screen of `clipId`, or of the clock tile without one. */
  readonly context: (clipId?: ClipId) => FrameContext | null;
  readonly tiles: () => readonly ClipId[];
  readonly toast: (text: string, ms?: number) => void;
  readonly pause: (clipId?: ClipId) => void;
  readonly beforeSnapshot?: (what: 'save' | 'copy' | 'export') => void;
  /** The A-B range for an export; null when no range is set. */
  readonly range: (kind: RangeRequestKind) => RangeSpec | null;
  /** One range per Compare tile, or null outside Compare. */
  readonly clipRanges?: () => readonly ClipRangeEntry[] | null;
  /** An exact clip of a range whose times are not the file's own: the page explains instead. */
  readonly refuse?: (range: RangeSpec) => void;
  readonly log?: (text: string) => void;
}

interface ClipTag {
  readonly clipId: ClipId;
  readonly generation: number;
}

/** A clip that leaves the tab and comes back is a new generation: answers tagged with the old one are stale. */
export class ClipGenerations {
  private readonly generations = new Map<ClipId, number>();
  private next = 1;

  sync(tiles: readonly ClipId[]): void {
    for (const id of [...this.generations.keys()]) if (!tiles.includes(id)) this.generations.delete(id);
    for (const id of tiles) if (!this.generations.has(id)) this.generations.set(id, this.next++);
  }

  tag(clipId: ClipId): ClipTag | null {
    const generation = this.generations.get(clipId);
    return generation === undefined ? null : { clipId, generation };
  }

  holds(tag: ClipTag | null): boolean {
    return !!tag && this.generations.get(tag.clipId) === tag.generation;
  }
}

const errText = (e: unknown): string => String((e as { message?: unknown } | null)?.message || e);

async function bytesOf(x: Picture): Promise<Uint8Array> {
  if (x instanceof Uint8Array) return x;
  if (x instanceof ArrayBuffer) return new Uint8Array(x);
  if (x && typeof x.arrayBuffer === 'function') return new Uint8Array(await x.arrayBuffer());
  throw new Error('no picture');
}

/** Save, copy and export of frames, and the host's A-B export questions, through the host's files and clipboard. */
export class FrameCapture {
  private readonly clips = new ClipGenerations();
  private exportAbort = new AbortController();
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly o: FrameCaptureOptions) {
    this.clips.sync(o.tiles());
    if (o.signal.aborted) { this.exportAbort.abort(); return; }
    const off = o.events.subscribe((e) => {
      if (e.type === 'exportGrab') void this.exportGrab(e.id, e.frame, e.clipId);
      else if (e.type === 'abQuery') this.exportAb(e.then, true);
    });
    o.signal.addEventListener('abort', () => { off(); this.exportAbort.abort(); }, { once: true });
  }

  /** The tab's tiles now: a replaced or closed clip's waiting answers become stale. */
  syncClips(): void { this.clips.sync(this.o.tiles()); }

  async saveFrame(clipId?: ClipId): Promise<boolean> {
    this.o.beforeSnapshot?.('save');
    this.o.pause(clipId);
    const got = await this.grab(clipId, 'Save');
    if (!got) return false;
    const data = await bytesOf(got.pic);
    if (this.o.signal.aborted) return false;
    this.o.files.saveFrame(got.frame, data);
    return true;
  }

  async copyFrame(clipId?: ClipId): Promise<boolean> {
    this.o.beforeSnapshot?.('copy');
    this.o.pause(clipId);
    try {
      const got = await this.grab(clipId, 'Copy');
      if (!got) return false;
      if (!this.o.clipboard) throw new Error('no clipboard');
      await this.o.clipboard.writePng(await bytesOf(got.pic));
      if (this.o.signal.aborted) return false;
      const what = got.ctx.compare ? 'View' : 'Frame';
      if (got.ctx.transcoded) this.o.toast(`${what} copied with transcoded pixels. For the original, see About.`, 4000);
      else this.o.toast(`${what} copied`);
      return true;
    } catch (e) {
      if (this.o.signal.aborted) return false;
      this.o.log?.(`clipboard refused: ${errText(e)}`);
      this.o.toast('Copy not allowed here; saving instead');
      return this.saveFrame(clipId);
    }
  }

  copyTimestamp(clipId?: ClipId): boolean {
    const ctx = this.o.context(clipId);
    if (!ctx || this.o.signal.aborted) return false;
    this.o.files.copyText(fmtStamp(ctx.t));
    this.o.toast('Timestamp copied');
    return true;
  }

  /** The link names the middle of the frame: a VFR neighbour cannot win the rounding. */
  copyLink(clipId?: ClipId): boolean {
    const ctx = this.o.context(clipId);
    if (!ctx || this.o.signal.aborted) return false;
    const t = ctx.fps ? (ctx.frame + 0.5) / ctx.fps : ctx.t;
    this.o.files.copyLink({ frame: ctx.frame + 1, t: Math.round(t * 1e4) / 1e4 });
    return true;
  }

  /** `promptInHost`: the host asked, so it hears back even without a range. */
  exportAb(kind: RangeRequestKind, promptInHost = false): boolean {
    if (this.o.signal.aborted) return false;
    const ranges = kind === 'clipRange' ? this.o.clipRanges?.() ?? null : null;
    if (ranges && ranges.length) {
      const ctx = this.o.context();
      const own = ranges.find((r) => ctx && r.clipId === ctx.clipId) ?? ranges[0];
      this.o.files.requestRange(kind, own ? own.range : null, ranges);
      return true;
    }
    const range = this.o.range(kind);
    if (!range && !promptInHost) { this.o.toast('Set an A–B range first (A, B)'); return false; }
    if (kind === 'clipRange' && range && range['native']) { this.o.refuse?.(range); return false; }
    this.o.files.requestRange(kind, range);
    return true;
  }

  /** One at a time, in order. `clipId`: the clip the host exports from; null: the clock tile's. */
  exportGrab(id: number, k: number, clipId: ClipId | null = null): Promise<void> {
    const signal = this.exportAbort.signal;
    const run = (): Promise<void> => this.grabForExport(id, k, clipId, signal);
    this.chain = this.chain.then(run, run);
    return this.chain;
  }

  cancelExport(): void {
    this.exportAbort.abort();
    if (!this.o.signal.aborted) this.exportAbort = new AbortController();
  }

  idle(): Promise<void> { return this.chain; }

  /** The frame number is taken before any await: stepping meanwhile must not relabel this frame's pixels. */
  private async grab(clipId: ClipId | undefined, what: string): Promise<{ frame: number; pic: Picture; ctx: FrameContext } | null> {
    const ctx = this.o.context(clipId);
    if (!ctx || this.o.signal.aborted) return null;
    const snapshot = this.o.engine.snapshot;
    if (!snapshot) { this.o.toast('Frames cannot be saved from this video'); return null; }
    this.syncClips();
    const tag = this.clips.tag(ctx.clipId);
    const frame = ctx.frame;
    const pic = await snapshot(ctx.clipId);
    if (this.o.signal.aborted || !pic) return null;
    this.syncClips();
    const now = this.o.context(clipId);
    if (!now || now.frame !== frame || !this.clips.holds(tag)) {
      this.o.toast(`${what} cancelled: the frame changed`, 2000);
      return null;
    }
    return { frame, pic, ctx };
  }

  private async grabForExport(id: number, k: number, clipId: ClipId | null, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    this.syncClips();
    const named = clipId !== null;
    const ctx = named ? (this.o.tiles().includes(clipId) ? this.o.context(clipId) : null) : this.o.context();
    const stale = (): boolean => { this.syncClips(); return !this.clips.holds(tag); };
    const tag = ctx ? this.clips.tag(ctx.clipId) : null;
    try {
      if (!ctx) throw new Error(named ? STALE_GRAB : 'no video');
      this.o.beforeSnapshot?.('export');
      const shown = await this.showFrame(ctx.clipId, k, signal);
      if (signal.aborted) return;
      if (stale()) throw new Error(STALE_GRAB);
      if (shown === null) throw new Error(`frame ${k + 1} did not show`);
      const snapshot = this.o.engine.snapshot;
      if (!snapshot) throw new Error('no picture');
      const pic = await snapshot(ctx.clipId);
      if (signal.aborted) return;
      if (stale()) throw new Error(STALE_GRAB);
      if (!pic) throw new Error('no picture');
      const data = await bytesOf(pic);
      if (signal.aborted) return;
      this.o.files.answerFrame({ id, frame: shown, data });
    } catch (e) {
      if (!signal.aborted) this.o.files.answerFrame({ id, frame: k, error: errText(e) });
    }
  }

  /** Resolves the frame on screen (VFR may land on a neighbour), or null after EXPORT_FRAME_TIMEOUT_MS. */
  private showFrame(clipId: ClipId, k: number, signal: AbortSignal): Promise<number | null> {
    this.o.pause(clipId);
    const show = this.o.engine.showFrame;
    if (!show) return Promise.reject(new Error('cannot show frames'));
    const { timers } = this.o;
    return new Promise((resolve) => {
      let done = false;
      const finish = (f: number | null): void => {
        if (done) return;
        done = true;
        timers.clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        resolve(f);
      };
      const cancel = (): void => finish(null);
      const timer = timers.setTimeout(() => finish(null), EXPORT_FRAME_TIMEOUT_MS);
      signal.addEventListener('abort', cancel, { once: true });
      Promise.resolve().then(() => show(clipId, k, { signal })).then(
        (f) => finish(typeof f === 'number' ? f : null), () => finish(null));
    });
  }
}
