import { Component, render } from 'preact';
import type { ComponentChildren, ComponentType, JSX, VNode } from 'preact';
import {
  AboutIcon, CcIcon, ChevronIcon, CompareIcon, ComparePanelIcon, FullscreenIcon, GridIcon, MutedIcon, NextIcon, PauseIcon,
  PictureIcons, PlayIcon, PrevIcon, ResetSpeedIcon, SettingsIcon, SoundIcon, SplitIcon, SpotlightIcon, SwapIcon, SyncIcon,
} from './barIcons';
import { HOST_BAR, barFrame, barView, sameControls, sameValue } from './barView';
import type { BarButton, BarFacts, BarFormat, BarToggle, BarView, PictureWords } from './barView';
import type { BarSink, BarSurface } from './DesktopInputAdapter';
import { PinDrag } from './input/PinDrag';
import type { PinPoint, PinSide } from './input/PinDrag';
import { PressHold } from './input/PressHold';
import type { SeekScrubBinding } from './input/SeekScrubGesture';
import { SeekBarMapper } from './SeekBarMapper';
import { SeekTip } from './SeekTip';

/** What the host's markup holds, fixed for the page's life. */
export interface BarLayout {
  readonly canCompare: boolean;
  readonly folder: boolean;
}


/** The popovers' openers: the panels say which one is open, the bar draws it. */
export type BarOpener = 'settings' | 'info' | 'rate' | 'tracks' | 'comparePanel' | 'prevSize' | 'nextSize' | 'remoteLive';

export interface BarActions {
  /** A click on a bar button; `button` is the element, for the popovers that open from it. */
  press(name: BarButton, button: HTMLElement): void;
  /** One video: a right-click on the step buttons goes to the folder's previous or next video. */
  sibling(dir: -1 | 1): void;
  volume(value: number): void;
  /** False: no sound to change, the wheel scrolls the page. */
  volumeWheel(dir: 1 | -1): boolean;
  rateWheel(dir: 1 | -1, fine: boolean): void;
  seek(frame: number): void;
  /** A seek drag moved, with thumbnails: the picture waits for the release. */
  seekPreview(): void;
  seekFinish(): void;
  setMark(which: PinSide, frame: number): void;
  markEnd(): void;
}

export interface RangeDragHandle {
  dragging(): boolean;
  stop(): void;
}

/** media/range-drag.js. */
export interface BarRangeDrag {
  bindSeek(input: HTMLInputElement, o: {
    preview(frame: number): void; finish(): void; commit(frame: number): void;
    mapPointer(clientX: number, rect: { left: number; width: number }): number; mapValue(value: string | number): number;
    signal: AbortSignal;
  }): RangeDragHandle;
  bind(input: HTMLInputElement, onEnd: undefined, onStart: undefined, opts: { signal: AbortSignal }): RangeDragHandle;
  wheelStep(input: HTMLElement, onStep: (dir: 1 | -1) => boolean | void): () => void;
}

export interface BarThumbnails {
  show(seconds: number, canvas: HTMLCanvasElement, scrubbing: boolean): void;
  leave(immediate: boolean): void;
}

export interface PlayerBarOptions {
  /** The host's #bar: the bar takes over its markup. */
  readonly root: HTMLElement;
  readonly win: Window;
  readonly actions: BarActions;
  readonly format: BarFormat;
  readonly picture: PictureWords;
  /** Without it the slider seeks on a press and on its own input events, with no drag of its own. */
  readonly rangeDrag?: BarRangeDrag | null;
  readonly input: { bindBar(surface: BarSurface, sink: BarSink): SeekScrubBinding | null };
  readonly thumbnails?: BarThumbnails | null;
}

export interface BarElements {
  readonly seek: HTMLInputElement;
  readonly volume: HTMLInputElement;
  readonly play: HTMLElement;
  readonly prevSize: HTMLElement;
  readonly nextSize: HTMLElement;
  readonly rate: HTMLElement;
  readonly settings: HTMLElement;
  readonly info: HTMLElement;
  readonly tracks: HTMLElement;
  readonly comparePanel: HTMLElement;
  readonly remoteLive: HTMLElement;
  readonly capture: HTMLElement;
}

interface Transient {
  readonly open: ReadonlySet<BarOpener>;
  readonly seeking: boolean;
  readonly volumeHeld: boolean;
  readonly pin: { readonly which: PinSide; readonly left: string } | null;
}

type Handlers = Readonly<Record<BarButton, (e: Event) => void>> & {
  readonly prevMenu: (e: Event) => void;
  readonly nextMenu: (e: Event) => void;
  readonly volumeInput: (e: Event) => void;
};

/** Draws again only when its props changed in value: the bar is drawn on every decoder frame. */
abstract class Pure<P> extends Component<P> {
  shouldComponentUpdate(next: P): boolean {
    return !sameValue(this.props, next);
  }
}

function pure<P>(view: (p: P) => VNode): ComponentType<P> {
  return class extends Pure<P> {
    render(): VNode {
      return view(this.props);
    }
  };
}

const cls = (base: string, flags: Readonly<Record<string, boolean>>): string =>
  Object.keys(flags).reduce((s, k) => (flags[k] ? `${s} ${k}` : s), base);
const tf = (b: boolean): 'true' | 'false' => (b ? 'true' : 'false');
const pressedAttr = (p: boolean | null): 'true' | 'false' | undefined => (p === null ? undefined : tf(p));

interface SeekProps {
  readonly seek: BarView['seek'];
  readonly dragging: boolean;
  /** Preact 11 hands a component's `ref` to it as a prop: the leaf registers itself here. */
  readonly slot: (leaf: FrameLeaf<SeekProps> | null) => void;
}

function setText(el: HTMLElement | null, text: string): void {
  if (!el) return;
  const node = el.firstChild as Text | null;
  if (!node) el.textContent = text;
  else if (node.data !== text) node.data = text;
}

function setAttr(el: HTMLElement, name: string, value: string | null): void {
  if (value === null) {
    if (el.hasAttribute(name)) el.removeAttribute(name);
  } else if (el.getAttribute(name) !== value) el.setAttribute(name, value);
}

/** A leaf drawn on every frame: after its first render it patches its own DOM from new props (against the DOM, so a
 * render in between cannot leave it stale), and PlayerBar patches it directly when nothing else in the bar changed. */
abstract class FrameLeaf<P extends { readonly slot: (leaf: FrameLeaf<P> | null) => void }> extends Component<P> {
  abstract patch(next: P): void;

  componentDidMount(): void {
    this.props.slot(this);
  }

  componentWillUnmount(): void {
    this.props.slot(null);
  }

  /** A change the patch cannot make: Preact draws it. */
  protected reshaped(_next: P): boolean {
    return false;
  }

  shouldComponentUpdate(next: P): boolean {
    if (next.slot !== this.props.slot || this.reshaped(next)) return true;
    this.patch(next);
    return false;
  }

  componentDidUpdate(previous: P): void {
    if (previous.slot !== this.props.slot) {
      previous.slot(null);
      this.props.slot(this);
    }
    this.patch(this.props);
  }
}

class SeekSlider extends FrameLeaf<SeekProps> {
  private el: HTMLInputElement | null = null;
  private readonly ref = (el: HTMLInputElement | null) => { this.el = el; };

  render(): VNode {
    const { seek, dragging } = this.props;
    return (
      <input id="seek" type="range" min="0" max={String(seek.max)} value={dragging ? undefined : String(seek.frame)} step="1"
        aria-label="Position" aria-valuetext={seek.valueText ?? undefined} disabled={seek.disabled || undefined} ref={this.ref} />
    );
  }

  patch({ seek, dragging }: SeekProps): void {
    const el = this.el;
    if (!el) return;
    // max first: the range clamps the value to it.
    const max = String(seek.max);
    if (el.max !== max) el.max = max;
    if (el.disabled !== seek.disabled) el.disabled = seek.disabled;
    setAttr(el, 'aria-valuetext', seek.valueText);
    const value = String(seek.frame);
    if (!dragging && el.value !== value) el.value = value;
  }
}

const Marks = ({ marks }: { marks: BarView['marks'] }) => (
  <div id="abMarks" class={marks.hasRange ? 'has-range' : undefined} hidden={marks.hidden || undefined}
    title="A–B range (loop &amp; export · A / B keys)" style={marks.left ? { left: marks.left, width: marks.width } : undefined} />
);

interface PinProps { readonly which: PinSide; readonly at: string | null; readonly held: string | null }
const Pin = ({ which, at, held }: PinProps) => {
  const W = which.toUpperCase();
  const left = held ?? at;
  return (
    <div id={`ab${W}`} class={held === null ? 'ab-pin' : 'ab-pin dragging'} hidden={at === null || undefined} aria-hidden="true"
      title={`Drag to move range ${which === 'a' ? 'start' : 'end'} (${W})`} style={left ? { left } : undefined}>
      <span>{W}</span>
    </div>
  );
};

interface StepProps {
  readonly dir: 'prev' | 'next';
  readonly step: BarView['step'];
  readonly open: boolean;
  readonly on: Handlers;
}
const StepGroup = ({ dir, step, open, on }: StepProps) => (
  <span class="badgew stepw">
    {dir === 'prev'
      ? <button id="prev" class="ib" title="Previous frame  ," aria-label="Previous frame" aria-keyshortcuts="," onClick={on.prev}
        onContextMenu={on.prevMenu}><PrevIcon /></button>
      : <button id="next" class="ib" title="Next frame  ." aria-label="Next frame" aria-keyshortcuts="." onClick={on.next}
        onContextMenu={on.nextMenu}><NextIcon /></button>}
    <button id={`${dir}Size`} class={cls('badge stepsz mono', { open })} data-default={step.isDefault ? '1' : '0'} title={step.title}
      aria-label={step.label} aria-expanded={tf(open)} aria-controls="panel" onClick={dir === 'prev' ? on.prevSize : on.nextSize}>
      {step.text}
    </button>
  </span>
);

const PlayButton = ({ play, on }: { play: BarView['play']; on: Handlers }) => (
  <button id="play" class={cls('ib wide', { playing: play.playing })} title={play.title} aria-label={play.label}
    aria-keyshortcuts="Space K" onClick={on.play}><PlayIcon /><PauseIcon /></button>
);

interface SoundProps { readonly sound: BarView['sound']; readonly volume: string; readonly held: boolean; readonly on: Handlers }
const Sound = ({ sound, volume, held, on }: SoundProps) => (
  <span class={cls('vol-wrap gap', { 'no-audio': sound.noAudio, dragging: held })}>
    <button id="mute" class={cls('ib', { muted: sound.muted })} title={sound.title} aria-label={sound.label}
      aria-pressed={pressedAttr(sound.pressed)} aria-keyshortcuts="M" disabled={sound.noAudio || undefined} onClick={on.mute}>
      <SoundIcon /><MutedIcon />
    </button>
    <span class="vol-slide">
      <input id="volume" class="range" type="range" min="0" max="1" step="0.05" value={volume} title="Volume  ↑ ↓" aria-label="Volume"
        disabled={sound.noAudio || undefined} onInput={on.volumeInput} />
    </span>
  </span>
);

interface TimeProps {
  readonly time: BarView['time'];
  readonly on: Handlers;
  readonly slot: (leaf: FrameLeaf<TimeProps> | null) => void;
}

class TimeReadout extends FrameLeaf<TimeProps> {
  private letter: HTMLElement | null = null;
  private now: HTMLElement | null = null;
  private dur: HTMLElement | null = null;
  private button: HTMLElement | null = null;
  private readonly refButton = (el: HTMLElement | null) => { this.button = el; };
  private readonly refLetter = (el: HTMLElement | null) => { this.letter = el; };
  private readonly refNow = (el: HTMLElement | null) => { this.now = el; };
  private readonly refDur = (el: HTMLElement | null) => { this.dur = el; };

  render(): VNode {
    const { time, on } = this.props;
    return (
      <button id="time" class="mono" title="Click: time / timecode / frames" aria-label={time.label} onClick={on.time} ref={this.refButton}>
        {time.letter === null ? null : <span id="timeLetter" class="who" aria-hidden="true" ref={this.refLetter}>{time.letter}</span>}
        <span id="now" ref={this.refNow}>{time.now}</span>{' '}<span id="dur" ref={this.refDur}>{time.dur}</span>
      </button>
    );
  }

  protected reshaped(next: TimeProps): boolean {
    return (next.time.letter === null) !== (this.props.time.letter === null) || next.on !== this.props.on;
  }

  patch({ time }: TimeProps): void {
    const el = this.button;
    if (!el) return;
    setAttr(el, 'aria-label', time.label);
    if (time.letter !== null) setText(this.letter, time.letter);
    setText(this.now, time.now);
    setText(this.dur, time.dur);
  }
}

const RangeButtons = ({ range, on }: { range: BarView['range']; on: Handlers }) => (
  <>
    <button id="setABtn" class="ib rng" title="Set range start (A)" aria-label="Set range start (A)" aria-pressed={tf(range.a)}
      aria-keyshortcuts="A" onClick={on.setA}><span class="rngl" aria-hidden="true">A</span></button>
    <button id="setBBtn" class="ib rng" title="Set range end (B)" aria-label="Set range end (B)" aria-pressed={tf(range.b)}
      aria-keyshortcuts="B" onClick={on.setB}><span class="rngl" aria-hidden="true">B</span></button>
  </>
);

const LiveChip = ({ chip, open, on }: { chip: BarView['chip']; open: boolean; on: Handlers }) => (
  <button id="remoteLiveBtn" class={cls('ib live-chip mono', { adapting: chip.adapting, open })} title={chip.title} aria-label={chip.label}
    aria-expanded={tf(open)} aria-controls="panel" hidden={chip.hidden || undefined} onClick={on.remoteLive}>{chip.text}</button>
);

const Tracks = ({ tracks, open, on }: { tracks: BarView['tracks']; open: boolean; on: Handlers }) => (
  <button id="tracks" class={cls('ib', { on: tracks.on, open })} title={tracks.title} aria-label={tracks.label} aria-expanded={tf(open)}
    aria-controls="panel" aria-keyshortcuts="C" hidden={tracks.hidden || undefined} onClick={on.tracks}>
    <span class="ccline"><CcIcon /></span>
  </button>
);

const FolderCapsule = (_: { folder: true }) => (
  <div id="folderCap" class="folder-cap" role="group" aria-label="Folder" hidden>
    <button id="capPrev" class="cap-btn" title="Previous video in folder  Shift+P" aria-label="Previous video in folder"
      aria-keyshortcuts="Shift+P"><ChevronIcon d="M15 18l-6-6 6-6" /></button>
    <button id="capCount" class="cap-btn cap-count" title="Folder rail" aria-label="Folder rail" aria-expanded="false" aria-controls="rail" />
    <button id="capNext" class="cap-btn" title="Next video in folder  Shift+N" aria-label="Next video in folder"
      aria-keyshortcuts="Shift+N"><ChevronIcon d="M9 18l6-6-6-6" /></button>
  </div>
);

interface ToggleProps {
  readonly id: string;
  readonly title: string;
  readonly toggle: BarToggle;
  readonly onClick: (e: Event) => void;
  readonly children: () => ComponentChildren;
}
const CompareToggle = ({ id, title, toggle, onClick, children }: ToggleProps) => (
  <button id={id} class={cls('ib', { active: toggle.active })} title={title} aria-label={title} hidden={toggle.hidden || undefined}
    aria-pressed={pressedAttr(toggle.pressed)} onClick={onClick}>{children()}</button>
);

const spotlightIcon = () => <SpotlightIcon />;
const gridIcon = () => <GridIcon />;
const splitIcon = () => <SplitIcon />;
const syncIcon = () => <SyncIcon />;

const CompareCapsule = ({ compare, open, on }: { compare: BarView['compare']; open: boolean; on: Handlers }) => (
  <div id="cmpGroup" class="cmp-group" role="group" aria-label="Compare controls" hidden={compare.hidden || undefined}>
    <CompareToggle id="spotlightBtn" title="Spotlight" toggle={compare.spotlight} onClick={on.spotlight}>{spotlightIcon}</CompareToggle>
    <CompareToggle id="gridBtn" title="Equal Grid" toggle={compare.grid} onClick={on.grid}>{gridIcon}</CompareToggle>
    <CompareToggle id="splitBtn" title="Split Wipe (2 videos)" toggle={compare.split} onClick={on.split}>{splitIcon}</CompareToggle>
    <button id="swapBtn" class="ib" title="Swap sides  X" aria-label="Swap sides  X" hidden={compare.swapHidden || undefined}
      onClick={on.swap}><SwapIcon /></button>
    <CompareToggle id="syncBtn" title="Sync frame offsets" toggle={compare.sync} onClick={on.sync}>{syncIcon}</CompareToggle>
    <button id="cmpBtn" class={cls('ib', { open })} title="Compare: videos, offsets, clock, sound" aria-label="Compare"
      aria-expanded={tf(open)} aria-controls="panel" hidden={compare.hidden || undefined} onClick={on.comparePanel}>
      <ComparePanelIcon />
    </button>
  </div>
);

const CaptureButton = ({ capture, shown, on }: { capture: BarView['capture']; shown: boolean; on: Handlers }) => (
  <button id="startCompareBtn" class={cls('ib', { 'cap-on': capture.on })} title={capture.title} aria-label="Compare"
    hidden={!shown || undefined} aria-pressed={pressedAttr(capture.pressed)} onClick={on.capture}>
    {capture.label === null ? <CompareIcon /> : capture.on ? <span class="cap-pulse" /> : <CompareIcon size={16} />}
    {capture.label === null ? null : <span>{capture.label}</span>}
  </button>
);

const InfoButton = ({ open, on }: { open: boolean; on: Handlers }) => (
  <button id="infoBtn" class={cls('ib', { open })} title="About this video  I" aria-label="About this video" aria-expanded={tf(open)}
    aria-controls="panel" aria-keyshortcuts="I" onClick={on.info}><AboutIcon /></button>
);

const Speed = ({ rate, open, on }: { rate: BarView['rate']; open: boolean; on: Handlers }) => (
  <span class="badgew ratew">
    <button id="rate" class={cls('ib speed mono', { open })} title="Speed: click, or scroll to change (Shift+scroll: fine)"
      aria-label={rate.label} aria-expanded={tf(open)} aria-controls="panel" onClick={on.rate}>{rate.text}</button>
    <button id="rateReset" class="badge ratereset" title="Normal speed (1×)" aria-label="Reset speed to 1×"
      hidden={rate.resetHidden || undefined} onClick={on.rateReset}><ResetSpeedIcon /></button>
  </span>
);

const SettingsButton = ({ open, on }: { open: boolean; on: Handlers }) => (
  <button id="cog" class={cls('ib', { open })} title="Settings" aria-label="Settings" aria-expanded={tf(open)} aria-controls="panel"
    onClick={on.settings}><SettingsIcon /></button>
);

const PictureButton = ({ picture, on }: { picture: BarView['picture']; on: Handlers }) => (
  <button id="picBtn" class="ib" data-mode={picture.mode} title={picture.title} aria-label={picture.label} aria-keyshortcuts="Z"
    onClick={on.picture}><PictureIcons /></button>
);

const FullscreenButton = ({ on }: { on: Handlers }) => (
  <button id="full" class="ib" title="Fullscreen  F" aria-label="Fullscreen" aria-keyshortcuts="F" onClick={on.fullscreen}>
    <FullscreenIcon />
  </button>
);

interface BarTreeProps {
  readonly view: BarView;
  readonly layout: BarLayout;
  readonly state: Transient;
  /** A seek drag holds the slider: its value is the pointer's until the release. */
  readonly dragging: boolean;
  readonly thumbs: boolean;
  readonly on: Handlers;
  readonly slots: Slots;
}

interface Slots {
  readonly seek: (leaf: FrameLeaf<SeekProps> | null) => void;
  readonly time: (leaf: FrameLeaf<TimeProps> | null) => void;
}

interface SeekMarksProps {
  readonly marks: BarView['marks'];
  readonly pinA: string | null;
  readonly pinB: string | null;
  readonly heldA: string | null;
  readonly heldB: string | null;
  readonly thumbs: boolean;
}
const SeekMarks = pure(({ marks, pinA, pinB, heldA, heldB, thumbs }: SeekMarksProps) => (
  <>
    <div id="buffered" />
    <Marks marks={marks} />
    <Pin which="a" at={pinA} held={heldA} />
    <Pin which="b" at={pinB} held={heldB} />
    {thumbs ? <canvas class="seek-thumb" hidden aria-hidden="true" /> : null}
    <div id="tip" hidden />
  </>
));

interface TransportProps {
  readonly step: BarView['step'];
  readonly play: BarView['play'];
  readonly sound: BarView['sound'];
  readonly volume: string;
  readonly held: boolean;
  readonly prevOpen: boolean;
  readonly nextOpen: boolean;
  readonly on: Handlers;
}
const Transport = pure(({ step, play, sound, volume, held, prevOpen, nextOpen, on }: TransportProps) => (
  <>
    <StepGroup dir="prev" step={step} open={prevOpen} on={on} />
    <PlayButton play={play} on={on} />
    <StepGroup dir="next" step={step} open={nextOpen} on={on} />
    <Sound sound={sound} volume={volume} held={held} on={on} />
  </>
));

interface ToolsProps {
  readonly view: Pick<BarView, 'range' | 'chip' | 'tracks' | 'compare' | 'capture' | 'rate' | 'picture'>;
  readonly layout: BarLayout;
  /** BarOpener names, in OPENERS order: a string, so the memo compares it by value. */
  readonly open: string;
  readonly on: Handlers;
}
const Tools = pure(({ view, layout, open, on }: ToolsProps) => {
  const is = (k: BarOpener) => open.includes(`|${k}|`);
  return (
    <>
      <RangeButtons range={view.range} on={on} />
      <span class="spacer" />
      <LiveChip chip={view.chip} open={is('remoteLive')} on={on} />
      <Tracks tracks={view.tracks} open={is('tracks')} on={on} />
      {layout.folder ? <FolderCapsule folder /> : null}
      <CompareCapsule compare={view.compare} open={is('comparePanel')} on={on} />
      <CaptureButton capture={view.capture} shown={layout.canCompare} on={on} />
      <InfoButton open={is('info')} on={on} />
      <Speed rate={view.rate} open={is('rate')} on={on} />
      <SettingsButton open={is('settings')} on={on} />
      <PictureButton picture={view.picture} on={on} />
      <FullscreenButton on={on} />
    </>
  );
});

/** #bar's content, called as a function: it is drawn on every decoder frame, when only the slider and the time change and
 * the memoised groups skip. */
function barTree({ view, layout, state, dragging, thumbs, on, slots }: BarTreeProps): JSX.Element {
  const pin = state.pin;
  const open = state.open;
  return (
    <>
      <div id="seekRow" class={state.seeking ? 'seeking' : undefined}>
        <SeekSlider seek={view.seek} dragging={dragging} slot={slots.seek} />
        <SeekMarks marks={view.marks} pinA={view.pinA} pinB={view.pinB} heldA={pin && pin.which === 'a' ? pin.left : null}
          heldB={pin && pin.which === 'b' ? pin.left : null} thumbs={thumbs} />
      </div>
      <div id="row">
        <Transport step={view.step} play={view.play} sound={view.sound} volume={view.volume} held={state.volumeHeld}
          prevOpen={open.has('prevSize')} nextOpen={open.has('nextSize')} on={on} />
        <TimeReadout time={view.time} on={on} slot={slots.time} />
        <Tools view={{ range: view.range, chip: view.chip, tracks: view.tracks, compare: view.compare, capture: view.capture, rate: view.rate,
          picture: view.picture }} layout={layout} open={`|${OPENERS.filter((k) => open.has(k)).join('|')}|`} on={on} />
      </div>
    </>
  );
}

const IDLE: Transient = { open: new Set(), seeking: false, volumeHeld: false, pin: null };

/** The host's markup for the page, before any script runs: the same tree the client mounts over it. */
export function HostBar({ layout }: { layout: BarLayout }): JSX.Element {
  return barTree({ view: HOST_BAR, layout, state: IDLE, dragging: false, thumbs: false, on: UNBOUND, slots: NO_SLOTS });
}

const BUTTON_IDS: Readonly<Record<BarButton, string>> = {
  capture: 'startCompareBtn', split: 'splitBtn', spotlight: 'spotlightBtn', grid: 'gridBtn', swap: 'swapBtn', sync: 'syncBtn',
  comparePanel: 'cmpBtn', play: 'play', prev: 'prev', next: 'next', prevSize: 'prevSize', nextSize: 'nextSize', mute: 'mute',
  time: 'time', setA: 'setABtn', setB: 'setBBtn', remoteLive: 'remoteLiveBtn', tracks: 'tracks', info: 'infoBtn', rate: 'rate',
  rateReset: 'rateReset', settings: 'cog', picture: 'picBtn', fullscreen: 'full',
};
const ELEMENT_IDS: Readonly<Record<keyof BarElements, string>> = {
  seek: 'seek', volume: 'volume', play: 'play', prevSize: 'prevSize', nextSize: 'nextSize', rate: 'rate', settings: 'cog',
  info: 'infoBtn', tracks: 'tracks', comparePanel: 'cmpBtn', remoteLive: 'remoteLiveBtn', capture: 'startCompareBtn',
};
const OPENERS: readonly BarOpener[] = ['settings', 'info', 'rate', 'tracks', 'comparePanel', 'prevSize', 'nextSize', 'remoteLive'];

const noop = () => {};
const NO_DRAG: RangeDragHandle = { dragging: () => false, stop: noop };
const NO_SLOTS: Slots = { seek: noop, time: noop };
const UNBOUND = Object.freeze({}) as Handlers;

const hostNodesOf = new Map<string, ReadonlyMap<string, string>>();
/** Every element with an id in the host's markup for this layout, and its tag: HostBar drawn off the page. */
function hostNodes(doc: Document, layout: BarLayout): ReadonlyMap<string, string> {
  const key = `${layout.canCompare}/${layout.folder}`;
  let nodes = hostNodesOf.get(key);
  if (!nodes) {
    const box = doc.createElement('div');
    render(<HostBar layout={layout} />, box);
    const found = new Map<string, string>();
    const walk = (el: Element) => {
      for (const child of Array.from(el.children)) {
        if (child.id) found.set(child.id, child.localName);
        walk(child);
      }
    };
    walk(box);
    render(null, box);
    nodes = found;
    hostNodesOf.set(key, nodes);
  }
  return nodes;
}

// Read once per page: the variant is the host's, whatever an earlier mount left drawn.
const layouts = new WeakMap<HTMLElement, BarLayout>();
function layoutOf(root: HTMLElement): BarLayout {
  let layout = layouts.get(root);
  if (!layout) {
    const capture = root.querySelector('#startCompareBtn') as HTMLElement | null;
    layout = { canCompare: !!capture && !capture.hidden, folder: !!root.querySelector('#folderCap') };
    layouts.set(root, layout);
  }
  return layout;
}

/** The player bar: takes over the host's #bar markup, draws what the player knows on every update, and turns clicks,
 * drags, wheel and hover into actions. Everything it starts ends with dispose(), which leaves the bar drawn at rest and
 * unbound, for the next mount to take over. */
export class PlayerBar {
  static mount(options: PlayerBarOptions): PlayerBar {
    return new PlayerBar(options);
  }

  readonly el: BarElements;
  /** The seek bar's hover and scrub tip. */
  readonly scrub: SeekScrubBinding | null;
  private readonly lifetime = new AbortController();
  private readonly layout: BarLayout;
  private readonly on: Handlers;
  private readonly mapper = new SeekBarMapper();
  private readonly tip: SeekTip;
  private readonly seekDrag: RangeDragHandle;
  private readonly volumeDrag: RangeDragHandle;
  private facts: BarFacts | null = null;
  private view: BarView = HOST_BAR;
  private lastChip: BarView['chip'] = HOST_BAR.chip;
  private state: Transient = IDLE;
  private alive = true;
  private seekLeaf: FrameLeaf<SeekProps> | null = null;
  private timeLeaf: FrameLeaf<TimeProps> | null = null;
  private readonly slots: Slots = { seek: (leaf) => { this.seekLeaf = leaf; }, time: (leaf) => { this.timeLeaf = leaf; } };

  private constructor(private readonly o: PlayerBarOptions) {
    this.layout = layoutOf(o.root);
    this.on = this.handlers();
    const find = <T extends HTMLElement = HTMLElement>(id: string) => this.find(id) as T;
    // Before the first paint: a page whose markup is not the bar's is refused, not repaired.
    for (const [id, tag] of hostNodes(o.root.ownerDocument, this.layout)) {
      if (o.root.querySelector(`#${id}`)?.localName !== tag) throw new Error(`PlayerBar: #${id} is missing`);
    }
    this.paint();
    this.el = Object.fromEntries(Object.entries(ELEMENT_IDS).map(([k, id]) => [k, find(id)])) as unknown as BarElements;
    const { signal } = this.lifetime;
    const { seek, volume } = this.el;
    const { actions, rangeDrag, thumbnails } = o;
    const mapPointer = (clientX: number, rect: { left: number; width: number }) =>
      this.frameOf(this.mapper.fromClientX(clientX, rect, this.timeline()));
    const mapValue = (value: string | number) => this.frameOf(this.mapper.fromValue(value, this.timeline()));
    if (rangeDrag) {
      this.seekDrag = rangeDrag.bindSeek(seek, {
        preview: (frame) => {
          if (!this.alive) return;
          if (thumbnails) actions.seekPreview();
          else actions.seek(frame);
        },
        finish: () => { if (this.alive) actions.seekFinish(); },
        commit: (frame) => { if (this.alive) actions.seek(frame); },
        mapPointer, mapValue, signal,
      });
      this.volumeDrag = rangeDrag.bind(volume, undefined, undefined, { signal });
      new PressHold(volume, o.win, (held) => this.set({ volumeHeld: held }), signal);
      const unwheel = rangeDrag.wheelStep(volume, (dir) => (this.alive && actions.volumeWheel(dir) ? undefined : false));
      signal.addEventListener('abort', unwheel, { once: true });
    } else {
      this.seekDrag = this.volumeDrag = NO_DRAG;
      seek.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || seek.disabled) return;
        const frame = mapPointer(e.clientX, seek.getBoundingClientRect());
        if (!Number.isFinite(frame)) return;
        // The native thumb would jump by its own geometry, away from the frame the hover tip names.
        e.preventDefault();
        seek.focus({ preventScroll: true });
        seek.value = String(frame);
        actions.seek(frame);
      }, { signal });
      seek.addEventListener('input', () => {
        const frame = mapValue(seek.value);
        if (Number.isFinite(frame)) actions.seek(frame);
      }, { signal });
    }
    const at = (clientX: number): PinPoint => {
      const pt = this.mapper.fromClientX(clientX, seek.getBoundingClientRect(), this.timeline());
      return pt ? { f: pt.frame ?? 0, t: pt.time, percent: pt.percent } : { f: 0, t: 0, percent: 0 };
    };
    const pins = {
      move: (which: PinSide, p: PinPoint, clientX: number) => {
        this.set({ pin: { which, left: `${p.percent}%` } });
        const n = this.timeline().frames;
        this.tip.showLabel(`${which.toUpperCase()} ${o.format.clock(p.t)}${n ? ` · #${p.f + 1}` : ''}`, clientX);
      },
      commit: (which: PinSide, p: PinPoint) => actions.setMark(which, p.f),
      end: () => {
        this.tip.hideLabel();
        this.set({ pin: null });
        actions.markEnd();
      },
    };
    new PinDrag(find('abA'), 'a', at, pins, signal);
    new PinDrag(find('abB'), 'b', at, pins, signal);
    const canvas = thumbnails ? o.root.querySelector('canvas.seek-thumb') as HTMLCanvasElement : null;
    this.tip = new SeekTip({
      seek, tip: find('tip'), mapper: this.mapper,
      getInfo: () => {
        const f = this.facts;
        return f ? { ...this.timeline(), letter: f.tiles >= 2 ? f.clockLetter : undefined, formatTime: o.format.clock } : null;
      },
      onPoint: canvas && thumbnails ? (seconds, scrubbing, place) => {
        canvas.hidden = false;
        canvas.style.left = `${place.px}px`;
        thumbnails.show(seconds, canvas, scrubbing);
      } : undefined,
      onHide: (immediate) => {
        if (canvas) canvas.hidden = true;
        thumbnails?.leave(immediate);
      },
    });
    this.scrub = o.input.bindBar({ seek, rate: this.el.rate, win: o.win, signal },
      { scrub: this.tip, rateWheel: (dir, fine) => actions.rateWheel(dir, fine) });
  }

  update(facts: BarFacts): void {
    if (!this.alive) return;
    const last = this.facts;
    this.facts = facts;
    const drag = this.seekDrag.dragging() ? Number(this.el.seek.value) : null;
    if (last && sameControls(last, facts) && this.seekLeaf && this.timeLeaf && this.view.time.letter !== null) {
      // A playing frame: only the slider and the time readout change, and they patch themselves without a render.
      const frame = barFrame(facts, drag, this.o.format);
      this.view = { ...this.view, ...frame };
      this.seekLeaf.patch({ seek: frame.seek, dragging: drag !== null, slot: this.slots.seek });
      this.timeLeaf.patch({ time: frame.time, on: this.on, slot: this.slots.time });
      return;
    }
    this.view = this.viewOf(facts, drag);
    this.paint();
  }

  private viewOf(facts: BarFacts, drag: number | null): BarView {
    const view = barView(facts, drag, this.o.format, this.o.picture);
    // A hidden chip keeps the words it last showed, as the host's chip did.
    if (!view.chip.hidden) this.lastChip = view.chip;
    return view.chip.hidden ? { ...view, chip: { ...this.lastChip, hidden: true } } : view;
  }

  /** The panels' word on which opener's popover is open. */
  setOpen(button: HTMLElement, open: boolean): void {
    if (!this.alive) return;
    const key = OPENERS.find((k) => this.find(BUTTON_IDS[k]) === button);
    if (!key || this.state.open.has(key) === open) return;
    const next = new Set(this.state.open);
    if (open) next.add(key); else next.delete(key);
    this.set({ open: next });
  }

  /** A decoder is busy: the seek row says so. */
  setSeeking(on: boolean): void {
    if (this.alive && this.state.seeking !== on) this.set({ seeking: on });
  }

  dragState(): { seek: boolean; volume: boolean } {
    return { seek: this.seekDrag.dragging(), volume: this.volumeDrag.dragging() };
  }

  dispose(): void {
    if (!this.alive) return;
    this.alive = false;
    const pinHeld = this.state.pin !== null;
    this.lifetime.abort();
    if (pinHeld) this.tip.hideLabel();
    this.state = IDLE;
    if (this.facts) this.view = this.viewOf(this.facts, null);
    this.paint();
  }

  private set(change: Partial<Transient>): void {
    this.state = { ...this.state, ...change };
    if (this.alive) this.paint();
  }

  private paint(): void {
    render(barTree({
      view: this.view, layout: this.layout, state: this.state, dragging: !!this.seekDrag && this.seekDrag.dragging(),
      thumbs: !!this.o.thumbnails, on: this.alive ? this.on : UNBOUND, slots: this.alive ? this.slots : NO_SLOTS,
    }), this.o.root);
  }

  private find(id: string): HTMLElement {
    const el = this.o.root.querySelector(`#${id}`) as HTMLElement | null;
    if (!el) throw new Error(`PlayerBar: #${id} is missing`);
    return el;
  }

  private timeline(): { frames: number; fps: number; duration: number } {
    const f = this.facts;
    return f ? { frames: f.maxFrame + 1, fps: f.fps, duration: f.maxFrame / f.fps } : { frames: 0, fps: 24, duration: 0 };
  }

  private frameOf(pt: { frame: number | undefined } | null): number {
    return pt && pt.frame !== undefined ? pt.frame : NaN;
  }

  private handlers(): Handlers {
    const press = (name: BarButton) => (e: Event) => {
      e.stopPropagation();
      if (this.alive) this.o.actions.press(name, this.find(BUTTON_IDS[name]));
    };
    const sibling = (dir: -1 | 1) => (e: Event) => {
      if (!this.alive || !this.facts || this.facts.tiles !== 1) return;
      e.preventDefault();
      e.stopPropagation();
      this.o.actions.sibling(dir);
    };
    const pressed = Object.fromEntries((Object.keys(BUTTON_IDS) as BarButton[]).map((k) => [k, press(k)])) as Record<BarButton, (e: Event) => void>;
    return {
      ...pressed,
      rateReset: (e: Event) => {
        e.stopPropagation();
        if (!this.alive) return;
        const reset = this.find('rateReset');
        const had = reset.ownerDocument.activeElement === reset;
        this.o.actions.press('rateReset', reset);
        if (had) this.el.rate.focus();
      },
      prevMenu: sibling(-1),
      nextMenu: sibling(1),
      volumeInput: () => { if (this.alive) this.o.actions.volume(Number(this.el.volume.value)); },
    };
  }
}
