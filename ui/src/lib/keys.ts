export const ARROW_KEYS = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'] as const;
export const EDGE_KEYS = ['Home', 'End'] as const;
export const PAGE_KEYS = ['PageUp', 'PageDown'] as const;

interface EscapeClaim {
  readonly onEscape: (() => void) | undefined;
}

class EscapeStack {
  readonly #claims: EscapeClaim[] = [];
  readonly #target: Window;
  readonly #listener = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    const top = this.#claims.at(-1);
    if (top?.onEscape) {
      event.stopImmediatePropagation();
      top.onEscape();
    }
  };

  constructor(target: Window) {
    this.#target = target;
  }

  get active(): boolean {
    return this.#claims.length > 0;
  }

  push(claim: EscapeClaim): () => void {
    if (!this.#claims.length) this.#target.addEventListener('keydown', this.#listener, { capture: true });
    this.#claims.push(claim);
    return () => {
      const at = this.#claims.indexOf(claim);
      if (at < 0) return;
      this.#claims.splice(at, 1);
      if (!this.#claims.length) this.#target.removeEventListener('keydown', this.#listener, { capture: true });
    };
  }
}

const stacks = new WeakMap<Window, EscapeStack>();

/**
 * While an overlay is open, Escape belongs to it. Bits UI closes on a document listener added at open, after the
 * player's own document hotkeys; marking the key handled in the capture phase lets the player skip it.
 * Claims stack: one Escape runs only the newest claim's `onEscape`. Bits UI overlays pass none (they close
 * themselves, newest layer first), so an older claim below them stays open.
 */
export function hasEscapeClaim(target: Window = window): boolean {
  return stacks.get(target)?.active ?? false;
}

export function claimEscape(target: Window, onEscape?: () => void): () => void {
  let stack = stacks.get(target);
  if (!stack) {
    stack = new EscapeStack(target);
    stacks.set(target, stack);
  }
  return stack.push({ onEscape });
}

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
