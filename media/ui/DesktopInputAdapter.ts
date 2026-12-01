import { releaseAll } from '../session/release';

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

interface SeekHoverOptions {
  seekEl: HTMLInputElement;
  tipEl: HTMLElement;
  thumbCanvas?: HTMLCanvasElement;
  win: Window;
  mapper?: import('./SeekBarMapper').SeekBarMapper;
  getInfo(): { frames: number; fps: number; duration: number; letter?: string; formatTime(time: number): string };
  onThumbnail?: (time: number, canvas: HTMLCanvasElement, scrubbing: boolean, place: { px: number; width: number }) => void;
  onThumbnailLeave(immediate: boolean): void;
}

interface StageGestureOptions {
  stage: HTMLElement;
  win: Window;
  isPlaying(): boolean;
  isZoomed(): boolean;
  isBlocked(): boolean;
  getZoom(): number;
  onStepWheel(direction: number, shift: boolean): void;
  onZoomWheel(factor: number, clientX: number, clientY: number): void;
  onPanStart(start: { clientX: number; clientY: number }): boolean;
  onPanMove(dx: number, dy: number): void;
}

interface SeekHoverBinding {
  cancel(immediate?: boolean): void;
}

interface StageGestureBinding {
  cancel(): void;
  wasRecentPan(): boolean;
}

interface DesktopGestures {
  bindSeekHover(options: SeekHoverOptions): SeekHoverBinding & Disposable;
  bindStageWheelAndPan(options: StageGestureOptions): StageGestureBinding & Disposable;
}

export interface IInputAdapter extends Disposable {
  bindKeyboard(target: EventTarget, routing: KeyboardRouting): void;
  bindSeekHover(options: SeekHoverOptions): SeekHoverBinding | null;
  bindStageGestures(options: StageGestureOptions): StageGestureBinding | null;
}

export class DesktopInputAdapter implements IInputAdapter {
  private readonly bindings: Disposable[] = [];

  constructor(private readonly gestures?: DesktopGestures) {}

  bindSeekHover(options: SeekHoverOptions): SeekHoverBinding | null {
    if (!this.gestures) return null;
    const binding = this.gestures.bindSeekHover(options);
    this.bindings.push(binding);
    return binding;
  }

  bindStageGestures(options: StageGestureOptions): StageGestureBinding | null {
    if (!this.gestures) return null;
    const binding = this.gestures.bindStageWheelAndPan(options);
    this.bindings.push(binding);
    return binding;
  }

  bindKeyboard(target: EventTarget, routing: KeyboardRouting): void {
    const onKey = (event: Event) => this.handleKey(event as KeyboardEvent, routing);
    target.addEventListener('keydown', onKey);
    this.bindings.push({ dispose: () => target.removeEventListener('keydown', onKey) });
  }

  dispose(): void {
    releaseAll(this.bindings.splice(0).map((binding) => () => binding.dispose()));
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
