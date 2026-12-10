import { BlobByteSource, type BlobLike, type ByteSource } from './byte-source';
import type { EngineHost, EngineReport } from './engine-host';

export class BlobEngineHost implements EngineHost {
  readonly native = null;

  constructor(
    private readonly file: BlobLike,
    private readonly onReport: (report: EngineReport) => void = () => {},
  ) {}

  openBytes(): ByteSource {
    return new BlobByteSource(this.file);
  }

  report(report: EngineReport): void {
    this.onReport(report);
  }

  /** The page routes host replies to every decoder's host; a file in the page has no host to hear from. */
  receive(_message: unknown): void {}

  dispose(): void {}
}
