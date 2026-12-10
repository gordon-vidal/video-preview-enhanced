import { ownsPlayerWheel } from './inputRouter';
import type { SessionCommand, TransportView } from './session';
import type { NavSize, ShortcutJumps } from './shortcuts';
import type { StageKind } from './stageKind';

/** What the stage's wheel reads and drives, at the moment of the event. */
export interface StageWheelTarget {
  readonly kind: StageKind;
  /** A tile is held mid-drag: the wheel does nothing then. */
  readonly dragging: boolean;
  readonly transport: Pick<TransportView, 'playing' | 'volume'>;
  readonly jump: Pick<ShortcutJumps, 'wheel' | 'wheelShift'> | undefined;
  /** The bar's step for one notch in `dir`, or null without a step size. */
  barStep(dir: 1 | -1): SessionCommand | null;
  zoomAt(event: WheelEvent): void;
  execute(command: SessionCommand): void;
}

function seekBy(target: StageWheelTarget, size: NavSize, dir: 1 | -1): void {
  if (size === 'frame') target.execute({ type: 'step', frames: dir });
  else target.execute({ type: 'skip', seconds: dir * size });
}

/**
 * Ctrl / Cmd + wheel zooms; paused wheel seeks by the bar's step size (jump.wheel only without one); playing wheel
 * adjusts volume with quiet feedback; Shift+wheel always seeks by jump.wheelShift.
 */
export function onStageWheel(event: WheelEvent, target: StageWheelTarget): void {
  if (target.dragging) {
    event.preventDefault();
    return;
  }
  const { kind } = target;
  if (kind !== 'empty' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    target.zoomAt(event);
    return;
  }
  if (ownsPlayerWheel(event)) return;
  // Chromium on Windows and macOS turns Shift+wheel into a sideways scroll: deltaX, with deltaY 0.
  const delta = event.deltaY || (event.shiftKey ? event.deltaX : 0);
  if (kind === 'empty' || !delta) return;
  event.preventDefault();
  const dir = delta > 0 ? 1 : -1;
  if (event.shiftKey) {
    seekBy(target, target.jump?.wheelShift ?? 1, dir);
    return;
  }
  const { transport } = target;
  if (transport.playing) {
    const next = Math.round(Math.min(1, Math.max(0, transport.volume - dir * 0.05)) * 100) / 100;
    target.execute({ type: 'setVolume', volume: next });
    target.execute({ type: 'showToast', text: `Volume ${Math.round(next * 100)}% [↑ ↓]`, ms: 1100 });
    return;
  }
  const step = target.barStep(dir);
  if (step) {
    target.execute(step);
    return;
  }
  seekBy(target, target.jump?.wheel ?? 'frame', dir);
}
