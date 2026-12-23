import type { KeyedDecoder } from './ExactFrames';
import type { ExactEntry } from './ExactRequester';
import type { PageDecoder } from './types';

/** How long the paused picture must stay before the host is asked for it. */
const SETTLE_MS = 150;

export interface SettledExactDeps {
  readonly doc: Document;
  /** Paused, with the pixel inspector or the scopes on. */
  needed(): boolean;
  clockPlayer(): PageDecoder | null;
  clockId(): string | null;
  grabExact(id: string, p: PageDecoder, opts: { notify: boolean }): unknown;
  pictureKeyOf(p: KeyedDecoder): string;
  exactUsable(p: PageDecoder | null): boolean;
  disposed(): boolean;
  landed(picture: HeldExact, frame: number): void;
}

/** The exact picture held for the paused frame, with the 2D context made for reading it. */
export interface HeldExact extends ExactEntry {
  ctx?: CanvasRenderingContext2D;
}

const usablePicture = (r: unknown): r is ExactEntry => {
  const e = r as Partial<ExactEntry> | null | undefined;
  return !!e && !!e.img && Number(e.w) > 0 && Number(e.h) > 0;
};

/** Fetches the host's exact picture once a paused frame has settled, and keeps it while it is the shown one. */
export class SettledExact {
  private exact: HeldExact | null = null;
  private settle = { key: '', at: 0 };
  private asked = '';

  constructor(private readonly deps: SettledExactDeps) {}

  readonly of = (p: KeyedDecoder | null | undefined): HeldExact | null =>
    this.exact && p && this.exact.key === this.deps.pictureKeyOf(p) ? this.exact : null;

  readonly ctxOf = (e: HeldExact): CanvasRenderingContext2D => {
    if (!e.ctx) {
      const c = this.deps.doc.createElement('canvas');
      c.width = e.w;
      c.height = e.h;
      e.ctx = c.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
      e.ctx.drawImage(e.img, 0, 0);
    }
    return e.ctx;
  };

  readonly waiting = (): boolean => !!this.wanting();

  readonly tick = (now: number): void => {
    const p = this.wanting();
    if (!p) {
      this.settle = { key: '', at: 0 };
      return;
    }
    const key = this.deps.pictureKeyOf(p);
    if (this.settle.key !== key) {
      this.settle = { key, at: now };
      return;
    }
    if (now - this.settle.at < SETTLE_MS) return;
    this.ask(p, key);
  };

  private ask(p: PageDecoder, key: string): void {
    this.asked = key;
    const frame = Number(p.currentFrame?.()) || 0;
    const got = this.deps.grabExact(this.deps.clockId() as string, p, { notify: false });
    if (!got) return;
    Promise.resolve(got).then(
      (r: unknown) => {
        if (this.deps.disposed() || !usablePicture(r)) return;
        const held: HeldExact = { ...r, key };
        this.exact = held;
        this.deps.landed(held, frame);
      },
      () => {},
    );
  }

  private wanting(): PageDecoder | null {
    if (!this.deps.needed()) return null;
    const p = this.deps.clockPlayer();
    if (!p || !this.deps.exactUsable(p) || (p.seekTarget !== null && p.seekTarget !== undefined)) return null;
    return this.of(p) || this.asked === this.deps.pictureKeyOf(p) ? null : p;
  }
}
