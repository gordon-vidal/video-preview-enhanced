import type { ClipId, LayoutMode, OpenLink, SessionCommand } from './contracts';
import { gotoLinkOf } from './OpenLink';
import { formatClock } from './timeText';

const RESUME_MIN_S = 0.5;
const RESUME_END_MARGIN_S = 1;
const RESUME_TOAST_MS = 2500;
// A stream may never say its length (HLS, a remote file without one): Autoplay must not wait for it forever.
export const RESUME_AUTOPLAY_WAIT_MS = 2000;

/** The clock clip's numbers so far: the probe's until the decoder corrects them; 0 while unknown. */
export interface StartClip {
  readonly clipId: ClipId;
  readonly fps: number;
  readonly frames: number;
  readonly duration?: number;
  /** A live stream: no position to resume. */
  readonly live?: boolean;
}

/** The webview state's saved time: it belongs to one clip. */
export interface PageSavedTime {
  readonly clipId: ClipId;
  readonly seconds: number;
}

/** The late open target the host sends with `sessionState`. */
export interface StartOffer {
  readonly goto?: unknown;
  readonly savedPos?: unknown;
}

export interface StartTargetDeps {
  /** The platform's launch link: the host's goto, else the URL fragment. */
  readonly link: OpenLink | null;
  /** The extension host's saved position, `{ t }` or seconds: the newer one across windows. */
  readonly hostSaved: unknown;
  /** Used only when the host has no saved position. */
  readonly pageSaved: PageSavedTime | null;
  readonly session: { execute(command: SessionCommand): void };
  /** null before the page has a clock clip. */
  readonly clock: () => StartClip | null;
}

export type StartLanding =
  | { readonly kind: 'link'; readonly frame: number }
  | { readonly kind: 'resume'; readonly frame: number; readonly seconds: number }
  | { readonly kind: 'start' };

export interface IStartTarget {
  /** A link decides the start: the page opens paused and Autoplay does not start it. */
  readonly linked: boolean;
  /**
   * How much longer Autoplay waits, `shownMs` after the clock's first picture: forever for a link, at most
   * RESUME_AUTOPLAY_WAIT_MS for a saved position that may still land (it still lands later, once), else 0.
   */
  autoplayWait(shownMs: number): number;
  readonly landed: boolean;
  /** Applies the launch link's layout; called once the view is mounted. */
  begin(): void;
  /** Ignored once the page landed. */
  offer(target: StartOffer): void;
  /**
   * A link while the page is open: before the landing it becomes the start target (a layout-only one only sets the
   * layout), after it lands at once.
   */
  follow(link: OpenLink): StartLanding | null;
  /** Called when the clock shows a picture: lands once, when its numbers are known; null before and after. */
  land(): StartLanding | null;
}

const LAYOUTS: readonly LayoutMode[] = ['grid', 'spotlight', 'split'];
const layoutOf = (mode: string | undefined): LayoutMode | null => LAYOUTS.find((l) => l === mode) ?? null;

function savedSecondsOf(v: unknown): number | null {
  const n =
    typeof v === 'number'
      ? v
      : typeof v === 'object' && v !== null && typeof (v as { t?: unknown }).t === 'number'
        ? (v as { t: number }).t
        : NaN;
  return Number.isFinite(n) ? n : null;
}

function usable(clip: StartClip | null): clip is StartClip {
  return clip !== null && clip.fps > 0 && clip.frames > 1;
}

/** A link beats a saved position; the host's saved position beats the webview's. */
export class StartTarget implements IStartTarget {
  private link: OpenLink | null;
  private hostSaved: number | null;
  private readonly pageSaved: PageSavedTime | null;
  private readonly session: StartTargetDeps['session'];
  private readonly clock: () => StartClip | null;
  private done = false;

  constructor(deps: StartTargetDeps) {
    this.link = deps.link;
    this.hostSaved = savedSecondsOf(deps.hostSaved);
    this.pageSaved = deps.pageSaved;
    this.session = deps.session;
    this.clock = deps.clock;
  }

  get linked(): boolean {
    return this.link !== null;
  }
  get landed(): boolean {
    return this.done;
  }

  autoplayWait(shownMs: number): number {
    if (this.link) return Infinity;
    if (this.done) return 0;
    const clip = this.clock();
    if (clip === null || this.savedFor(clip.clipId) === null) return 0;
    return Math.max(0, RESUME_AUTOPLAY_WAIT_MS - shownMs);
  }

  begin(): void {
    if (this.link) this.applyLayout(this.link);
  }

  offer(target: StartOffer): void {
    if (this.done) return;
    const link = this.link ? null : gotoLinkOf(target.goto);
    if (link) {
      this.link = link;
      this.applyLayout(link);
    }
    const saved = savedSecondsOf(target.savedPos);
    if (saved !== null && this.hostSaved === null) this.hostSaved = saved;
  }

  follow(link: OpenLink): StartLanding | null {
    if (!this.done) {
      this.applyLayout(link);
      if (link.kind === 'layout') return null;
      this.link = link;
      return this.land();
    }
    this.applyLayout(link);
    const clip = this.clock();
    return usable(clip) ? this.goTo(link, clip) : null;
  }

  land(): StartLanding | null {
    if (this.done) return null;
    const clip = this.clock();
    if (clip !== null && !this.link && (clip.live || clip.frames === 1)) {
      this.done = true;
      return { kind: 'start' };
    }
    if (!usable(clip)) return null;
    this.done = true;
    if (this.link) return this.goTo(this.link, clip);
    const seconds = this.savedFor(clip.clipId);
    const frame = seconds === null ? null : resumeFrame(seconds, clip);
    if (seconds === null || frame === null) return { kind: 'start' };
    this.session.execute({ type: 'seekFrame', frame });
    this.session.execute({
      type: 'showToast',
      text: `Resumed at ${formatClock(seconds)} (Home: start)`,
      ms: RESUME_TOAST_MS,
    });
    return { kind: 'resume', frame, seconds };
  }

  private goTo(link: OpenLink, clip: StartClip): StartLanding {
    const frame = linkFrame(link, clip);
    if (frame === null) return { kind: 'start' };
    this.session.execute({ type: 'pause' });
    this.session.execute({ type: 'seekFrame', frame });
    this.session.execute({
      type: 'showToast',
      text: link.kind === 'time' ? formatClock(link.seconds) : `Frame ${frame + 1}`,
    });
    return { kind: 'link', frame };
  }

  private savedFor(clipId: ClipId): number | null {
    return this.hostSaved ?? (this.pageSaved && this.pageSaved.clipId === clipId ? this.pageSaved.seconds : null);
  }

  private applyLayout(link: OpenLink): void {
    const layout = layoutOf(link.mode);
    if (layout) this.session.execute({ type: 'setLayout', layout });
  }
}

function resumeFrame(seconds: number, clip: StartClip): number | null {
  const duration = clip.duration || clip.frames / clip.fps;
  if (!(seconds > RESUME_MIN_S) || seconds >= duration - RESUME_END_MARGIN_S) return null;
  return Math.max(0, Math.min(clip.frames - 1, Math.round(seconds * clip.fps)));
}

/** A time link lands on the picture showing at that time, not the nearest one. */
function linkFrame(link: OpenLink, clip: StartClip): number | null {
  const raw =
    link.kind === 'frame' ? link.frame : link.kind === 'time' ? Math.floor(link.seconds * clip.fps + 1e-6) : NaN;
  return Number.isFinite(raw) ? Math.max(0, Math.min(clip.frames - 1, Math.round(raw))) : null;
}
