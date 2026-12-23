interface Seen {
  readonly gen: number;
  readonly offset: number;
  readonly at: number;
}

/**
 * How many seconds the tiles that play together have played, from the place each one reports with its reads. It stands
 * still when they do, so what a waiting tile still has is known without hearing from that tile again.
 */
export class GroupPlayhead {
  private played = 0;
  private readonly seen = new WeakMap<object, Seen>();

  get seconds(): number {
    return this.played;
  }

  /** `tile` is `at` seconds into its video; after a seek (a new `gen`) or a loop it goes on from where the group is. */
  report(tile: object, gen: number, at: number): void {
    const last = this.seen.get(tile);
    const goesOn = !!last && last.gen === gen && at >= last.at;
    const offset = goesOn ? last.offset : this.played - at;
    this.played = Math.max(this.played, offset + at);
    this.seen.set(tile, { gen, offset, at });
  }
}
