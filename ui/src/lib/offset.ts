import type { TileOffset } from './session';

const MINUS = '−';

/** `+3f`, `−120ms`, `0f`: the tile stepper's readout. */
export function formatOffset(offset: TileOffset): string {
  const v = Number.isFinite(offset.value) ? Math.round(offset.value) : 0;
  const unit = offset.unit === 'ms' ? 'ms' : 'f';
  if (!v) return `0${unit}`;
  return `${v > 0 ? '+' : MINUS}${Math.abs(v)}${unit}`;
}

/** The readout spelt out for screen readers. */
export function describeOffset(offset: TileOffset): string {
  const v = Number.isFinite(offset.value) ? Math.round(offset.value) : 0;
  if (!v) return 'in sync';
  const n = Math.abs(v);
  const amount = offset.unit === 'ms' ? `${n} ms` : `${n} frame${n === 1 ? '' : 's'}`;
  return `${amount} ${v > 0 ? 'later' : 'earlier'}`;
}
