import { performanceClock, type Clock } from './input/clock';
import { RateWheel, type RateWheelSink } from './input/RateWheel';
import { RatioHandle, type RatioHandleSink } from './input/RatioHandle';
import { SeekScrubGesture, type SeekScrubBinding, type SeekScrubSink } from './input/SeekScrubGesture';
import { StageGestures, type StageGestureBinding, type StageGestureSink } from './input/StageGestures';
import { TileGestures, type TileGestureBinding, type TileGestureSink } from './input/TileGestures';
import { linkedSignal } from './input/linkedSignal';

type KeyStroke = Pick<KeyboardEvent, 'key'> &
  Partial<Pick<KeyboardEvent, 'shiftKey' | 'ctrlKey' | 'metaKey' | 'altKey'>>;

function command<const A extends string>(action: A): { action: A };
function command<const A extends string, T>(action: A, arg: T): { action: A; arg: T };
function command(action: string, arg?: unknown) {
  return arg === undefined ? { action } : { action, arg };
}

export function keyCommand(e: KeyStroke, o: { altGr?: boolean } = {}) {
  if (e.metaKey || (!o.altGr && (e.ctrlKey || e.altKey))) return null;
  const shift = !!e.shiftKey;
  switch (e.key) {
    case ' ': case 'k': case 'K': return command('playPause');
    case 'j': case 'J': return command('skip', -10);
    case 'l': case 'L': return command('skip', 10);
    case 'ArrowLeft': return command('jump', { dir: -1, shift });
    case 'ArrowRight': return command('jump', { dir: 1, shift });
    case ',': return command('prevFrame');
    case '.': return command('nextFrame');
    case '<': case '[': return command('rateStep', -1);
    case '>': case ']': return command('rateStep', 1);
    case 'ArrowUp': return command('volumeStep', 0.05);
    case 'ArrowDown': return command('volumeStep', -0.05);
    case 'Home': return command('home');
    case 'End': return command('end');
    case 'm': case 'M': return command('mute');
    case 'r': case 'R': return command('loop');
    case 'f': case 'F': return command('fullscreen');
    case 'N': return shift ? command('nextVideo') : null;
    case 'P': return shift ? command('prevVideo') : null;
    case 'a': case 'A': return command('setA');
    case 'b': case 'B': return command('setB');
    case 'Backspace': return command('clearAB');
    case 't': case 'T': return command('copyTime');
    case 'z': case 'Z': return shift ? null : command('cyclePicture');
    case '+': case '=': return command('plus');
    case '-': case '_': return command('minus');
    case 'i': case 'I': return shift ? null : command('info');
    case 's': case 'S': return command('saveFrame');
    case 'c': case 'C': return shift ? null : command('cc');
    case 'w': case 'W': return shift ? null : command('scopes');
    case 'x': case 'X': return shift ? null : command('swap');
    case 'D': return shift ? command('capture') : null;
    case '?': return command('keys');
    case 'Escape': return command('escape');
    default: return /^[0-9]$/.test(e.key) ? command('seekTenth', Number(e.key)) : null;
  }
}

type Shortcut = NonNullable<ReturnType<typeof keyCommand>>;
type ModifiedShortcut =
  | { action: 'ctrlJump'; arg: -1 | 1 }
  | { action: 'copyFrame' }
  | { action: 'gotoBox' };

export type DesktopShortcut = Shortcut | ModifiedShortcut;

interface Disposable {
  dispose(): void;
}

interface KeyboardRouting {
  ownsKey(event: KeyboardEvent): boolean;
  handleToolKey(event: KeyboardEvent): boolean;
  dispatch(command: DesktopShortcut, event: KeyboardEvent): boolean;
  onUnhandledEscape(event: KeyboardEvent): void;
}

export interface BarSurface {
  readonly seek: HTMLElement;
  readonly rate?: HTMLElement | null;
  /** Gets the release of a scrub that ends off the bar. */
  readonly win: EventTarget;
  /** The bar's own lifetime: the binding also ends with it, before the adapter is disposed. */
  readonly signal?: AbortSignal;
}

export interface BarSink {
  readonly scrub: SeekScrubSink;
  readonly rateWheel?: RateWheelSink;
}

export interface StageSurface {
  readonly stage: HTMLElement;
  readonly splitter?: HTMLElement | null;
  readonly divider?: HTMLElement | null;
  /** Gets the Esc that cancels a pan. */
  readonly win: EventTarget;
}

export interface StageSink extends StageGestureSink {
  readonly splitter?: RatioHandleSink;
  readonly divider?: RatioHandleSink;
}

export interface StageBinding extends StageGestureBinding {
  /** A pan or a handle drag just ended: the click that ends it is not a tile click. */
  wasRecentDrag(): boolean;
}

export interface TileSurface {
  readonly stage: HTMLElement;
  readonly cells: HTMLElement;
  /** Gets the Esc that cancels a drag. */
  readonly win: EventTarget;
}

export interface IInputAdapter extends Disposable {
  bindKeyboard(target: EventTarget, routing: KeyboardRouting): void;
  bindBar(surface: BarSurface, sink: BarSink): SeekScrubBinding | null;
  bindStage(surface: StageSurface, sink: StageSink): StageBinding | null;
  bindTiles(surface: TileSurface, sink: TileGestureSink): TileGestureBinding | null;
}

export interface DesktopInputOptions {
  readonly now?: Clock;
}

/** Desktop keys, pointer and wheel: DOM events in, commands to the sinks out. dispose() ends every binding so far; the
 * adapter can bind again for the next mount. */
export class DesktopInputAdapter implements IInputAdapter {
  private lifetime = new AbortController();
  private readonly now: Clock;

  constructor(options: DesktopInputOptions = {}) {
    this.now = options.now ?? performanceClock;
  }

  bindBar(surface: BarSurface, sink: BarSink): SeekScrubBinding {
    const signal = surface.signal ? linkedSignal(this.lifetime.signal, surface.signal) : this.lifetime.signal;
    if (surface.rate && sink.rateWheel) new RateWheel(surface.rate, sink.rateWheel, signal);
    return new SeekScrubGesture(surface.seek, surface.win, sink.scrub, signal);
  }

  bindStage(surface: StageSurface, sink: StageSink): StageBinding {
    const { signal } = this.lifetime;
    const handles = [
      surface.splitter && sink.splitter
        ? new RatioHandle(surface.splitter, sink.splitter, { dragClass: 'dragging', guard: 'release' }, this.now, signal) : null,
      surface.divider && sink.divider
        ? new RatioHandle(surface.divider, sink.divider, { guard: 'move' }, this.now, signal) : null,
    ];
    const gestures = new StageGestures(surface.stage, surface.win, sink, this.now, signal);
    return {
      panning: () => gestures.panning(),
      wasRecentPan: (at) => gestures.wasRecentPan(at),
      cancel: () => gestures.cancel(),
      wasRecentDrag: () => gestures.wasRecentPan() || handles.some((h) => !!h && h.wasRecentDrag()),
    };
  }

  bindTiles(surface: TileSurface, sink: TileGestureSink): TileGestureBinding {
    return new TileGestures(surface.stage, surface.cells, surface.win, sink, this.now, this.lifetime.signal);
  }

  bindKeyboard(target: EventTarget, routing: KeyboardRouting): void {
    target.addEventListener('keydown', (event) => this.handleKey(event as KeyboardEvent, routing), { signal: this.lifetime.signal });
  }

  dispose(): void {
    const ended = this.lifetime;
    this.lifetime = new AbortController();
    ended.abort();
  }

  private handleKey(event: KeyboardEvent, routing: KeyboardRouting): void {
    const escape = event.key === 'Escape';
    if (routing.ownsKey(event) || (escape && event.defaultPrevented)) return;

    const modified = this.modifiedShortcut(event);
    if ((modified && routing.dispatch(modified, event)) || routing.handleToolKey(event)) {
      event.preventDefault();
      return;
    }
    const shortcut = keyCommand(event, { altGr: event.getModifierState?.('AltGraph') });
    if (shortcut && routing.dispatch(shortcut, event)) event.preventDefault();
    else if (escape) routing.onUnhandledEscape(event);
  }

  private modifiedShortcut(event: KeyboardEvent): ModifiedShortcut | null {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return null;
    switch (event.key) {
      case 'ArrowLeft': return { action: 'ctrlJump', arg: -1 };
      case 'ArrowRight': return { action: 'ctrlJump', arg: 1 };
      case 'c': case 'C': return { action: 'copyFrame' };
      case 'g': case 'G': return { action: 'gotoBox' };
      default: return null;
    }
  }
}
