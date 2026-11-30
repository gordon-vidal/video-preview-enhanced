import { BlobByteSource, type BlobLike, type ByteSource } from './byte-source';
import type { EngineHost, EngineReport } from './engine-host';

/** The engine on a plain web page over a `File` or `Blob`: no native decoder, reports go to `onReport`. */
export class BlobEngineHost implements EngineHost {
  readonly native = null;

  constructor(
    private readonly file: BlobLike,
    private readonly onReport: (report: EngineReport) => void = () => {},
  ) {}

  openBytes(): ByteSource { return new BlobByteSource(this.file); }

  report(report: EngineReport): void { this.onReport(report); }

  receive(): void {}

  dispose(): void {}
}
