import type { Attachment } from 'svelte/attachments';
import { on } from 'svelte/events';

/** What a card over the stage keeps from the stage underneath: every press, click and wheel on it. */
export const POINTER_SHIELD = [
  'click',
  'dblclick',
  'pointerdown',
  'pointerup',
  'mousedown',
  'mouseup',
  'wheel',
] as const satisfies readonly (keyof HTMLElementEventMap)[];

/**
 * Keeps the listed events from bubbling past this element, for `{@attach stopEvents('pointerdown', 'click')}`.
 * It uses Svelte's `on`, not `addEventListener`: delegated `onclick`-style handlers on descendants (a card's own
 * buttons) still run first; a native listener here would cut them off before the delegation root sees the event.
 * Trap: an `onclick` on this same element is skipped for those events (Svelte leaves it to the root, which never
 * hears them); stop the event inside that handler instead.
 */
export function stopEvents(...types: readonly (keyof HTMLElementEventMap)[]): Attachment<HTMLElement> {
  return (node) => {
    const offs = types.map((type) => on(node, type, (event) => event.stopPropagation()));
    return () => {
      for (const off of offs) off();
    };
  };
}

/**
 * Remembers what has focus now; the returned function gives focus back to it, but only when focus was lost
 * (body, nothing, or inside `within`), so a deliberate move elsewhere while the layer was open is left alone.
 */
export function restoreFocus(): (within?: Element | null) => void {
  const active = document.activeElement;
  const before = active instanceof HTMLElement && active !== document.body ? active : null;
  return (within) => {
    const now = document.activeElement;
    const lost = !now || now === document.body || Boolean(within?.contains(now));
    if (lost && before?.isConnected) before.focus({ preventScroll: true });
  };
}
