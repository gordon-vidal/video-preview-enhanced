export interface StartupLogDeps {
  log(line: string): void;
  /** The decoders now; one alone logs without its tile letter. */
  decoderCount(): number;
  /** The tile letter of a clip, or null when the tab does not show it. */
  letterOf(id: string): string | null;
  /** The tab's tiles, or null before the view mounted or after dispose. */
  tiles(): readonly string[] | null;
  presented(id: string): boolean;
  /** Seconds of the frame the clip's decoder shows (a frame given, or its own). */
  secondsOf(id: string, frame: number | undefined): number;
}

// Layer-4 scenarios wait for these start-up lines (test/vscode/cases/startup.js).
export class StartupLog {
  private firstFrame = false;
  private firstPictures = false;

  constructor(private readonly deps: StartupLogDeps) {}

  get complete(): boolean {
    return this.firstFrame && this.firstPictures;
  }

  decoderLog(id: string, a: readonly unknown[]): void {
    const line = a.map(String).join(' ');
    // media/engine.js logs it itself: notePresented must not log it again.
    if (/^first frame shown/.test(line)) this.firstFrame = true;
    if (this.deps.decoderCount() < 2) {
      this.deps.log(line);
      return;
    }
    this.deps.log(`[${this.deps.letterOf(id) ?? id}] ${line}`);
  }

  notePresented(id: string, frame?: number): void {
    const tiles = this.deps.tiles();
    if (!tiles) return;
    if (!this.firstFrame && (frame !== undefined || this.deps.presented(id))) {
      this.firstFrame = true;
      this.deps.log(`first frame shown at ${this.deps.secondsOf(id, frame).toFixed(3)} s`);
    }
    if (!this.firstPictures && tiles.length >= 2 && tiles.every((x) => this.deps.presented(x))) {
      this.firstPictures = true;
      this.deps.log('first pictures shown');
    }
  }
}
