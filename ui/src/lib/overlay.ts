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

/** Moves the element into the host's message stack; reads the host in the attachment so it follows a late bind. */
export function intoMessageStack(host: OverlayHost): Attachment<HTMLElement> {
  return (node) => {
    const stack = host.messageStack;
    if (!stack) return;
    stack.append(node);
    return () => node.remove();
  };
}
