import { SPEED_STEP, navName, type NavSize } from '../../../media/ui/playerText';

export type { NavSize };

/** The seek sizes of ← / →, Shift and Ctrl (settings `jump.arrow`, `jump.shift`, `jump.ctrl`). */
export interface ShortcutJumps {
  readonly arrow: NavSize;
  readonly shift: NavSize;
  readonly ctrl: NavSize;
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
  readonly mac: boolean;
  readonly jump?: ShortcutJumps;
}

export const DEFAULT_JUMPS: ShortcutJumps = { arrow: 5, shift: 1, ctrl: 'frame' };

export const isMacPlatform = (): boolean =>
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || '');

const row = (action: string, ...keys: (readonly string[])[]): ShortcutRow => ({ action, keys });

export function shortcutGroups({ compare, mac, jump = DEFAULT_JUMPS }: ShortcutOptions): ShortcutGroup[] {
  const mod = mac ? '⌘' : 'Ctrl';
  const all = compare ? ' (all)' : '';
  return [
    {
      title: 'Playback',
      rows: [
        row(`Play / pause${all}`, ['Space'], ['K']),
        row('Back / forward 10 s', ['J'], ['L']),
        row(`Back / forward ${navName(jump.arrow)}`, ['←'], ['→']),
        row(`Back / forward ${navName(jump.shift)}`, ['Shift', '←'], ['Shift', '→']),
        row(`Back / forward ${navName(jump.ctrl)}`, [mod, '←'], [mod, '→']),
        row('Start / end', ['Home'], ['End']),
        ...(compare ? [] : [row('Jump to 0–90 %', ['0'], ['9'])]),
        row(`Speed −/+ ${SPEED_STEP}`, ['Shift', '<'], ['Shift', '>']),
        row('Volume ±5 %', ['↑'], ['↓']),
        row('Mute', ['M']),
        row('Loop', ['R']),
      ],
    },
    {
      title: 'Frame & A–B',
      rows: [
        row(compare ? 'Previous / next frame (all videos)' : 'Previous / next frame', [','], ['.']),
        ...(compare ? [] : [row('Previous / next keyframe', ['{'], ['}'])]),
        row('A–B range start / end', ['A'], ['B']),
        ...(compare ? [] : [
          row('Clear the A–B range', ['Backspace']),
          row('Go to a frame or time', [mod, 'G']),
          row('Copy the timestamp', ['T']),
        ]),
      ],
    },
    {
      title: 'Compare',
      rows: compare
        ? [
          row('Nudge the video under the pointer', ['−'], ['+']),
          row('Swap sides (2 videos)', ['X']),
          row('Add videos by clicking them in the Explorer', ['Shift', 'D']),
          row('Copy the view', [mod, 'C']),
        ]
        : [row('Compare with the next video clicked in the Explorer', ['Shift', 'D'])],
    },
    {
      title: 'View & Tools',
      rows: [
        row('Fullscreen', ['F']),
        row(compare ? 'Picture size (all videos)' : 'Picture size: Fit, Fill, Stretch, 100 %', ['Z']),
        ...(compare ? [] : [
          row('Save the frame as PNG', ['S']),
          row('Copy the frame', [mod, 'C']),
          row('Subtitles on / off', ['C']),
          row('Scopes', ['W']),
        ]),
        row(compare ? 'About these videos' : 'About this video', ['I']),
        row('This list', ['?']),
        row('Close', ['Esc']),
      ],
    },
  ];
}
