import type { Clock } from './clock';
import { factsOf, type Decoder, type DecoderPhase as Phase, type PortReceipt } from './decoder-port';
import { clockIdOf } from './sync';
import type { TilePlayback } from './tile-playback';
import type * as timeline from './timeline';
import type * as transport from './transport';

export interface TabIntent {
  readonly tiles: readonly string[];
  readonly clockId?: string | null;
  readonly frame: number;
  readonly maxFrame: number;
  readonly playing: boolean;
  readonly fps: number;
}

/**
 * `retime`: the clock clip's rate or length was learnt; its frame numbers changed, not the picture. `seek`: an explicit
 * seek, which supersedes every step before it, even onto the frame the tab already names.
 */
export type CommitKind = 'change' | 'seek' | 'presentation' | 'play' | 'restart' | 'prefs' | 'retime';
export type Reconcile = {
  frame?: number;
  playing?: boolean;
  tick?: boolean;
  now?: number;
  record?: boolean;
  /** Recorded frames renumber the same pictures: the committed one stays. */
  renumbered?: boolean;
  force?: boolean;
  seek?: boolean;
  /** Not a seek, and the position kept: a tile's steps on their way are not undone by a seek to its stale frame. */
  kept?: boolean;
  /** An explicit seek: it supersedes the steps on their way even onto the frame they predict. */
  explicit?: boolean;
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
  /**
   * `request`: the logical request it answers (requestFrame's), with the receipt of the picture it put on stage (null: a
   * port without pictures). `settled`: nothing more is pending for the tile, so `frame` is where its requests ended.
   */
  landed: {
    id: string;
    gen: number;
    frame: number;
    request: number | null;
    receipt: PortReceipt | null;
    settled: boolean;
  };
  /** The tile's decoder left the core: removed, restarted, failed or disposed. */
  dropped: { id: string };
  intent: { frame: number; id: string };
  error: { id: string; error: unknown };
}

export const presented = (p: Decoder | undefined) => factsOf(p).presented;
export const seekPending = (p: Decoder) => factsOf(p).pendingSeek;
export const decoderBusy = (p: Decoder) => factsOf(p).busy;
export const playingOf = (p: Decoder) => factsOf(p).playing;
export const frameOf = (p: Decoder) => factsOf(p).frame;
/** On the last frame number with no later picture known: two pictures can share that number (dense VFR). */
export const atEnd = (p: Decoder) => {
  const f = factsOf(p);
  return f.frames > 1 && f.frame >= f.frames - 1 && !f.laterPicture;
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
