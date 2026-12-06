import { formatSeekAria } from './SeekTip';
import { remoteChipState, speedText, stepBadge, stepName, type RemoteChipInput, type StepSize } from './playerText';

export interface RangeMarks {
  readonly hidden: boolean;
  readonly left: number;
  readonly width: number;
  readonly aPct: number | null;
  readonly bPct: number | null;
}

/** A bar button, by what it does. */
export type BarButton =
  | 'capture' | 'split' | 'spotlight' | 'grid' | 'swap' | 'sync' | 'comparePanel' | 'play' | 'prev' | 'next' | 'prevSize' | 'nextSize'
  | 'mute' | 'time' | 'setA' | 'setB' | 'remoteLive' | 'tracks' | 'info' | 'rate' | 'rateReset' | 'settings' | 'picture'
  | 'fullscreen';

export type TimeMode = 0 | 1 | 2;
export type CompareLayout = 'grid' | 'spotlight' | 'split';

/** What the player knows: the bar turns it into words and states. */
export interface BarFacts {
  readonly playing: boolean;
  /** Videos on the stage. */
  readonly tiles: number;
  /** Compare: the clock tile's letter; the sound tile's. */
  readonly clockLetter?: string;
  readonly soundLetter?: string;
  readonly frame: number;
  readonly maxFrame: number;
  readonly fps: number;
  readonly timeMode: TimeMode;
  /** A live stream: no end, no seeking. */
  readonly live: boolean;
  readonly rate: number;
  readonly picMode: string;
  readonly subs: { readonly visible: boolean; readonly on: boolean; readonly label: string } | null;
  readonly hasAudio: boolean;
  readonly muted: boolean;
  /** Autoplay with sound was refused: a click unmutes. */
  readonly audioBlocked: boolean;
  readonly volume: number;
  readonly stepSize: StepSize;
  readonly range: { readonly a: boolean; readonly b: boolean };
  readonly marks: RangeMarks;
  readonly remote: RemoteChipInput | null;
  readonly layout: CompareLayout;
  readonly showSplit: boolean;
  readonly showSync: boolean;
  readonly syncMode: boolean;
  readonly capture: boolean;
  readonly captureTitle: string;
  readonly captureLabel: string;
}

export interface BarFormat {
  clock(seconds: number): string;
  timecode(frame: number, fps: number): string;
}

export interface PictureWords {
  readonly WORDS: Readonly<Record<string, string>>;
  name(mode: string): string;
  next(mode: string): string;
}

export interface BarToggle {
  readonly hidden: boolean;
  readonly active: boolean;
  /** null: the host's markup, before the first draw. */
  readonly pressed: boolean | null;
}

export interface BarView {
  readonly seek: { readonly max: number; readonly frame: number; readonly disabled: boolean; readonly valueText: string | null };
  readonly marks: { readonly hidden: boolean; readonly hasRange: boolean; readonly left: string; readonly width: string };
  readonly pinA: string | null;
  readonly pinB: string | null;
  readonly step: { readonly text: string; readonly isDefault: boolean; readonly title: string; readonly label: string };
  readonly play: { readonly playing: boolean; readonly label: string; readonly title: string };
  readonly sound: {
    readonly noAudio: boolean; readonly muted: boolean; readonly pressed: boolean | null; readonly label: string; readonly title: string;
  };
  readonly volume: string;
  /** null: the host's markup, which has no letter slot yet. */
  readonly time: { readonly letter: string | null; readonly now: string; readonly dur: string; readonly label: string };
  readonly range: { readonly a: boolean; readonly b: boolean };
  readonly chip: { readonly hidden: boolean; readonly text: string; readonly title: string; readonly label: string; readonly adapting: boolean };
  readonly tracks: { readonly hidden: boolean; readonly on: boolean; readonly label: string; readonly title: string };
  readonly compare: {
    readonly hidden: boolean; readonly spotlight: BarToggle; readonly grid: BarToggle; readonly split: BarToggle; readonly swapHidden: boolean;
    readonly sync: BarToggle;
  };
  /** label null: the host's markup (the icon alone). */
  readonly capture: { readonly on: boolean; readonly pressed: boolean | null; readonly title: string; readonly label: string | null };
  readonly rate: { readonly text: string; readonly label: string; readonly resetHidden: boolean };
  readonly picture: { readonly mode: string; readonly title: string; readonly label: string };
}

const CHIP_OFF = { hidden: true, text: '', title: 'Live transcode settings', label: 'Live transcode settings', adapting: false };
const HOST_TOGGLE: BarToggle = { hidden: true, active: false, pressed: null };

/** The bar as the host renders it into the page, before any script runs. */
export const HOST_BAR: BarView = {
  seek: { max: 0, frame: 0, disabled: false, valueText: null },
  marks: { hidden: true, hasRange: false, left: '', width: '' },
  pinA: null,
  pinB: null,
  step: { text: '1f', isDefault: true, title: 'Step size: 1 frame. Click to change', label: 'Step size: 1 frame' },
  play: { playing: false, label: 'Play', title: 'Play  Space' },
  sound: { noAudio: false, muted: false, pressed: false, label: 'Mute', title: 'Mute  M' },
  volume: '1',
  time: { letter: null, now: '0:00.000', dur: '/ 0:00.000', label: 'Position' },
  range: { a: false, b: false },
  chip: CHIP_OFF,
  tracks: { hidden: true, on: false, label: 'Subtitles', title: 'Subtitles  C' },
  compare: { hidden: true, spotlight: HOST_TOGGLE, grid: HOST_TOGGLE, split: HOST_TOGGLE, swapHidden: true, sync: HOST_TOGGLE },
  capture: { on: false, pressed: null, title: 'Compare', label: null },
  rate: { text: '1×', label: 'Speed 1×', resetHidden: true },
  picture: { mode: 'fit', title: 'Picture size: Fit. Click for Fill  Z', label: 'Picture size: Fit. Next: Fill' },
};

const seconds = (frame: number, fps: number): number => (fps > 0 ? frame / fps : 0);

function timeReadout(f: BarFacts, at: number, fmt: BarFormat): { now: string; dur: string } {
  const fps = f.fps;
  if (f.live) return { now: fmt.clock(seconds(at, fps)), dur: '· LIVE' };
  if (f.timeMode === 1 && fps) return { now: fmt.timecode(at, fps), dur: `/ ${fmt.timecode(f.maxFrame + 1, fps)}` };
  if (f.timeMode === 2) return { now: `frame ${at + 1}`, dur: `/ ${f.maxFrame + 1 || '?'}` };
  return { now: fmt.clock(seconds(at, fps)), dur: `/ ${fmt.clock(seconds(f.maxFrame, fps))}` };
}

const toggle = (shown: boolean, on: boolean): BarToggle => ({ hidden: !shown, active: on, pressed: on });

/** Equal in value: plain objects and arrays by their fields. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** The facts only the slider and the time readout use: they change on every frame. */
const FRAME_FACTS: ReadonlySet<string> = new Set(['frame', 'maxFrame', 'fps', 'timeMode', 'live', 'clockLetter']);

/** The rest of the bar would draw the same for both. */
export function sameControls(a: BarFacts, b: BarFacts): boolean {
  const keys = Object.keys(a) as (keyof BarFacts)[];
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((k) => FRAME_FACTS.has(k) || sameValue(a[k], b[k]));
}

/** The slider and the time readout. `dragFrame`: where a seek drag is, which they show until it ends. */
export function barFrame(f: BarFacts, dragFrame: number | null, fmt: BarFormat): Pick<BarView, 'seek' | 'time'> {
  const letter = f.tiles > 1 ? f.clockLetter : undefined;
  const at = dragFrame === null ? f.frame : Math.max(0, Math.min(f.maxFrame, dragFrame || 0));
  const clockAt = fmt.clock(seconds(at, f.fps));
  const { now, dur } = timeReadout(f, at, fmt);
  return {
    seek: {
      max: f.maxFrame, frame: f.frame, disabled: f.live,
      valueText: formatSeekAria({ letter, timeText: clockAt, durText: fmt.clock(seconds(f.maxFrame, f.fps)), frame: at }),
    },
    time: {
      letter: letter ? `${letter} ` : '', now, dur,
      label: `Position ${letter ? `${letter} ` : ''}${clockAt}, frame ${at + 1}. Click to change the format.`,
    },
  };
}

export function barView(f: BarFacts, dragFrame: number | null, fmt: BarFormat, picture: PictureWords): BarView {
  const multi = f.tiles > 1;
  const noAudio = !f.hasAudio;
  const blocked = f.audioBlocked;
  const from = multi ? ` (sound from ${f.soundLetter})` : '';
  const speed = speedText(f.rate);
  const nextPicture = picture.next(f.picMode);
  const chip = remoteChipState(f.remote);
  const cc = f.subs;
  const ccLabel = cc && cc.visible ? (cc.on ? `Subtitles on: ${cc.label}` : 'Subtitles off') : 'Subtitles';
  const { marks } = f;
  const playLabel = `${f.playing ? 'Pause' : 'Play'}${multi ? ' all' : ''}`;
  return {
    ...barFrame(f, dragFrame, fmt),
    marks: {
      hidden: marks.hidden, hasRange: marks.aPct !== null && marks.bPct !== null,
      left: `${marks.left}%`, width: `${Math.min(100 - marks.left, marks.width)}%`,
    },
    pinA: marks.aPct === null ? null : `${marks.aPct}%`,
    pinB: marks.bPct === null ? null : `${marks.bPct}%`,
    step: {
      text: stepBadge(f.stepSize), isDefault: f.stepSize === 'frame',
      title: `Step size: ${stepName(f.stepSize)}. Click to change`, label: `Step size: ${stepName(f.stepSize)}`,
    },
    play: { playing: f.playing, label: playLabel, title: `${playLabel}  Space` },
    sound: noAudio
      ? { noAudio, muted: true, pressed: null, label: 'No audio track', title: 'No audio track' }
      : {
        noAudio, muted: f.muted || blocked, pressed: f.muted || blocked,
        label: blocked ? 'Click to unmute' : `${f.muted ? 'Unmute' : 'Mute'}${from}`,
        title: blocked ? 'Click to unmute' : `${f.muted ? 'Unmute' : 'Mute'}${from}  M`,
      },
    volume: String(f.muted ? 0 : f.volume),
    range: f.range,
    chip: chip.visible ? { hidden: false, text: chip.text, title: chip.title, label: chip.ariaLabel, adapting: !!chip.adapting } : CHIP_OFF,
    tracks: { hidden: multi || !cc || !cc.visible, on: !!(cc && cc.on), label: ccLabel, title: `${ccLabel}  C` },
    compare: {
      hidden: !multi,
      spotlight: toggle(multi, f.layout === 'spotlight'),
      grid: toggle(multi, f.layout === 'grid'),
      split: toggle(f.showSplit, f.layout === 'split'),
      swapHidden: f.tiles !== 2,
      sync: toggle(f.showSync, f.syncMode),
    },
    capture: { on: f.capture, pressed: f.capture, title: f.captureTitle, label: f.captureLabel },
    rate: { text: speed, label: `Speed ${speed}`, resetHidden: Math.abs(f.rate - 1) < 1e-6 },
    picture: {
      mode: f.picMode,
      title: `Picture size: ${picture.name(f.picMode)} (${picture.WORDS[f.picMode]})${multi ? ', all videos' : ''}. Click for ${picture.name(nextPicture)}  Z`,
      label: `Picture size: ${picture.name(f.picMode)}. Next: ${picture.name(nextPicture)}`,
    },
  };
}
