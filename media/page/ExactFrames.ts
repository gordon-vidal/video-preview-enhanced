import { bestEffort } from '../playback/best-effort';
import type { CommittedPicture } from '../ui/PictureProvenance';
import type { ExactRequester, PageConfig, PageDecoder } from './types';
import type { WidgetLookup } from './WidgetLookup';

/** HDR transfers, libav numbers and ffprobe names: PQ, HLG. */
const HDR_TRC = new Set<unknown>([16, 18, 'smpte2084', 'arib-std-b67']);

export interface ExactFramesDeps {
  readonly widgets: WidgetLookup;
  readonly cfg: PageConfig;
  post(message: { type: string; [field: string]: unknown }): void;
  toast(text: unknown, ms?: unknown): void;
  log(line: string): void;
  player(id: string): PageDecoder | undefined;
  disposed(): boolean;
}

/** The receipt of the picture `p` shows now, marked lossy for a lossy Live transcode or native picture; null before its first. */
export const committedOf = (
  p: Pick<PageDecoder, 'committedPicture' | 'nativeLossy'> | null | undefined,
): CommittedPicture | null => {
  const c = p?.committedPicture?.() ?? null;
  return c && p?.nativeLossy ? { ...c, lossy: true } : c;
};

/** The receipt fields an exact request is made from. */
export type ExactPicture = Pick<CommittedPicture, 'sink' | 'revision' | 'sourceTime'>;

const keyOf = (c: ExactPicture): string => `${c.sink}:${c.revision}`;

/** The host's exact pictures of shown frames (media/exactframe.js), one requester per clip. */
export class ExactFrames {
  private readonly requesters = new Map<string, ExactRequester>();
  private nextRequest = 0;

  constructor(private readonly deps: ExactFramesDeps) {}

  /** Not HDR: the host refuses it (src/exact_frame.js unsupported()). */
  usable(p: PageDecoder | null | undefined): p is PageDecoder {
    const X = this.deps.widgets.get('VpeExact');
    if (!X || !p || !X.available(p, this.deps.cfg)) return false;
    const info = p.info || {};
    return !(info.transcode && info.transcode.hdrTonemap) && !(info.video && HDR_TRC.has(info.video.colorTrc));
  }

  /** The committed picture's `sink:revision` (PictureProvenance key): sink lifetimes never repeat in the page. */
  keyOf(p: PageDecoder): string {
    const c = committedOf(p);
    return c ? keyOf(c) : '';
  }

  /**
   * The host's exact picture of `opts.picture`, else of the picture `p` has committed now: its key and the time asked
   * for come from that one receipt, never from the decoder's shown time (a quick still is ahead of it).
   */
  grab(
    id: string,
    p: PageDecoder | null | undefined,
    opts: { notify?: boolean; picture?: ExactPicture } = {},
  ): unknown {
    const X = this.deps.widgets.get('VpeExact');
    const of = opts.picture ?? committedOf(p);
    if (!X || this.deps.disposed() || !this.usable(p) || !of) return null;
    let ex = this.requesters.get(id);
    if (!ex) {
      const { deps } = this;
      ex = X.create({
        page: deps.cfg.page,
        toast: (text, ms) => deps.toast(text, ms),
        log: (s) => deps.log(s),
        // clipId routes the reply back to this controller (routeDecoder).
        post: (m) => deps.post({ ...m, clipId: id }),
        nextId: () => ++this.nextRequest,
        onFail: (_k, error) => deps.toast(X.failureText(deps.player(id), error), 4500),
      });
      this.requesters.set(id, ex);
    }
    return ex.grab(keyOf(of), of.sourceTime, opts);
  }

  requester(id: string): ExactRequester | undefined {
    return this.requesters.get(id);
  }

  /** The one clip with a requester, else null. */
  only(): string | null {
    return this.requesters.size === 1 ? ([...this.requesters.keys()][0] ?? null) : null;
  }

  invalidate(id: string): void {
    const ex = this.requesters.get(id);
    if (!ex) return;
    this.requesters.delete(id);
    bestEffort(() => ex.invalidate());
  }
}
