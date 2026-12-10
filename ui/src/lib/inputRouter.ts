import { hasEscapeClaim } from './keys';

const ACTIVATION_KEYS = new Set([' ', 'Enter']);
const NAV_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);

const TEXT_INPUT_SELECTOR = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';
const INTERACTIVE_SELECTOR = [
  'button',
  'a[href]',
  'summary',
  '[role="button"]',
  '[role="switch"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="option"]',
  '[role="tab"]',
  '[role="slider"]',
  '[role="separator"][tabindex]',
].join(', ');
const NAV_WIDGET_SELECTOR = [
  '[role="slider"]',
  '[role="radiogroup"]',
  '[role="radio"]',
  '[role="menu"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="listbox"]',
  '[role="option"]',
  '[role="tablist"]',
  '[role="tab"]',
  '[role="separator"][tabindex]',
  '[data-vpe-panel]',
].join(', ');
const WHEEL_SURFACE_SELECTOR = [
  '[data-vpe-wheel-surface]',
  '[data-vpe-panel]',
  '[data-shortcuts-backdrop]',
  '[role="dialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[data-folder-rail]',
  '[data-notice]',
  '[data-lifecycle="error"]',
].join(', ');

export interface ModalClaim {
  readonly container: () => HTMLElement | undefined;
  readonly onClose: () => void;
  readonly toggleKey?: string;
}

class ModalStack {
  readonly #claims: ModalClaim[] = [];
  readonly #target: Window;
  readonly #listener = (event: KeyboardEvent): void => {
    const top = this.#claims.at(-1);
    if (!top || event.key === 'Escape') return;
    const el = top.container();
    if (el && event.target instanceof Node && el.contains(event.target)) return;
    event.stopPropagation();
    if (top.toggleKey && event.key === top.toggleKey) {
      event.preventDefault();
      top.onClose();
    } else if (event.key === 'Tab' && el) {
      event.preventDefault();
      el.focus({ preventScroll: true });
    }
  };

  constructor(target: Window) {
    this.#target = target;
  }

  get active(): boolean {
    return this.#claims.length > 0;
  }

  push(claim: ModalClaim): () => void {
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

const modalStacks = new WeakMap<Window, ModalStack>();

function targetElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

export function hasModalClaim(target: Window = window): boolean {
  return modalStacks.get(target)?.active ?? false;
}

/**
 * Claims a modal layer on `target` (LIFO). While active, non-Escape keys outside the modal container are blocked
 * from reaching global player hotkeys, `toggleKey` closes the modal, and `Tab` pulls focus back inside.
 */
export function claimModal(target: Window, claim: ModalClaim): () => void {
  let stack = modalStacks.get(target);
  if (!stack) {
    stack = new ModalStack(target);
    modalStacks.set(target, stack);
  }
  return stack.push(claim);
}

/**
 * Opt-in global-hotkey predicate: returns true when `event` belongs to an active modal, overlay Escape layer,
 * text input, or interactive/navigation widget, so the player's document hotkeys must ignore it.
 */
export function ownsPlayerKey(event: KeyboardEvent, win: Window = window): boolean {
  if (hasModalClaim(win)) return true;
  if (event.key === 'Escape') return hasEscapeClaim(win);
  const el = targetElement(event.target);
  if (!el) return false;
  if (el.closest(TEXT_INPUT_SELECTOR)) return true;
  if (ACTIVATION_KEYS.has(event.key) && el.closest(INTERACTIVE_SELECTOR)) return true;
  const modified = event.shiftKey || event.ctrlKey || event.metaKey || event.altKey;
  if (!modified && NAV_KEYS.has(event.key) && el.closest(NAV_WIDGET_SELECTOR)) return true;
  return false;
}

/**
 * Opt-in wheel predicate: returns true when `event` is a pinch/Ctrl+wheel zoom or targets a scrollable
 * panel, overlay, rail, menu, or notice surface, so the paused stage must not step frames.
 */
export function ownsPlayerWheel(event: WheelEvent): boolean {
  if (event.ctrlKey || event.metaKey) return true;
  const el = targetElement(event.target);
  return Boolean(el?.closest(WHEEL_SURFACE_SELECTOR));
}
