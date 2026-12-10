import type { FolderCarry, HandoffId } from './contracts';

export type { HandoffId } from './contracts';

export interface FolderHandoffOffer {
  readonly id: HandoffId;
  readonly carry: FolderCarry | null;
  readonly fromAutoNext: boolean;
}

/** One waiting folder rail handoff: delivered when the clip is ready (at once if it is), dropped on cancel. */
export class FolderHandoff {
  private ready = false;
  private waiting: FolderHandoffOffer | null = null;
  private disposed = false;

  constructor(private readonly deliver: (offer: FolderHandoffOffer) => void) {}

  get hasWaiting(): boolean {
    return this.waiting !== null;
  }

  offer(offer: FolderHandoffOffer): void {
    if (this.disposed) return;
    this.waiting = offer;
    this.flush();
  }

  cancel(id: HandoffId): void {
    if (this.waiting && this.waiting.id === id) this.waiting = null;
  }

  clipReady(): void {
    if (this.disposed) return;
    this.ready = true;
    this.flush();
  }

  dispose(): void {
    this.disposed = true;
    this.waiting = null;
  }

  private flush(): void {
    const offer = this.waiting;
    if (!offer || !this.ready) return;
    this.waiting = null;
    this.deliver(offer);
  }
}
