export type Mode = 'off' | 'next' | 'loop';
export const MODES: readonly Mode[];
export const LABEL: Record<Mode, string>;
export const MIN_RUN: number;
export function parse(mode: unknown): Mode;
export function label(mode: unknown): string;
export function toggleLoop(mode: unknown): Mode;
export function engineLoops(mode: unknown, rangeSet: boolean): boolean;
export function natural(s: { playing: boolean; ran: number; hidden?: boolean }): boolean;
