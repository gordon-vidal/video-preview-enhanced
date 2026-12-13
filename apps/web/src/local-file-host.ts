import type { EngineReport } from '../../../media/platform/engine-host';
import type { HostToPage } from '../../../media/wire';
import type { WebClipFiles, WebHost } from './main';

/** A file the user picked: the page reads it through its own clip id, never by name or path. */
interface LocalClip {
  readonly id: string;
  readonly file: File;
}

export interface LocalFileHostEvents {
  onStatus(text: string): void;
}

/**
 * The web page's host for files on this computer, kept by clip id in the tab (nothing here fetches). The file that
 * played stays until a replacement shows a picture; one that cannot play brings it back at its last reported place.
 */
export class LocalFileHost implements WebHost {
  private post: ((message: unknown) => void) | null = null;
  private ready = false;
  private sent = false;
  private current: LocalClip | null = null;
  private played: LocalClip | null = null;
  private playedAt: number | null = null;
  private restoreAt: number | null = null;
  private next = 0;
  // Per load: the page saves its place under the clip id, so an id from an earlier load must never name a new file.
  private readonly load = randomId();

  constructor(
    private readonly files: WebClipFiles,
    private readonly events: LocalFileHostEvents = { onStatus() {} },
  ) {}

  connect(post: (message: unknown) => void): void {
    this.post = post;
  }

  /** Only the shown clip's position is read; nothing the page says is answered, kept or passed on. */
  onPageMessage(message: unknown): void {
    if (!isRec(message) || message['type'] !== 'pos') return;
    const t = message['t'];
    const played = this.played;
    if (played && played === this.current && message['clipId'] === played.id && typeof t === 'number' && t >= 0) {
      this.playedAt = t;
    }
  }

  onEngineReport(clipId: string, report: EngineReport): void {
    const current = this.current;
    if (!current || clipId !== current.id) return;
    if (report.type === 'playing') this.showed(current);
    else if (report.type === 'cannotPlay') this.cannotPlay(current, report.message);
  }

  /** The platform's ready: a file picked before it opens now. */
  pageReady(): void {
    this.ready = true;
    const clip = this.current;
    if (clip) this.show(clip, false);
  }

  open(file: File): void {
    const previous = this.current;
    this.next += 1;
    const clip: LocalClip = { id: `local-${this.load}-${this.next}`, file };
    this.files.add(clip.id, file);
    this.current = clip;
    this.restoreAt = null;
    this.events.onStatus('');
    if (this.ready) this.show(clip, this.sent);
    // The page has applied the message synchronously and dropped that clip's decoder; the clip that played stays.
    if (previous && previous !== this.played) this.files.remove(previous.id);
  }

  private showed(clip: LocalClip): void {
    const before = this.played;
    if (before === clip) {
      if (this.restoreAt !== null && this.post) {
        const back: HostToPage<'goto'> = { type: 'goto', clipId: clip.id, t: this.restoreAt };
        this.post(back);
      }
      this.restoreAt = null;
      return;
    }
    this.played = clip;
    this.playedAt = null;
    if (before) this.files.remove(before.id);
  }

  private cannotPlay(clip: LocalClip, message: string): void {
    const back = this.played;
    if (!back || back === clip) return;
    this.current = back;
    this.restoreAt = this.playedAt !== null && this.playedAt > 0 ? this.playedAt : null;
    this.show(back, true);
    this.files.remove(clip.id);
    this.events.onStatus(`“${clip.file.name}”: ${message} Still showing “${back.file.name}”.`);
  }

  private show(clip: LocalClip, replace: boolean): void {
    if (!this.ready || !this.post) return;
    const descriptor = {
      clipId: clip.id,
      label: clip.file.name,
      name: clip.file.name,
      size: clip.file.size,
      kind: 'file',
    };
    this.sent = true;
    if (replace) {
      // The extension's "this tab opens another file": WorkspaceModel.replaceVideo, frame 0 and paused.
      const open: HostToPage<'openVideo'> = {
        type: 'openVideo',
        clipId: clip.id,
        label: clip.file.name,
        clip: descriptor,
        replace: true,
      };
      this.post(open);
      return;
    }
    const state: HostToPage<'sessionState'> = {
      type: 'sessionState',
      clips: [descriptor],
      order: [clip.id],
      capture: false,
      maxVideos: 1,
      sourceKind: 'file',
    };
    this.post(state);
  }
}

function isRec(value: unknown): value is { readonly [key: string]: unknown } {
  return typeof value === 'object' && value !== null;
}

function randomId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}
