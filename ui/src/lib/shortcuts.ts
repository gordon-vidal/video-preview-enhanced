import { SPEED_STEP, navName, type NavSize } from '../../../media/ui/playerText';

export type { NavSize };

/** The seek sizes of ← / →, Shift and Ctrl, and of the wheel and Shift+wheel over the video (settings `jump.*`). */
export interface ShortcutJumps {
  readonly arrow: NavSize;
  readonly shift: NavSize;
  readonly ctrl: NavSize;
  readonly wheel?: NavSize;
  readonly wheelShift?: NavSize;
}

export interface ShortcutRow {
  /** Alternatives; each one is a chord of keycaps. */
  readonly keys: readonly (readonly string[])[];
  readonly action: string;
}

export interface ShortcutGroup {
  readonly title: string;
  readonly rows: readonly ShortcutRow[];
}

export interface ShortcutOptions {
  readonly compare: boolean;
  readonly canCompare?: boolean;
  readonly mac: boolean;
  readonly jump?: ShortcutJumps;
}

/**
 * The key a bar toast, a tooltip or the sheet names for an action. Chords join with `+`, so a label never holds
 * the `+` key itself. One map keeps the three from drifting.
 */
export const SHORTCUT_LABELS = {
  playPause: 'Space',
  stepBack: ',',
  stepForward: '.',
  loop: 'R',
  mute: 'M',
  fullscreen: 'F',
  swapSides: 'X',
  compare: 'Shift+D',
  previousVideo: 'Shift+P',
  nextVideo: 'Shift+N',
  shortcuts: '?',
} as const;

export type ShortcutAction = keyof typeof SHORTCUT_LABELS;

const chord = (action: ShortcutAction): readonly string[] => SHORTCUT_LABELS[action].split('+');

export const DEFAULT_JUMPS: ShortcutJumps = { arrow: 5, shift: 1, ctrl: 'frame' };

export const isMacPlatform = (): boolean =>
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || '');

const row = (action: string, ...keys: (readonly string[])[]): ShortcutRow => ({ action, keys });

export function shortcutGroups({
  compare,
  canCompare = true,
  mac,
  jump = DEFAULT_JUMPS,
}: ShortcutOptions): ShortcutGroup[] {
  const mod = mac ? '⌘' : 'Ctrl';
  const all = compare ? ' (all)' : '';
  return [
    {
      title: 'Playback',
      rows: [
        row(`Play / pause${all}`, chord('playPause'), ['K']),
        row('Back / forward 10 s', ['J'], ['L']),
        row(`Back / forward ${navName(jump.arrow)}`, ['←'], ['→']),
        row(`Back / forward ${navName(jump.shift)}`, ['Shift', '←'], ['Shift', '→']),
        row(`Back / forward ${navName(jump.ctrl)}`, [mod, '←'], [mod, '→']),
        row('Start / end', ['Home'], ['End']),
        ...(compare ? [] : [row('Jump to 0–90 %', ['0'], ['9'])]),
        row(`Speed −/+ ${SPEED_STEP}`, ['Shift', '<'], ['Shift', '>']),
        row('Volume ±5 %', ['↑'], ['↓']),
        row('Mute', chord('mute')),
        row('Loop', chord('loop')),
      ],
    },
    {
      title: 'Frame & A–B',
      rows: [
        row(
          compare ? 'Previous / next frame (all videos)' : 'Previous / next frame',
          chord('stepBack'),
          chord('stepForward'),
        ),
        ...(compare ? [] : [row('Previous / next keyframe', ['{'], ['}'])]),
        row('A–B range start / end', ['A'], ['B']),
        ...(compare
          ? []
          : [
              row('Clear the A–B range', ['Backspace']),
              row('Go to a frame or time', [mod, 'G']),
              row('Copy the timestamp', ['T']),
            ]),
      ],
    },
    {
      title: 'Compare',
      rows: !canCompare
        ? []
        : compare
          ? [
              row('Nudge the video under the pointer', ['−'], ['+']),
              row('Swap sides (2 videos)', chord('swapSides')),
              row('Add videos by clicking them in the Explorer', chord('compare')),
              row('Copy the view', [mod, 'C']),
            ]
          : [row('Compare with the next video clicked in the Explorer', chord('compare'))],
    },
    {
      title: 'View & Tools',
      rows: [
        row('Fullscreen', chord('fullscreen')),
        row(compare ? 'Picture size (all videos)' : 'Picture size: Fit, Fill, Stretch, 100 %', ['Z']),
        ...(compare
          ? []
          : [
              row('Zoom in / out', ['+'], ['−']),
              row('Save the frame as PNG', ['S']),
              row('Copy the frame', [mod, 'C']),
              row('Subtitles on / off', ['C']),
              row('Scopes', ['W']),
            ]),
        row(compare ? 'About these videos' : 'About this video', ['I']),
        row('This list', chord('shortcuts')),
        row('Close', ['Esc']),
      ],
    },
  ].filter((group) => group.rows.length > 0);
}
