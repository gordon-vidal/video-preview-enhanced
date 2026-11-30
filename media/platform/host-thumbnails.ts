import type { HostThumb, HostThumbAsk, HostThumbPicture } from './engine-host';
import { systemTimerClock, type TimerClock } from './timer';
import type { WebviewChannel } from './vscode-byte-source';

/** Page -> host: one seek-bar picture (src/thumbhost.js); the same message with `cancel: true` withdraws it. */
export interface ThumbRequest {
  readonly type: 'thumb';
  readonly page: number | undefined;
  readonly id: number;
  readonly t: number;
  readonly w: number;
  readonly h: number;
  readonly mode: HostThumbAsk['mode'];
  readonly pass?: true;
  readonly to?: number | undefined;
  readonly step?: number | undefined;
  readonly gpu?: boolean;
  readonly cancel?: true;
}

type WireBytes = ArrayLike<number> | ArrayBuffer | null;

/** Host -> page: the answer to a ThumbRequest (src/thumbhost.js). */
export interface HostThumbReply {
  readonly type: 'thumb';
  readonly page?: number;
  readonly id: number;
  readonly rel?: number;
  readonly w?: number;
  readonly h?: number;
  readonly fmt?: string;
  readonly data?: WireBytes;
  readonly next?: { readonly rel: number; readonly data?: WireBytes } | null;
  readonly more?: ReadonlyArray<{ readonly rel: number; readonly data?: WireBytes } | null>;
  readonly end?: boolean;
  readonly kn?: null;
  readonly cpu?: number;
  readonly gpu?: string;
}

const ASK_MS = 10e3;
const SWEEP_MS = 30e3;

const picture = (x: { readonly rel: number; readonly data?: WireBytes } | null | undefined): HostThumbPicture | null =>
  (x && x.data ? { rel: x.rel, data: new Uint8Array(x.data) } : null);

/** Seek-bar pictures from the VS Code host: each ask times out, and an abort or timeout withdraws it there. */
export class HostThumbnailClient {
  private readonly waits = new Map<number, (thumb: HostThumb | null) => void>();
  private lastId = 0;

  constructor(
    private readonly channel: WebviewChannel,
    private readonly page: number | undefined,
    private readonly clock: TimerClock = systemTimerClock,
  ) {}

  request(ask: HostThumbAsk, signal: AbortSignal): Promise<HostThumb | null> {
    const id = ++this.lastId;
    const request: ThumbRequest = {
      type: 'thumb', page: this.page, id, t: Math.max(0, ask.t), w: ask.w, h: ask.h, mode: ask.mode,
      ...(ask.pass ? { pass: true } : {}),
      ...(ask.mode === 'sweep' ? { to: ask.to, step: ask.step, gpu: !!ask.gpu } : {}),
    };
    return new Promise((resolve) => {
      const cancel = (): void => {
        done(null);
        this.channel.postMessage({ ...request, cancel: true });
      };
      const done = (thumb: HostThumb | null): void => {
        this.clock.clear(timer);
        signal.removeEventListener('abort', cancel);
        this.waits.delete(id);
        resolve(thumb);
      };
      const timer = this.clock.set(cancel, ask.mode === 'sweep' ? SWEEP_MS : ASK_MS);
      this.waits.set(id, done);
      signal.addEventListener('abort', cancel, { once: true });
      this.channel.postMessage(request);
    });
  }

  receive(m: HostThumbReply): void {
    if (m.page !== this.page) return;
    const done = this.waits.get(m.id);
    if (!done) return;
    if (!m.data) { done(null); return; }
    const more = Array.isArray(m.more)
      ? m.more.map(picture).filter((x): x is HostThumbPicture => x !== null) : undefined;
    done({
      rel: m.rel, w: m.w, h: m.h, fmt: m.fmt, data: new Uint8Array(m.data),
      next: picture(m.next) ?? undefined, kn: m.kn === null ? null : undefined, more, end: m.end === true,
      cpu: Number.isFinite(m.cpu) ? m.cpu : undefined, gpu: typeof m.gpu === 'string' ? m.gpu : undefined,
    });
  }

  /** Every open ask answers null; nothing is withdrawn (the page is going away). */
  dispose(): void {
    for (const done of [...this.waits.values()]) done(null);
    this.waits.clear();
  }
}
