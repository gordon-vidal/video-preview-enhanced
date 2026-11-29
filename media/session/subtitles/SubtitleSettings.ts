import { signal, type ReadonlySignal, type Signal } from '@preact/signals-core';

export type SubtitleBackground = 'outline' | 'box';

export const SUB_SIZE_MIN = 50;
export const SUB_SIZE_MAX = 250;
export const SUB_SIZE_STEP = 10;
export const SUB_SIZE_DEFAULT = 100;
export const SUB_DELAY_STEP_MS = 50;
const BACKGROUNDS: readonly SubtitleBackground[] = ['outline', 'box'];

/** The look every video shares (the host keeps it with the playback prefs). */
export interface SubtitleLook {
  readonly sizePct: number;
  readonly background: SubtitleBackground;
}

export interface SubtitleSettingsView extends SubtitleLook {
  /** This video's delay: positive shows the subtitles later. */
  readonly delayMs: number;
}

/** A size in percent on the 10 % steps, 50-250; null when it is not a number. */
export function subtitleSizeOf(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  if (!Number.isFinite(n)) return null;
  return Math.max(SUB_SIZE_MIN, Math.min(SUB_SIZE_MAX, Math.round(n / SUB_SIZE_STEP) * SUB_SIZE_STEP));
}

export const subtitleBackgroundOf = (v: unknown): SubtitleBackground | null =>
  ((BACKGROUNDS as readonly unknown[]).includes(v) ? (v as SubtitleBackground) : null);

/**
 * Size and background (shared by all videos: a change goes to `onShare`) and the delay (this video only). Every write
 * is clamped, so no caller can set an out-of-range value.
 */
export class SubtitleSettings {
  private readonly view: Signal<SubtitleSettingsView>;

  constructor(initial: Partial<Record<keyof SubtitleSettingsView, unknown>> = {},
    private readonly onShare: (look: SubtitleLook) => void = () => undefined) {
    this.view = signal({
      sizePct: subtitleSizeOf(initial.sizePct) ?? SUB_SIZE_DEFAULT,
      background: subtitleBackgroundOf(initial.background) ?? 'outline',
      delayMs: typeof initial.delayMs === 'number' && Number.isFinite(initial.delayMs) ? Math.round(initial.delayMs) : 0,
    });
  }

  get state(): ReadonlySignal<SubtitleSettingsView> {
    return this.view;
  }

  adjustSize(steps: number): void { this.setLook({ sizePct: this.view.peek().sizePct + steps * SUB_SIZE_STEP }, true); }
  resetSize(): void { this.setLook({ sizePct: SUB_SIZE_DEFAULT }, true); }
  setBackground(background: SubtitleBackground): void { this.setLook({ background }, true); }

  /** Another page changed the shared look: applied without sharing it again. */
  applyShared(look: Partial<Record<keyof SubtitleLook, unknown>>): void { this.setLook(look, false); }

  adjustDelay(steps: number): void { this.setDelay(this.view.peek().delayMs + steps * SUB_DELAY_STEP_MS); }
  setDelay(ms: number): void {
    const delayMs = Number.isFinite(ms) ? Math.round(ms) : 0;
    if (delayMs !== this.view.peek().delayMs) this.view.value = { ...this.view.peek(), delayMs };
  }

  private setLook(patch: Partial<Record<keyof SubtitleLook, unknown>>, share: boolean): void {
    const prev = this.view.peek();
    const sizePct = patch.sizePct === undefined ? prev.sizePct : subtitleSizeOf(patch.sizePct) ?? prev.sizePct;
    const background = patch.background === undefined ? prev.background : subtitleBackgroundOf(patch.background) ?? prev.background;
    if (sizePct === prev.sizePct && background === prev.background) return;
    // Shared first: the views redraw (and the page publishes its prefs) when the value changes.
    if (share) this.onShare({ sizePct, background });
    this.view.value = { ...prev, sizePct, background };
  }
}
