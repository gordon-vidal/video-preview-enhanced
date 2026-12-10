import type { SubtitleSession } from '../session/subtitles/SubtitleSession';
import type { ClientRect, SubtitleFrame } from './SubtitleOverlay';

export type SubtitleSource = Pick<
  SubtitleSession,
  'state' | 'setClip' | 'setActive' | 'cuesAt' | 'next' | 'toggle' | 'adjustDelay'
>;

export interface SubtitleLayer {
  render(frame: SubtitleFrame): void;
  hide(): void;
}

/** What one tile shows now: null in Compare (captions show on a single video only). */
export interface SubtitleShot {
  readonly clipId: string;
  /** Seconds of the frame on screen. */
  readonly seconds: number;
}

/** The decoder's bitmap subtitle clock and picture box, when it has them. */
export interface SubtitleEngine {
  readonly subtitleFrame: ((clipId: string) => { readonly seconds?: number; readonly gen?: number } | null) | null;
  readonly subtitlePicture: (() => ClientRect | null) | null;
}

export interface SubtitleViewOptions {
  readonly subs: SubtitleSource;
  /** null without the #subs layer: the session still answers keys and the menu. */
  readonly layer: SubtitleLayer | null;
  readonly engine: SubtitleEngine;
  readonly signal: AbortSignal;
  readonly shot: () => SubtitleShot | null;
  /** The shown picture of `clipId` in client pixels, or null when none shows. */
  readonly picture: (clipId: string) => ClientRect | null;
  readonly stage: () => ClientRect;
  /** Controls over the picture's bottom edge (bar, the Subtitles popover) and the gap to keep above each. */
  readonly covers: () => readonly { readonly rect: DOMRect | null; readonly gap: number }[];
  /** Captions left the screen (Compare): their menu closes. */
  readonly onInactive: () => void;
  /** C with no subtitle chosen opens or closes the Subtitles menu instead. */
  readonly toggleMenu: () => void;
}

const DELAY_KEYS: Readonly<Record<string, number>> = { g: -1, G: -1, h: 1, H: 1 };

/** Captions over the picture, lifted above the controls that cover it, and the caption keys C, V, Shift+V, G, H. */
export class SubtitleView {
  constructor(private readonly o: SubtitleViewOptions) {
    o.signal.addEventListener('abort', () => o.layer?.hide(), { once: true });
  }

  render(): void {
    const { subs, layer } = this.o;
    if (this.o.signal.aborted) return;
    const shot = this.o.shot();
    if (!shot) {
      subs.setActive(false);
      this.o.onInactive();
      layer?.hide();
      return;
    }
    subs.setClip(shot.clipId);
    subs.setActive(true);
    if (!layer) return;
    const st = subs.state.peek();
    if (st.selectedKey === null) {
      layer.hide();
      return;
    }
    const f = st.isBitmap ? (this.o.engine.subtitleFrame?.(shot.clipId) ?? null) : null;
    const bitmapClock = !!f && Number.isFinite(f.seconds);
    const cues = subs.cuesAt(bitmapClock ? Number(f?.seconds) : shot.seconds, f?.gen);
    if (!cues.length) {
      layer.hide();
      return;
    }
    const sr = this.o.stage();
    const picture = this.o.engine.subtitlePicture?.() ?? this.o.picture(shot.clipId);
    const visible =
      sr.width > 0 && sr.height > 0 ? { left: sr.left, top: sr.top, width: sr.width, height: sr.height } : null;
    layer.render({
      cues,
      picture,
      visible,
      liftPx: picture ? this.lift(picture) : 0,
      sizePct: st.sizePct,
      background: st.background,
    });
  }

  toggleCaptions(): void {
    if (this.o.subs.state.peek().ccVisible) this.o.subs.toggle();
    else this.o.toggleMenu();
  }

  /** Single video only; the caller has ruled out typing and modifiers. */
  handleKey(e: Pick<KeyboardEvent, 'key' | 'shiftKey'>): boolean {
    if (this.o.signal.aborted || !this.o.shot()) return false;
    const { subs } = this.o;
    switch (e.key) {
      case 'c':
      case 'C':
        if (e.shiftKey) return false;
        this.toggleCaptions();
        return true;
      case 'v':
        subs.next();
        return true;
      case 'V':
        subs.toggle();
        return true;
      default: {
        const d = DELAY_KEYS[e.key];
        if (d === undefined) return false;
        subs.adjustDelay(d);
        return true;
      }
    }
  }

  /** Pixels the captions move up so no control covers them. */
  private lift(pic: ClientRect): number {
    const bottom = pic.top + pic.height;
    let lift = 0;
    for (const { rect: r, gap } of this.o.covers()) {
      if (r && r.height > 0 && r.top < bottom && r.bottom > pic.top) lift = Math.max(lift, bottom - r.top + gap);
    }
    return lift;
  }
}
