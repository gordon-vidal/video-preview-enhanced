import { computed, signal, type ReadonlySignal } from '@preact/signals-core';
import type { AbEnd, AbMarkView, AbRangeView } from './contracts';

interface Marks {
  readonly a: AbMarkView | null;
  readonly b: AbMarkView | null;
}

const ordered = (m: Marks): Marks => (m.a && m.b && m.b.frame <= m.a.frame ? { a: m.b, b: m.a } : m);

/** A-B loop marks (media/abloop.js semantics): B before A swaps them; reaching B while playing goes back to A. */
export class AbRangeManager {
  private readonly marks = signal<Marks>({ a: null, b: null });
  readonly view: ReadonlySignal<AbRangeView> = computed(() => {
    const { a, b } = this.marks.value;
    return { a, b, isRange: a !== null && b !== null };
  });

  /** The A / B key: sets that end at `mark`, or clears it when already set. */
  toggle(end: AbEnd, mark: AbMarkView): void {
    const m = this.marks.peek();
    this.marks.value = ordered({ ...m, [end]: m[end] ? null : mark });
  }

  set(end: AbEnd, mark: AbMarkView): void {
    this.marks.value = ordered({ ...this.marks.peek(), [end]: mark });
  }

  clear(): void {
    if (this.isSet()) this.marks.value = { a: null, b: null };
  }

  isSet(): boolean {
    const m = this.marks.peek();
    return m.a !== null || m.b !== null;
  }

  /** The frame to go back to once playback reached B (A, or the start without A); null otherwise. */
  wrapTarget(frame: number, playing: boolean): number | null {
    const { a, b } = this.marks.peek();
    return b && playing && frame >= b.frame ? (a ? a.frame : 0) : null;
  }

  /** Where the end of the file sends playback when a range is set (A wins, then the start). */
  endTarget(): number | null {
    const { a, b } = this.marks.peek();
    if (a) return a.frame;
    return b ? 0 : null;
  }

  /** Keeps the marks inside a clock with `maxFrame` (a shorter clip took over). */
  clampTo(maxFrame: number, fps: number): void {
    const fix = (m: AbMarkView | null): AbMarkView | null =>
      (m && m.frame > maxFrame ? { frame: maxFrame, time: maxFrame / fps } : m);
    const m = this.marks.peek();
    const next = { a: fix(m.a), b: fix(m.b) };
    if (next.a !== m.a || next.b !== m.b) this.marks.value = ordered(next);
  }
}
