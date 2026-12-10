import type { ClipId } from '../session/contracts';

/** live: go on. ended: the mount or the request was cancelled, so nothing more happens. stale: the clip changed. */
export type TicketState = 'live' | 'ended' | 'stale';

/**
 * Taken when a request arrives and checked right before each side effect (a post, a clipboard write, a seek):
 * an answer that comes back after an await may belong to a clip that is no longer the one asked about.
 */
export class CaptureTicket {
  constructor(
    readonly clipId: ClipId,
    private readonly signals: readonly AbortSignal[],
    private readonly holds: () => boolean,
  ) {}

  state(): TicketState {
    if (this.signals.some((s) => s.aborted)) return 'ended';
    return this.holds() ? 'live' : 'stale';
  }

  live(): boolean {
    return this.state() === 'live';
  }
}

/** A clip that leaves the tab and comes back is a new generation: tickets of the old one are stale. */
export class ClipGenerations {
  private readonly generations = new Map<ClipId, number>();
  private next = 1;

  constructor(private readonly tiles: () => readonly ClipId[]) {
    this.sync();
  }

  sync(): void {
    const tiles = this.tiles();
    for (const id of [...this.generations.keys()]) if (!tiles.includes(id)) this.generations.delete(id);
    for (const id of tiles) if (!this.generations.has(id)) this.generations.set(id, this.next++);
  }

  /** null when the tab does not show `clipId`. */
  ticket(clipId: ClipId, signals: readonly AbortSignal[]): CaptureTicket | null {
    this.sync();
    const generation = this.generations.get(clipId);
    if (generation === undefined) return null;
    return new CaptureTicket(clipId, signals, () => {
      this.sync();
      return this.generations.get(clipId) === generation;
    });
  }
}
