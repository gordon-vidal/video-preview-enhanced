import { createContext } from 'svelte';
import type { Attachment } from 'svelte/attachments';

export interface OverlayHost {
  /** Overlays portal here so they inherit the player's --vpe-* theme; undefined portals to body. */
  readonly portalTarget: HTMLElement | undefined;
  /** Overlays flip and shift to stay inside this box; undefined uses the viewport. */
  readonly collisionBoundary: HTMLElement | undefined;
  /** The top-centre column notices and toasts join, so a toast sits under a notice; undefined leaves them in place. */
  readonly messageStack: HTMLElement | undefined;
}

const [getOverlayHost, setOverlayHost, hasOverlayHost] = createContext<OverlayHost>();

const STANDALONE: OverlayHost = { portalTarget: undefined, collisionBoundary: undefined, messageStack: undefined };

export function provideOverlayHost(host: OverlayHost): void {
  setOverlayHost(host);
}

export function useOverlayHost(): OverlayHost {
  return hasOverlayHost() ? getOverlayHost() : STANDALONE;
}

const FALLBACK_STACK_CLASS =
  'pointer-events-none fixed top-2 left-1/2 z-messages box-border flex max-h-[calc(100%-16px)] w-max max-w-[min(32em,calc(100%-16px))] -translate-x-1/2 flex-col items-center gap-2 overflow-hidden';

function fallbackStackFor(doc: Document): HTMLElement {
  const existing = doc.body.querySelector<HTMLElement>(':scope > [data-vpe-message-stack="fallback"]');
  if (existing) return existing;
  const el = doc.createElement('div');
  el.setAttribute('data-vpe-message-stack', 'fallback');
  el.className = FALLBACK_STACK_CLASS;
  doc.body.append(el);
  return el;
}

/** Moves the element into the host's message stack (or a shared body fallback); reads the host in the attachment. */
export function intoMessageStack(host: OverlayHost): Attachment<HTMLElement> {
  return (node) => {
    const fallback = !host.messageStack;
    const stack = host.messageStack ?? fallbackStackFor(node.ownerDocument);
    stack.append(node);
    return () => {
      node.remove();
      if (fallback && !stack.childElementCount) stack.remove();
    };
  };
}
