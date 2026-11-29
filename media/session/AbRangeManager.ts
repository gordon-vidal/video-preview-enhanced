import { computed, signal, type ReadonlySignal } from '@preact/signals-core';
import type { AbEnd, AbMarkView, AbRangeView } from './contracts';

interface Marks {
  readonly a: AbMarkView | null;
  readonly b: AbMarkView | null;
}

const NO_MARKS: Marks = Object.freeze({ a: null, b: null });

const mark = (frame: number, fps: number): AbMarkView => Object.freeze({ frame, time: frame / fps });

const ordered = (m: Marks): Marks => Object.freeze(m.a && m.b && m.b.frame < m.a.frame ? { a: m.b, b: m.a } : { ...m });

/**
 * A-B loop marks (media/abloop.js semantics): B before A swaps them; reaching B while playing goes back to A (the
 * start without A). A range with nothing between its ends (A on B, or B alone on frame 0) still marks a frame for
 * export but never loops: wrapping to where playback already is would only repeat that frame forever.
 */
export class AbRangeManager {
  private readonly marks = signal<Marks>(NO_MARKS);
  readonly view: ReadonlySignal<Omit<AbRangeView, 'endTarget'>> = computed(() => {
    const { a, b } = this.marks.value;
    return Object.freeze({ a, b, isRange: a !== null && b !== null });
  });

  /** The A / B key: sets that end at `frame`, or clears it when already set. */
  toggle(end: AbEnd, frame: number, fps: number): void {
    const m = this.marks.peek();
    this.marks.value = ordered({ ...m, [end]: m[end] ? null : mark(frame, fps) });
  }

  set(end: AbEnd, frame: number, fps: number): void {
    this.marks.value = ordered({ ...this.marks.peek(), [end]: mark(frame, fps) });
  }

  clear(): void {
    if (this.isSet()) this.marks.value = NO_MARKS;
  }

  isSet(): boolean {
    const m = this.marks.peek();
    return m.a !== null || m.b !== null;
  }

  /** The range loops playback: B is set and lies after where it sends playback back to. */
  loops(): boolean {
    const { a, b } = this.marks.peek();
    return b !== null && b.frame > (a ? a.frame : 0);
  }

  /** The frame to go back to once playback reached B; null otherwise. */
  wrapTarget(frame: number, playing: boolean): number | null {
    const { a, b } = this.marks.peek();
    return this.loops() && b && playing && frame >= b.frame ? (a ? a.frame : 0) : null;
  }

  /** Where the end of the file (`maxFrame`) sends playback back to: a looping range's start, or A alone before it. */
  endTarget(maxFrame: number): number | null {
    const { a, b } = this.marks.peek();
    if (this.loops()) return a ? a.frame : 0;
    return a && !b && a.frame < maxFrame ? a.frame : null;
  }

  /**
   * Another clock: each mark keeps its moment, in the new clock's frames, within its length. `maxFrame` < 0 (no
   * clock) clears.
   */
  retime(fps: number, maxFrame: number): void {
    if (maxFrame < 0) { this.clear(); return; }
    const m = this.marks.peek();
    const fix = (x: AbMarkView | null): AbMarkView | null =>
      (x ? mark(Math.max(0, Math.min(maxFrame, Math.round(x.time * fps))), fps) : null);
    if (m.a || m.b) this.marks.value = ordered({ a: fix(m.a), b: fix(m.b) });
  }
}
