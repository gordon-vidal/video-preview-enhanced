import type { Clock } from './clock';
import { factsOf, type Decoder, type DecoderPhase as Phase } from './decoder-port';
import { clockIdOf } from './sync';
import type { TilePlayback } from './tile-playback';
import type * as timeline from './timeline';
import type * as transport from './transport';
import type { PositionRequest } from './operation-queue';

export interface TabIntent {
  readonly tiles: readonly string[];
  readonly clockId?: string | null;
  readonly frame: number;
  readonly maxFrame: number;
  readonly playing: boolean;
  readonly fps: number;
}

export type CommitKind = 'change' | 'presentation' | 'play' | 'restart' | 'prefs';
export type Reconcile = {
  frame?: number;
  playing?: boolean;
  tick?: boolean;
  now?: number;
  record?: boolean;
  force?: boolean;
  seek?: boolean;
  /** Pictures a paused single video steps from the one it shows, instead of seeking to `frame`. */
  steps?: number | null;
  /** A restored decoder's position (where it was, then the steps taken while it opened) instead of `frame`'s. */
  position?: PositionRequest | null;
  ids?: readonly string[];
};

export interface Options {
  clock: Clock;
  targetOf(tab: TabIntent, id: string, frame?: number): number | null;
  sharedFrameOf(tab: TabIntent, id: string, frame: number): number;
  offsetOf(tab: TabIntent, id: string): Parameters<typeof timeline.offsetSeconds>[0];
  rateNow(): number;
  effectiveLoop(tab: TabIntent): boolean;
  loopRangeOf?(tab: TabIntent): timeline.TimelineLoop | null;
  abRangeOf?(tab: TabIntent): timeline.TimelineLoop | null;
  soundIdNow(): string | null;
  scheduleTick(): void;
  log(message: string): void;
  afterTileTick?(id: string, port: Decoder, shown: boolean): void;
  onRestored?(id: string, tab: TabIntent): void;
  timeouts?: {
    readonly openingMs?: number;
    readonly holdingMs?: number;
    readonly ackMs?: number;
    readonly maxPrerollAttempts?: number;
  };
}

export interface PlayerState {
  shown: Record<string, number | null>;
  phase: Phase;
  endReason?: transport.EndReason;
  landedGen: Record<string, number | null>;
  target: Record<string, number | null>;
  /** Owed frames: the settle and busy signal. */
  loading: string[];
  /** Tiles in `loading` already showing a quick preview of their target. */
  previewed: string[];
  behind: string[];
  outOfRange: Record<string, boolean>;
  lagging: string | null;
  settled: boolean;
  busy: boolean;
  owesFrame: boolean;
}

export type EndInfo = { natural?: boolean; stopped?: boolean; reason?: transport.EndReason };
export interface Events {
  state: PlayerState;
  discontinuity: { id: string; target: number };
  ended: { id: string; info?: EndInfo };
  landed: { id: string; gen: number };
  intent: { frame: number; id: string };
  error: { id: string; error: unknown };
}

export const presented = (p: Decoder | undefined) => factsOf(p).presented;
export const seekPending = (p: Decoder) => factsOf(p).pendingSeek;
export const decoderBusy = (p: Decoder) => factsOf(p).busy;
export const playingOf = (p: Decoder) => factsOf(p).playing;
/** The presentation time of the picture `p` shows, when that picture is `frame`. */
export function shownPts(p: Decoder, frame: number): number | undefined {
  if (factsOf(p).shown !== frame) return undefined;
  const t = p.syncState().shownT;
  return t === null ? undefined : t;
}
/** A paused single video steps by pictures from the one it shows; anything else (`now`: a failed tile) seeks. */
export function positionAt(t: TabIntent, frame: number | null, steps?: number | null, now = false) {
  if (frame === null) return null;
  const step = steps && t.tiles.length < 2 && !t.playing && !now;
  return step ? ({ kind: 'step', delta: steps, frame } as const) : ({ kind: 'seek', frame, now } as const);
}
function inSlot(p: Decoder, frame: number, pts: number): boolean {
  try {
    const at = p.frameSeekTime(frame);
    return Math.abs(p.rel(pts) - at) <= Math.abs(p.frameSeekTime(frame + 1) - at);
  } catch {
    return false;
  }
}
/** A picture's time from another decoder only where it falls in its frame's slot here: time bases can differ. */
export function fitPosition(pos: PositionRequest | null, p: Decoder): PositionRequest | null {
  if (pos?.kind !== 'seek' || pos.pts === undefined || inSlot(p, pos.frame, pos.pts)) return pos;
  const { pts: _, ...byFrame } = pos;
  return byFrame;
}
/** A paused single video's frame: a decoder replacing its own reopens on the exact picture it shows there. */
export function restingAt(
  t: TabIntent | undefined,
  id: string,
  time: { decoderTarget(t: TabIntent, id: string, frame: number): number | null },
): number | null {
  return t && !t.playing && t.tiles.length < 2 && t.tiles.includes(id) ? time.decoderTarget(t, id, t.frame) : null;
}
export const openingAt = (t: TabIntent | null | undefined, target: (t: TabIntent) => number | null) =>
  t ? positionAt(t, target(t)) : null;
export const frameOf = (p: Decoder) => factsOf(p).frame;
export const atEnd = (p: Decoder) => {
  const f = factsOf(p);
  return f.frames > 1 && f.frame >= f.frames - 1;
};
export const tabClockId = (t: TabIntent): string => clockIdOf(t.tiles, t.clockId) ?? '';

/** The core's tiles by id, with the reads every part of the core asks of them. */
export class TileSet extends Map<string, TilePlayback> {
  portOf(id: string): Decoder | undefined {
    return this.get(id)?.port ?? undefined;
  }
  failed(id: string): boolean {
    return this.get(id)?.failed === true;
  }
  waiting(id: string): boolean {
    return this.get(id)?.waiting === true;
  }

  visible(t: TabIntent): readonly (readonly [string, Decoder])[] {
    return t.tiles.flatMap((id) => {
      const p = this.portOf(id);
      return p ? [[id, p] as const] : [];
    });
  }
}
