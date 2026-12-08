// Sizes shared by host layers (decoders, URL sources, viewer); type-only, so any layer may import it.

/** A player view in CSS pixels, as the page reports it. */
export interface ViewSize {
  readonly w: number;
  readonly h: number;
}

/** A decoded frame's size in pixels. */
export interface FrameSize {
  readonly width: number;
  readonly height: number;
}
