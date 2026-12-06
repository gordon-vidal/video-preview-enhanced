import type { IPagePlatform, TileMessage } from './contracts';
import { tileMessageOf } from './VsCodeHostAdapter';

export interface HostRouteTargets {
  readonly platform: Pick<IPagePlatform, 'receive'>;
  readonly session: { receive(message: unknown): unknown };
  readonly view: { onTileMessage(message: TileMessage): void };
}

/** The session's own messages, those no view policy wraps. */
export const SESSION_MESSAGE_TYPES = Object.freeze(['toast', 'capture', 'fullscreen'] as const);

/**
 * What src/ posts that the route takes nowhere: ffmpegState has no reader on the page; the debug command's messages
 * are read by media/debug-probe.js's own window listener (debug) or by none (the bench ones).
 */
export const IGNORED_HOST_TYPES = Object.freeze(['ffmpegState', 'debug', 'benchStart', 'bench', 'benchFs'] as const);

const isSessionType = (type: string): boolean => (SESSION_MESSAGE_TYPES as readonly string[]).includes(type);

/**
 * Each composition root's one route for a raw host message: the platform decodes its own, then the session its own,
 * then the view hears the Compare tile messages, decoded. Anything else goes nowhere; never throws on bad input.
 */
export function routeHostMessage(message: unknown, to: HostRouteTargets): void {
  if (typeof message !== 'object' || message === null || Array.isArray(message)) return;
  const type: unknown = (message as { readonly type?: unknown }).type;
  if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(message, 'type')) return;
  if (to.platform.receive(message)) return;
  if (isSessionType(type)) { to.session.receive(message); return; }
  const tile = tileMessageOf(message);
  if (tile) to.view.onTileMessage(tile);
}
