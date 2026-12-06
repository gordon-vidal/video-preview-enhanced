import type { SeekScrubSink } from './input/SeekScrubGesture';
import type { SeekBarMapper, SeekPoint } from './SeekBarMapper';

const DOT = '·';

export interface SeekTipInfo {
  /** 0: unknown yet. */
  readonly frames: number;
  readonly fps: number;
  readonly duration: number;
  /** Compare: the clock tile's letter. */
  readonly letter?: string;
  formatTime(seconds: number): string;
}

export interface SeekTipOptions {
  readonly seek: HTMLInputElement;
  readonly tip: HTMLElement;
  readonly mapper: SeekBarMapper;
  getInfo(): SeekTipInfo | null;
  onPoint?(seconds: number, scrubbing: boolean, place: { px: number; width: number }): void;
  onHide?(immediate: boolean): void;
}

/** `frame` is 0-based; the tip shows it 1-based. */
export function formatSeekTip(o: { letter?: string; timeText: string; frame?: number }): string {
  const head = o.letter ? `${o.letter} ${o.timeText}` : o.timeText;
  return o.frame !== undefined && Number.isFinite(o.frame) ? `${head} ${DOT} #${o.frame + 1}` : head;
}

export function formatSeekAria(o: { letter?: string; timeText: string; durText: string; frame?: number }): string {
  const head = `${o.letter ? `${o.letter} ` : ''}${o.timeText} of ${o.durText}`;
  return o.frame !== undefined && Number.isFinite(o.frame) ? `${head}, frame ${o.frame + 1}` : head;
}

/** The seek bar's hover tip: time and frame of the point under the pointer, or of the slider while scrubbing. */
export class SeekTip implements SeekScrubSink {
  constructor(private readonly o: SeekTipOptions) {}

  showAt(clientX: number, scrubbing: boolean): void {
    const info = this.o.getInfo();
    if (!info) return;
    const pt = this.o.mapper.fromClientX(clientX, this.o.seek.getBoundingClientRect(), info);
    if (pt) this.render(info, pt, scrubbing);
  }

  showValue(): void {
    const info = this.o.getInfo();
    if (!info) return;
    const pt = this.o.mapper.fromValue(this.o.seek.value, info, this.o.seek.getBoundingClientRect().width);
    if (pt) this.render(info, pt, true);
  }

  /** A label of its own at the pointer, as an A–B pin drag shows. */
  showLabel(text: string, clientX: number): void {
    const { tip, seek } = this.o;
    const r = seek.getBoundingClientRect();
    tip.textContent = text;
    tip.style.left = `${this.o.mapper.clampTipX(clientX - r.left, r.width)}px`;
    tip.hidden = false;
  }

  hideLabel(): void {
    this.o.tip.hidden = true;
  }

  hide(immediate: boolean): void {
    this.o.tip.hidden = true;
    this.o.onHide?.(immediate);
  }

  private render(info: SeekTipInfo, pt: SeekPoint, scrubbing: boolean): void {
    const { tip } = this.o;
    tip.textContent = formatSeekTip({ letter: info.letter, timeText: info.formatTime(pt.time), frame: pt.frame });
    tip.style.left = `${this.o.mapper.clampTipX(pt.px, pt.width)}px`;
    tip.hidden = false;
    this.o.onPoint?.(pt.time, scrubbing, { px: pt.px, width: pt.width });
  }
}
