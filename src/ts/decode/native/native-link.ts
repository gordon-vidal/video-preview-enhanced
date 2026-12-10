// How frames reach the page: over the local frame server (http or WebSocket) once the webview connects, else as messages.
import * as frameserver from '../../frameserver';
import type { HostClock, TimerHandle } from '../../platform/clock';
import type { FrameLink } from './native-size';

const CONNECT_MS = 3000;

/** The decoder fields the frame link reads and moves. */
export interface LinkView {
  readonly transport: string;
  readonly origin: string | null | undefined;
  readonly disposed: boolean;
  readonly largeGrid: boolean;
  readonly onMessages: (() => void) | null | undefined;
  readonly clock: HostClock;
  readonly proc: object | null;
  channel: frameserver.Channel | null;
  link: FrameLink;
  connectTimer: TimerHandle | null;
  connectFrom: number;
  frameServerTransport: string | undefined;
  messagesTimer: TimerHandle | null;
  log(line: string): void;
  /** Lets open() go on once the link is decided. */
  settled(): void;
  flushWaiting(): void;
  toMessages(why: string): void;
}

export interface LinkOffer {
  readonly mode: 'ws' | 'http';
  readonly url: string;
}

/** Opens a frame server channel for this page; null when frames go as messages. */
export async function openLink(view: LinkView): Promise<LinkOffer | null> {
  const origin = view.origin;
  if (view.transport === 'message' || !origin) return null;
  try {
    await frameserver.start();
  } catch (e) {
    view.log(`native transport: message (frame server could not start: ${(e as Error).message})`);
    return null;
  }
  if (view.disposed) return null;
  const ch: frameserver.Channel = new frameserver.Channel({
    origin,
    onConnect: (kind) => {
      if (view.channel !== ch || view.link !== 'pending') return;
      view.clock.clear(view.connectTimer);
      view.link = 'stream';
      view.frameServerTransport = kind;
      view.log(
        `native transport: ${kind} (127.0.0.1:${frameserver.port}, connected after ${view.clock.now() - view.connectFrom} ms)`,
      );
      view.settled();
      view.flushWaiting();
    },
    onLost: (why) => {
      if (view.channel === ch) view.toMessages(`connection lost: ${why}`);
    },
  });
  view.channel = ch;
  view.link = 'pending';
  view.connectFrom = view.clock.now();
  view.connectTimer = view.clock.set(
    () => view.toMessages(`the editor did not connect within ${CONNECT_MS} ms`),
    CONNECT_MS,
  );
  const mode = view.transport === 'ws' ? 'ws' : 'http';
  let url = ch.urls()[mode];
  if (view.transport === 'fail') url = url.replace(/[0-9a-f]{64}$/, '0'.repeat(64)); // tests: a wrong token (403)
  return { mode, url };
}

/** Closes the channel and sends frames as messages from now on; true when a streaming run must restart. */
export function closeLink(view: LinkView, why: string): boolean {
  const restart = view.link === 'stream' && !!view.proc;
  const ch = view.channel;
  view.channel = null;
  view.clock.clear(view.connectTimer);
  if (ch) ch.close();
  view.link = 'message';
  view.log(`native transport: message (${why})`);
  view.settled();
  if (view.onMessages && (restart || view.largeGrid)) {
    view.messagesTimer = view.clock.set(() => {
      view.messagesTimer = null;
      if (!view.disposed && view.onMessages) view.onMessages();
    }, 0);
  }
  return restart;
}
