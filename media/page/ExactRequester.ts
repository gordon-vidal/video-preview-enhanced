import { bestEffort } from '../playback/best-effort';
import { type Clock, createSystemClock, type TimerId } from '../playback/clock';
import { isRec } from '../wire/schema';
import type { ExactModule, ExactRequester, PageConfig, PageDecoder } from './types';

const MATRIX: ReadonlyMap<unknown, number> = new Map([
  ['bt709', 709],
  ['bt601', 601],
  ['bt2020', 2020],
  ['smpte240m', 709],
]);
export const SLOW_MS = 250;
// Must exceed the host's own 20 s limit.
export const GIVE_UP_MS = 25000;

/** One exact picture as the host sent it, decoded. */
export interface ExactEntry {
  readonly key: string;
  readonly img: ImageBitmap;
  readonly w: number;
  readonly h: number;
  readonly png: Uint8Array;
  /** The source's colour matrix for the scopes: the PNG is RGB; 0 when unknown. */
  readonly matrix: number;
}

export type ExactResult = ExactEntry | { readonly error: string } | null;

export interface ExactRequesterOptions {
  readonly page: unknown;
  post(message: { type: string; reqId: number; [field: string]: unknown }): void;
  toast?(text: string, ms?: number): void;
  log?(line: string): void;
  onFail?(key: string, error: string): void;
  decode?(png: Uint8Array): Promise<ImageBitmap>;
  readonly clock?: Pick<Clock, 'setTimer' | 'clearTimer'>;
  /**
   * The page's request ids. A requester made again for a clip that left and came back must not reuse an id an old
   * reply can still carry.
   */
  nextId?(): number;
}

interface Pending {
  readonly id: number;
  readonly key: string;
  resolve: (result: ExactResult) => void;
  readonly timer: TimerId;
  /** Null until a caller that wants to be told is waiting; set once, so the toast never repeats. */
  slow: TimerId | null;
}

export function exactAvailable(player: PageDecoder | null | undefined, cfg: PageConfig): boolean {
  return !!(player && (player.remoteStream || player.nativeLossy) && !cfg['url'] && !cfg.sequence);
}

export function exactFailureText(player: PageDecoder | undefined, error: unknown): string {
  const pixels = player?.remoteStream ? 'live-transcode pixels' : 'reduced-resolution pixels';
  return `Exact frame unavailable (${error}); showing ${pixels}`;
}

/** Asks the host for one exact picture at a time and keeps the last one. */
export class HostExactRequester implements ExactRequester {
  private reqId = 0;
  private pending: Pending | null = null;
  private cache: ExactEntry | null = null;
  private failedKey: string | null = null;
  private readonly clock: Pick<Clock, 'setTimer' | 'clearTimer'>;

  constructor(private readonly o: ExactRequesterOptions) {
    this.clock = o.clock ?? createSystemClock();
  }

  /** Resolves the cached entry, {error}, or null when superseded or invalidated. */
  grab(key: string, time: number, { notify = true }: { notify?: boolean } = {}): Promise<ExactResult> {
    if (this.cache && this.cache.key === key) return Promise.resolve(this.cache);
    const waiting = this.pending;
    if (waiting && waiting.key === key) {
      if (notify) waiting.slow ??= this.slowToast();
      return new Promise((resolve) => {
        const prev = waiting.resolve;
        waiting.resolve = (r) => {
          prev(r);
          resolve(r);
        };
      });
    }
    this.finish(null);
    const id = this.o.nextId ? this.o.nextId() : ++this.reqId;
    return new Promise((resolve) => {
      const timer = this.clock.setTimer(() => {
        if (this.pending?.id === id) this.fail(key, 'no answer from the extension host');
      }, GIVE_UP_MS);
      const slow = notify ? this.slowToast() : null;
      this.pending = { id, key, resolve, timer, slow };
      this.o.post({ type: 'grabExactFrame', page: this.o.page, reqId: id, t: time });
    });
  }

  /** The host's reply ('exactFrame' message). Replies of another page or an older request are dropped. */
  async onReply(m: unknown): Promise<void> {
    const p = this.pending;
    if (!isRec(m) || m['page'] !== this.o.page || !p || m['reqId'] !== p.id) return;
    const png = m['png'];
    if (!(png instanceof Uint8Array)) {
      this.fail(p.key, String(m['error'] || 'failed'));
      return;
    }
    const img = await this.decoded(png);
    if (this.pending !== p) {
      img?.close?.();
      return;
    }
    if (!img) {
      this.fail(p.key, 'the picture could not be decoded');
      return;
    }
    this.drop();
    const entry: ExactEntry = {
      key: p.key,
      img,
      w: Number(m['w']) || img.width,
      h: Number(m['h']) || img.height,
      png,
      matrix: MATRIX.get(m['matrix']) ?? 0,
    };
    this.cache = entry;
    this.finish(entry);
  }

  peek(key: string): ExactEntry | null {
    return this.cache && this.cache.key === key ? this.cache : null;
  }

  invalidate(): void {
    this.finish(null);
    this.drop();
    this.failedKey = null;
  }

  failed(key: string): boolean {
    return this.failedKey === key;
  }

  inflight(key: string): boolean {
    return this.pending?.key === key;
  }

  private slowToast(): TimerId {
    return this.clock.setTimer(() => this.o.toast?.('Fetching exact frame…', 2000), SLOW_MS);
  }

  private async decoded(png: Uint8Array): Promise<ImageBitmap | null> {
    try {
      if (this.o.decode) return await this.o.decode(png);
      return await createImageBitmap(new Blob([png as Uint8Array<ArrayBuffer>], { type: 'image/png' }));
    } catch (e) {
      this.o.log?.(`exact frame: PNG decode failed: ${(e as { message?: unknown } | null)?.message || e}`);
      return null;
    }
  }

  private finish(result: ExactResult): void {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    this.clock.clearTimer(p.timer);
    this.clock.clearTimer(p.slow);
    p.resolve(result);
  }

  private fail(key: string, error: string): void {
    this.failedKey = key;
    this.o.log?.(`exact frame: ${error}`);
    this.o.onFail?.(key, error);
    this.finish({ error });
  }

  private drop(): void {
    const { cache } = this;
    bestEffort(() => cache?.img.close?.());
    this.cache = null;
  }
}

export const hostExact: ExactModule = {
  create: (o) => new HostExactRequester(o),
  available: exactAvailable,
  failureText: exactFailureText,
};
