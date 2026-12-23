export type Mode = 'off' | 'next' | 'loop';

export const MODES: readonly Mode[] = ['off', 'next', 'loop'];
export const LABEL: Readonly<Record<Mode, string>> = { off: 'Off', next: 'Play next in folder', loop: 'Loop' };
/** Shorter runs (media s since the last play or seek) are a seek to the end, not playback reaching it. */
export const MIN_RUN = 0.25;

export const parse = (mode: unknown): Mode => MODES.find((known) => known === mode) ?? 'off';
export const label = (mode: unknown): string => LABEL[parse(mode)];
export const toggleLoop = (mode: unknown): Mode => (parse(mode) === 'loop' ? 'off' : 'loop');
export const engineLoops = (mode: unknown, rangeSet: boolean): boolean => parse(mode) === 'loop' && !rangeSet;
export const natural = (s: { playing: boolean; ran: number; hidden?: boolean }): boolean =>
  s.playing && !s.hidden && s.ran >= MIN_RUN;
