// Subtitle cues as the overlay draws them: styled text, or the pictures of PGS / DVB / DVD tracks.

/** One run of text with one style. `c` is a CSS colour ('' = the overlay's). */
export interface StyledRun {
  readonly text: string;
  readonly i: boolean;
  readonly b: boolean;
  readonly u: boolean;
  readonly s: boolean;
  readonly c: string;
}

export type CueLine = readonly StyledRun[];

/** Fractions of the picture, anchored by the cue's numpad alignment. */
export interface CuePosition {
  readonly x: number;
  readonly y: number;
}

export interface TextCue {
  readonly kind: 'text';
  readonly start: number;
  readonly end: number;
  readonly lines: readonly CueLine[];
  /** Numpad alignment 1..9 (2 = bottom centre). */
  readonly an: number;
  readonly pos: CuePosition | null;
  /** Font size relative to the dialogue style (ASS). */
  readonly scale: number;
  readonly layer: number;
}

/** A palette picture in the subtitle canvas: `bitmap` holds w*h palette indices, `palette` 0xAARRGGBB words. */
export interface BitmapRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly bitmap: ArrayLike<number>;
  readonly palette: ArrayLike<number>;
}

export interface BitmapCue {
  readonly kind: 'bitmap';
  readonly start: number;
  /** null: the stream gives no end (PGS); the next picture ends it. */
  readonly end: number | null;
  /** Empty: a clearing cue. */
  readonly rects: readonly BitmapRect[];
  /** The subtitle canvas [w, h], stretched over the whole picture. */
  readonly frame: readonly [number, number];
  /** The contiguous read the cue belongs to (a seek or track switch starts a new one). */
  readonly span: number;
  /** The decoder worker's generation that read it. */
  readonly gen: number;
}

export type Cue = TextCue | BitmapCue;

export const cueText = (cue: TextCue): string => cue.lines.map((l) => l.map((r) => r.text).join('')).join('\n');
