import { messageOf } from '../activation/errors';
import type { ClipLoader } from './clip-loader';
import { isFileClip } from './clip-prepare';
import type { ViewerCore } from './viewer-core';

/** The rest carries the other messages and lets a buffer grow. */
const USABLE = 0.8;

/**
 * Files the page plays as they are take what their bitrate asks from the link, whatever the others need. Once the link
 * is measured, one that needs more than its part of it goes over to Live transcode, for good (ADR 0012).
 */
export class DirectPlay {
  /** The part each file was last found to fit. */
  private readonly fits = new Map<string, number>();
  private checking = false;

  constructor(
    private readonly core: ViewerCore,
    private readonly loader: Pick<ClipLoader, 'reprepare'>,
    private readonly linkKbps: () => number | null,
  ) {}

  check(): void {
    if (this.checking) return;
    this.checking = true;
    this.checkAll()
      .catch((e: unknown) => this.core.log(`direct play: ${messageOf(e)}`))
      .finally(() => {
        this.checking = false;
      });
  }

  private async checkAll(): Promise<void> {
    const { core } = this;
    for (let next = this.next(); next; next = this.next()) {
      const { id, kbps } = next;
      this.fits.set(id, kbps);
      await this.loader.reprepare(id, `the link has ${kbps} kb/s for it`, {
        linkKbps: kbps,
        onlyIf: (fresh, old) => !!fresh.transcode && !old.transcode,
      });
      if (core.disposed) return;
    }
  }

  private next(): { id: string; kbps: number } | null {
    const { core } = this;
    const link = this.linkKbps();
    const { clips } = core.session;
    if (core.disposed || link === null || !clips.length) return null;
    const kbps = Math.floor((link * USABLE) / clips.length);
    const c = core
      .clips()
      .find(
        (x) => isFileClip(x) && !x.transcode && !x.native && kbps < (this.fits.get(x.id) ?? Number.POSITIVE_INFINITY),
      );
    return c ? { id: c.id, kbps } : null;
  }
}
