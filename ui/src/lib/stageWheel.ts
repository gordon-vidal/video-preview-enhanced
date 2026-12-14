import { ownsPlayerWheel } from './inputRouter';
import type { SessionCommand, TransportView, WheelPolicy } from './session';
import type { ShortcutJumps } from './shortcuts';
import type { StageGeometry } from './stageGeometry';
import type { StageKind } from './stageKind';
import { stepCommand } from './transport';

export interface StageWheelTarget {
  readonly kind: StageKind;
  /** A tile is held mid-drag: the wheel does nothing then. */
  readonly dragging: boolean;
  readonly transport: Pick<TransportView, 'playing' | 'volume'>;
  readonly jump: Pick<ShortcutJumps, 'wheel' | 'wheelShift'> | undefined;
  /** The bar's step for one notch in `dir`, or null without a step size. */
  barStep(dir: 1 | -1): SessionCommand | null;
  readonly geometry: Pick<StageGeometry, 'zoomAt' | 'overPicture'>;
  execute(command: SessionCommand): void;
}

// Chromium reports a mouse notch as 40 px or more (macOS ticks; Windows sends 100); a trackpad sends a few px per event.
const NOTCH_PX = 40;
// Trackpad events arrive every frame or so; a longer pause ends the gesture.
const GESTURE_GAP_MS = 200;

/** The stage's wheel bindings per host: each sends the same seek as the bar's step buttons and the keys. */
export class StageWheel {
  #sum = 0;
  #last = Number.NEGATIVE_INFINITY;

  handle(event: WheelEvent, policy: WheelPolicy, target: StageWheelTarget): void {
    if (target.dragging) {
      event.preventDefault();
      return;
    }
    if (policy === 'browser') this.#browser(event, target);
    else this.#editor(event, target);
  }

  /** Ctrl / Cmd zooms, Shift skips by jump.wheelShift; paused steps, playing sets the volume. */
  #editor(event: WheelEvent, target: StageWheelTarget): void {
    const { kind } = target;
    if (kind !== 'empty' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      target.geometry.zoomAt(event);
      return;
    }
    if (ownsPlayerWheel(event)) return;
    // Chromium on Windows and macOS turns Shift+wheel into a sideways scroll: deltaX, with deltaY 0.
    const delta = event.deltaY || (event.shiftKey ? event.deltaX : 0);
    if (kind === 'empty' || !delta) return;
    event.preventDefault();
    const dir = delta > 0 ? 1 : -1;
    if (event.shiftKey) {
      target.execute(stepCommand(target.jump?.wheelShift ?? 1, dir));
      return;
    }
    const { transport } = target;
    if (transport.playing) {
      const next = Math.round(Math.min(1, Math.max(0, transport.volume - dir * 0.05)) * 100) / 100;
      target.execute({ type: 'setVolume', volume: next });
      target.execute({ type: 'showToast', text: `Volume ${Math.round(next * 100)}% [↑ ↓]`, ms: 1100 });
      return;
    }
    target.execute(pausedStep(target, dir));
  }

  /** Only the plain vertical wheel over a paused picture steps, once per notch; every other wheel is the browser's. */
  #browser(event: WheelEvent, target: StageWheelTarget): void {
    const { deltaX, deltaY } = event;
    if (
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.altKey ||
      ownsPlayerWheel(event) ||
      target.kind === 'empty' ||
      target.transport.playing ||
      !deltaY ||
      Math.abs(deltaX) > Math.abs(deltaY) ||
      !target.geometry.overPicture(event)
    ) {
      this.#sum = 0;
      return;
    }
    event.preventDefault();
    if (event.timeStamp - this.#last > GESTURE_GAP_MS || Math.sign(this.#sum) !== Math.sign(deltaY)) this.#sum = 0;
    this.#last = event.timeStamp;
    this.#sum += event.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? deltaY : Math.sign(deltaY) * NOTCH_PX;
    if (Math.abs(this.#sum) < NOTCH_PX) return;
    const dir = this.#sum > 0 ? 1 : -1;
    this.#sum = 0;
    target.execute(pausedStep(target, dir));
  }
}

function pausedStep(target: StageWheelTarget, dir: 1 | -1): SessionCommand {
  return target.barStep(dir) ?? stepCommand(target.jump?.wheel ?? 'frame', dir);
}
