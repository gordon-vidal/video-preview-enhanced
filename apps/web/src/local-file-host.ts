import type { HostToPage } from '../../../media/wire';
import type { WebClipFiles, WebHost } from './main';

/** A file the user picked: the page reads it through its own clip id, never by name or path. */
interface LocalClip {
  readonly id: string;
  readonly file: File;
}

/**
 * The web page's host for files on this computer: each picked file is kept under its clip id and shown through the
 * session state the extension's host sends, once the page is ready. The file stays in the tab; nothing here fetches.
 */
export class LocalFileHost implements WebHost {
  private post: ((message: unknown) => void) | null = null;
  private ready = false;
  private current: LocalClip | null = null;
  private next = 0;
  // Per load: the page saves its place under the clip id, so an id from an earlier load must never name a new file.
  private readonly load = randomId();

  constructor(private readonly files: WebClipFiles) {}

  connect(post: (message: unknown) => void): void {
    this.post = post;
  }

  /** The page's reports (tiles, sizes, decoder requests) need no answer: the decoders read their file themselves. */
  onPageMessage(_message: unknown): void {}

  /** The platform's ready: a file picked before it opens now. */
  pageReady(): void {
    this.ready = true;
    this.sendState();
  }

  /** Shows `file` instead of the current clip. */
  open(file: File): void {
    const previous = this.current;
    this.next += 1;
    const clip: LocalClip = { id: `local-${this.load}-${this.next}`, file };
    this.files.add(clip.id, file);
    this.current = clip;
    this.sendState();
    // Before ready the page never saw it; after, HostRouter has applied the state synchronously and dropped its decoder.
    if (previous) this.files.remove(previous.id);
  }

  private sendState(): void {
    const clip = this.current;
    if (!this.ready || !this.post || !clip) return;
    const state: HostToPage<'sessionState'> = {
      type: 'sessionState',
      clips: [
        {
          clipId: clip.id,
          label: clip.file.name,
          name: clip.file.name,
          size: clip.file.size,
          kind: 'file',
        },
      ],
      order: [clip.id],
      capture: false,
      maxVideos: 1,
      sourceKind: 'file',
    };
    this.post(state);
  }
}

function randomId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}
