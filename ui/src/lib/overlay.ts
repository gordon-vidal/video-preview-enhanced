import { createContext } from 'svelte';

export interface OverlayHost {
  /** Overlays portal here so they inherit the player's --vpe-* theme; undefined portals to body. */
  readonly portalTarget: HTMLElement | undefined;
  /** Overlays flip and shift to stay inside this box; undefined uses the viewport. */
  readonly collisionBoundary: HTMLElement | undefined;
}

const [getOverlayHost, setOverlayHost, hasOverlayHost] = createContext<OverlayHost>();

const STANDALONE: OverlayHost = { portalTarget: undefined, collisionBoundary: undefined };

export function provideOverlayHost(host: OverlayHost): void {
  setOverlayHost(host);
}

export function useOverlayHost(): OverlayHost {
  return hasOverlayHost() ? getOverlayHost() : STANDALONE;
}
