export const ARROW_KEYS = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'] as const;
export const EDGE_KEYS = ['Home', 'End'] as const;
export const PAGE_KEYS = ['PageUp', 'PageDown'] as const;

/**
 * Bits UI handles a control's navigation keys but lets them bubble, and the player's document hotkeys map the same
 * keys to seek and volume. The returned keydown handler keeps those keys inside the control; others still bubble.
 */
export function keepKeysLocal(keys: Iterable<string>): (event: KeyboardEvent) => void {
  const local = new Set(keys);
  return (event) => {
    if (local.has(event.key)) event.stopPropagation();
  };
}
