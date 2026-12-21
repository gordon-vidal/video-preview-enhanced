import type {
  ClipId,
  ClipRangeEntry,
  IImageClipboard,
  IPageFiles,
  PageEvent,
  RangeRequestKind,
  RangeSpec,
} from '../session/contracts';
import { fireAndLog } from '../session/release';
import { type CaptureTicket, ClipGenerations } from './CaptureTicket';
import { type PictureBoundary, type PictureIdentity, type PictureProvenance, samePicture } from './PictureProvenance';

export const EXPORT_FRAME_TIMEOUT_MS = 20000;
/** How long Save and Copy pressed before a clip's first picture wait for it, and how often they look. */
export const FIRST_PICTURE_WAIT_MS = 3000;
const FIRST_PICTURE_POLL_MS = 25;
/** The answer for a grab whose clip was replaced or closed while it waited: never another clip's picture. */
export const STALE_GRAB = 'the video changed';
/** The answer for an export frame a later seek or step replaced before its own picture was taken. */
export const SUPERSEDED_GRAB = 'the frame was moved before it was taken';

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

export type Picture = Uint8Array | ArrayBuffer | { arrayBuffer(): Promise<ArrayBuffer> };

/** Why an export frame's landing never answered (media/playback/frame-landing.ts), or that it took too long. */
export type LandingInterruption = 'superseded' | 'aborted' | 'dropped' | 'timed-out';

/** The landing of one export request: its frame and the picture that answered it, or why none did. */
export type ExportLanding =
  | { readonly kind: 'landed'; readonly frame: number; readonly receipt: PictureIdentity | null }
  | { readonly kind: 'interrupted'; readonly reason: LandingInterruption };

/**
 * The still of one stamped picture (null when this page's decoders have none; a null answer when that picture's own
 * pixels cannot be had), and the playback core's landing of one export request.
 */
export interface CaptureEngine {
  readonly still: ((picture: PictureProvenance) => Picture | null | Promise<Picture | null>) | null;
  readonly landFrame:
    | ((clipId: ClipId, frame: number, o: { readonly signal: AbortSignal }) => Promise<ExportLanding>)
    | null;
}

export interface FrameCaptureOptions {
  readonly engine: CaptureEngine;
  /** Every grab is stamped with the committed picture it reads and dropped when that picture is gone. */
  readonly pictures: PictureBoundary;
  readonly files: IPageFiles;
  readonly clipboard: IImageClipboard | null;
  /** The page platform's events: the host's exportGrab and abQuery. */
  readonly events: { subscribe(listener: (event: PageEvent) => void): () => void };
  readonly signal: AbortSignal;
  readonly timers: Pick<Window, 'setTimeout' | 'clearTimeout'>;
  /**
   * The session's position of `clipId`, or of the clock tile without one: which clip a capture takes, and the frame
   * and time the timestamp and link copies name. A capture's own frame is its stamped picture's, never this one.
   */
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

const errText = (e: unknown): string => String((e as { message?: unknown } | null)?.message || e);

/** A copy of its own: a producer that reuses its buffer later never changes the bytes taken. */
async function bytesOf(x: Picture): Promise<Uint8Array> {
  if (x instanceof Uint8Array) return x.slice();
  if (x instanceof ArrayBuffer) return new Uint8Array(x.slice(0));
  if (x && typeof x.arrayBuffer === 'function') return new Uint8Array(await x.arrayBuffer());
  throw new Error('no picture');
}

const TIMED_OUT: ExportLanding = Object.freeze({ kind: 'interrupted', reason: 'timed-out' });
const ABORTED: ExportLanding = Object.freeze({ kind: 'interrupted', reason: 'aborted' });
const DROPPED: ExportLanding = Object.freeze({ kind: 'interrupted', reason: 'dropped' });

/** What a capture may read of the session's position: the clip, never a frame or a time. */
type CaptureTarget = Pick<FrameContext, 'clipId' | 'transcoded' | 'compare'>;

interface Grabbed {
  /** The stamped picture's own label. */
  readonly frame: number;
  readonly data: Uint8Array;
  readonly target: CaptureTarget;
  readonly ticket: CaptureTicket;
}

/** A stamp that names its frame: what a capture is taken and labelled from. */
type Named = PictureProvenance & { readonly frame: number };
const named = (p: PictureProvenance | null): p is Named => p !== null && p.frame !== null;

/** Save, copy and export of frames, and the host's A-B export questions, through the host's files and clipboard. */
export class FrameCapture {
  private readonly clips: ClipGenerations;
  private exportAbort = new AbortController();
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly o: FrameCaptureOptions) {
    this.clips = new ClipGenerations(o.tiles);
    if (o.signal.aborted) {
      this.exportAbort.abort();
      return;
    }
    const off = o.events.subscribe((e) => {
      if (e.type === 'exportGrab')
        fireAndLog(this.exportGrab(e.id, e.frame, e.clipId), 'export grab', (line) => this.o.log?.(line));
      else if (e.type === 'abQuery') this.exportAb(e.then, true);
    });
    o.signal.addEventListener(
      'abort',
      () => {
        off();
        this.exportAbort.abort();
      },
      { once: true },
    );
  }

  /** The tab's tiles now: a replaced or closed clip's waiting answers become stale. */
  syncClips(): void {
    this.clips.sync();
  }

  async saveFrame(clipId?: ClipId): Promise<boolean> {
    this.o.beforeSnapshot?.('save');
    this.o.pause(clipId);
    const got = await this.grab(clipId, 'Save');
    if (!got || !this.proceed(got.ticket, 'Save')) return false;
    this.o.files.saveFrame(got.frame, got.data);
    return true;
  }

  /** A refused clipboard saves the picture already taken: never a second picture of whatever shows by then. */
  async copyFrame(clipId?: ClipId): Promise<boolean> {
    const { clipboard } = this.o;
    if (!clipboard) {
      this.o.toast('Copy not allowed here; saving instead');
      return this.saveFrame(clipId);
    }
    this.o.beforeSnapshot?.('copy');
    this.o.pause(clipId);
    const got = await this.grab(clipId, 'Copy');
    if (!got || !this.proceed(got.ticket, 'Copy')) return false;
    try {
      await clipboard.writePng(got.data);
    } catch (e) {
      if (!this.proceed(got.ticket, 'Copy')) return false;
      this.o.log?.(`clipboard refused: ${errText(e)}`);
      this.o.toast('Copy not allowed here; saving instead');
      this.o.files.saveFrame(got.frame, got.data);
      return true;
    }
    if (got.ticket.state() === 'ended') return false;
    const what = got.target.compare ? 'View' : 'Frame';
    if (got.target.transcoded)
      this.o.toast(`${what} copied with transcoded pixels. For the original, see About.`, 4000);
    else this.o.toast(`${what} copied`);
    return true;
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
    const ranges = kind === 'clipRange' ? (this.o.clipRanges?.() ?? null) : null;
    if (ranges && ranges.length) {
      const ctx = this.o.context();
      const own = ranges.find((r) => ctx && r.clipId === ctx.clipId) ?? ranges[0];
      this.o.files.requestRange(kind, own ? own.range : null, ranges);
      return true;
    }
    const range = this.o.range(kind);
    if (!range && !promptInHost) {
      this.o.toast('Set an A–B range first (A, B)');
      return false;
    }
    if (kind === 'clipRange' && range && range['native']) {
      this.o.refuse?.(range);
      return false;
    }
    this.o.files.requestRange(kind, range);
    return true;
  }

  /** One at a time, in order. `clipId`: the clip the host exports from; null: the clock tile's when the request arrives. */
  exportGrab(id: number, k: number, clipId: ClipId | null = null): Promise<void> {
    const signal = this.exportAbort.signal;
    const target = clipId ?? this.o.context()?.clipId ?? null;
    const ticket = target === null || this.o.signal.aborted ? null : this.clips.ticket(target, [this.o.signal, signal]);
    const run = (): Promise<void> => this.grabForExport(id, k, ticket, clipId !== null, signal);
    this.chain = this.chain.then(run, run);
    return this.chain;
  }

  cancelExport(): void {
    this.exportAbort.abort();
    if (!this.o.signal.aborted) this.exportAbort = new AbortController();
  }

  idle(): Promise<void> {
    return this.chain;
  }

  /** Quiet after the end; a toast when the clip changed. */
  private proceed(ticket: CaptureTicket, what: string): boolean {
    const state = ticket.state();
    if (state === 'stale') this.o.toast(`${what} cancelled: the frame changed`, 2000);
    return state === 'live';
  }

  /**
   * Stamps the committed picture and starts its still in one turn: nothing can show in between. The stamp is the one
   * receipt a capture is made from: the pixels asked for, the exact frame's time and the saved name. Before the clip's
   * first picture there is no stamp and nothing to take yet: 'none'.
   * `answered`: the picture an export's landing put on stage; a different picture on screen now (even one with the
   * same frame number) is never taken: 'moved'.
   */
  private take(
    clipId: ClipId,
    answered?: PictureIdentity,
  ): { stamp: Named; pic: Promise<Picture | null> } | 'moved' | 'none' | null {
    const { still } = this.o.engine;
    const stamp = this.o.pictures.stamp(clipId, 'display-rgb');
    if (!still) return null;
    if (answered && !(stamp && samePicture(stamp, answered))) return 'moved';
    if (!named(stamp)) return 'none';
    let pic: Promise<Picture | null>;
    try {
      pic = Promise.resolve(still(stamp));
    } catch (e) {
      pic = Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
    return { stamp, pic };
  }

  /**
   * Why the stamped picture gave no still, said once: only its quick still shows, or another picture replaced it.
   * Quiet otherwise (the exact frame's own failure is already on screen).
   */
  private refused(stamp: Named, what: string): void {
    const now = this.o.pictures.stamp(stamp.clip, stamp.kind);
    if (!now) return;
    if (!samePicture(now, stamp)) this.o.toast(`${what} cancelled: the frame changed`, 2000);
    else if (now.provisional) this.o.toast(`${what} cancelled: the frame is still loading`, 2000);
  }

  /**
   * Resolves once the ticket's clip has a committed picture, the ticket is no longer live, or FIRST_PICTURE_WAIT_MS
   * passed. It looks through the read boundary instead of listening to one decoder: the clip's decoder can be replaced
   * while it waits, and the first picture is then the new decoder's.
   */
  private firstPicture(ticket: CaptureTicket): Promise<void> {
    const { timers, pictures, signal } = this.o;
    return new Promise((resolve) => {
      let waited = 0;
      let timer: number | undefined;
      const end = (): void => {
        timers.clearTimeout(timer);
        signal.removeEventListener('abort', end);
        resolve();
      };
      const look = (): void => {
        if (!ticket.live() || waited >= FIRST_PICTURE_WAIT_MS || pictures.stamp(ticket.clipId, 'display-rgb')) end();
        else {
          waited += FIRST_PICTURE_POLL_MS;
          timer = timers.setTimeout(look, FIRST_PICTURE_POLL_MS);
        }
      };
      signal.addEventListener('abort', end, { once: true });
      look();
    });
  }

  /** The still and its name are the stamped picture's: stepping or seeking meanwhile relabels nothing. */
  private async grab(clipId: ClipId | undefined, what: string): Promise<Grabbed | null> {
    const target: CaptureTarget | null = this.o.context(clipId);
    if (!target || this.o.signal.aborted) return null;
    if (!this.o.engine.still) {
      this.o.toast('Frames cannot be saved from this video');
      return null;
    }
    const ticket = this.clips.ticket(target.clipId, [this.o.signal]);
    if (!ticket) return null;
    let taken = this.take(target.clipId);
    if (taken === 'none') {
      await this.firstPicture(ticket);
      if (!this.proceed(ticket, what)) return null;
      taken = this.take(target.clipId);
    }
    if (taken === 'none') this.o.toast(`${what} cancelled: no frame to ${what.toLowerCase()} yet`, 2000);
    if (!taken || taken === 'moved' || taken === 'none') return null;
    const { stamp } = taken;
    const pic = await taken.pic.catch((e: unknown) => {
      this.o.log?.(`snapshot failed: ${errText(e)}`);
      return null;
    });
    if (!this.proceed(ticket, what)) return null;
    // A later picture of the same clip and sink does not spoil a still already taken; a replaced decoder does.
    if (!this.o.pictures.sameSource(stamp)) {
      this.o.toast(`${what} cancelled: the frame changed`, 2000);
      return null;
    }
    if (!pic) {
      this.refused(stamp, what);
      return null;
    }
    const data = await bytesOf(pic).catch(() => null);
    if (!this.proceed(ticket, what) || !data) return null;
    return { frame: stamp.frame, data, target, ticket };
  }

  private async grabForExport(
    id: number,
    k: number,
    ticket: CaptureTicket | null,
    named: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const go = (t: CaptureTicket): boolean => {
      const state = t.state();
      if (state === 'stale') throw new Error(STALE_GRAB);
      return state === 'live';
    };
    try {
      if (!ticket) throw new Error(named ? STALE_GRAB : 'no video');
      if (!go(ticket)) return;
      this.o.beforeSnapshot?.('export');
      const landing = await this.landFrame(ticket.clipId, k, signal);
      if (!go(ticket)) return;
      if (landing.kind === 'interrupted') {
        if (landing.reason === 'aborted') return;
        throw new Error(landing.reason === 'superseded' ? SUPERSEDED_GRAB : `frame ${k + 1} did not show`);
      }
      if (!landing.receipt) throw new Error('no picture');
      const taken = this.take(ticket.clipId, landing.receipt);
      if (taken === 'moved') throw new Error(SUPERSEDED_GRAB);
      if (!taken || taken === 'none') throw new Error('no picture');
      const pic = await taken.pic;
      if (!go(ticket)) return;
      if (!this.o.pictures.sameSource(taken.stamp)) throw new Error(STALE_GRAB);
      if (!pic) throw new Error('no picture');
      const data = await bytesOf(pic);
      if (!go(ticket)) return;
      this.o.files.answerFrame({ id, frame: landing.frame, data });
    } catch (e) {
      if (!signal.aborted && !this.o.signal.aborted) this.o.files.answerFrame({ id, frame: k, error: errText(e) });
    }
  }

  /**
   * Resolves this request's landing, or its interruption: timed out after EXPORT_FRAME_TIMEOUT_MS, aborted, or dropped
   * when the landing failed. The landing's own signal ends with the answer: a timed-out wait leaves nothing listening.
   */
  private landFrame(clipId: ClipId, k: number, signal: AbortSignal): Promise<ExportLanding> {
    this.o.pause(clipId);
    const land = this.o.engine.landFrame;
    if (!land) return Promise.reject(new Error('cannot show frames'));
    const { timers } = this.o;
    const wait = new AbortController();
    return new Promise((resolve) => {
      let done = false;
      const finish = (answer: ExportLanding): void => {
        if (done) return;
        done = true;
        timers.clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        wait.abort();
        resolve(answer);
      };
      const cancel = (): void => finish(ABORTED);
      const timer = timers.setTimeout(() => finish(TIMED_OUT), EXPORT_FRAME_TIMEOUT_MS);
      signal.addEventListener('abort', cancel, { once: true });
      Promise.resolve()
        .then(() => land(clipId, k, { signal: wait.signal }))
        .then(finish, () => finish(DROPPED));
    });
  }
}
