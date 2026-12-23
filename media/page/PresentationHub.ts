import type { DecoderInfo } from '../playback/decoder-port';
import type { ClipId } from '../session/contracts';
import type { ShownPicture } from '../ui/PictureProvenance';
import { committedOf } from './ExactFrames';
import type { PageDecoder } from './types';

type PresentingDecoder = Pick<PageDecoder, 'committedPicture' | 'nativeLossy' | 'onPresented'> & {
  portInfo(): Pick<DecoderInfo, 'stepAdjacency'> | null;
};

interface Attached {
  readonly decoder: PresentingDecoder;
  readonly off: (() => void) | undefined;
}

/**
 * Tells what draws over a clip when its picture changes, whichever decoder shows it: watchers belong to the clip, so
 * they stay through a decoder replacement. It keeps no picture: a poke says "read again", and picture() reads the
 * decoder's own committed receipt.
 */
export class PresentationHub {
  private readonly decoders = new Map<ClipId, Attached>();
  private readonly watchers = new Map<ClipId, Set<{ readonly poke: () => void }>>();

  constructor(private readonly log: (line: string) => void) {}

  attach(clipId: ClipId, decoder: PresentingDecoder): void {
    this.decoders.get(clipId)?.off?.();
    this.decoders.set(clipId, { decoder, off: decoder.onPresented?.(() => this.poke(clipId)) });
    this.poke(clipId);
  }

  detach(clipId: ClipId): void {
    const attached = this.decoders.get(clipId);
    if (!attached) return;
    this.decoders.delete(clipId);
    attached.off?.();
    this.poke(clipId);
  }

  picture(clipId: ClipId): ShownPicture | null {
    const decoder = this.decoders.get(clipId)?.decoder;
    const committed = committedOf(decoder);
    if (!decoder || !committed) return null;
    const ownTime = Number.isFinite(committed.srcPts) || decoder.portInfo()?.stepAdjacency !== 'resampled';
    return { ...committed, timing: ownTime ? 'source' : 'resampled' };
  }

  onPicture(clipId: ClipId, poke: () => void): () => void {
    const watcher = { poke };
    const all = this.watchers.get(clipId) ?? new Set();
    this.watchers.set(clipId, all.add(watcher));
    return () => {
      all.delete(watcher);
      if (!all.size && this.watchers.get(clipId) === all) this.watchers.delete(clipId);
    };
  }

  dispose(): void {
    this.watchers.clear();
    for (const clipId of [...this.decoders.keys()]) this.detach(clipId);
  }

  /** One watcher's throw stops neither the others nor the decoder that is presenting. */
  private poke(clipId: ClipId): void {
    for (const watcher of [...(this.watchers.get(clipId) ?? [])]) {
      try {
        watcher.poke();
      } catch (error) {
        this.log(`picture watcher of ${clipId}: ${String(error)}`);
      }
    }
  }
}
