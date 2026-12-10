/** What a page made, released newest first; the stops run before any release, so no tick reaches a released part. */
export class ReleaseStack {
  private readonly releases: (() => void)[] = [];
  private readonly stops: (() => void)[] = [];

  add(release: () => void): void {
    this.releases.push(release);
  }

  onStop(stop: () => void): void {
    this.stops.push(stop);
  }

  stop(): unknown[] {
    return ReleaseStack.drain(this.stops, []);
  }

  release(): unknown[] {
    return ReleaseStack.drain(this.releases, ReleaseStack.drain(this.stops, []));
  }

  private static drain(list: (() => void)[], errors: unknown[]): unknown[] {
    for (let release = list.pop(); release; release = list.pop()) {
      try {
        release();
      } catch (error) {
        errors.push(error);
      }
    }
    return errors;
  }
}
