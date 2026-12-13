import type { WebClipFiles, WebHost } from './main';

/** A file the user picked: the page reads it through its own clip id, never by name or path. */
interface LocalClip {
  readonly id: string;
  readonly file: File;
}

/**
 * The web page's host for files on this computer: it keeps each picked file under its clip id and tells the page
 * which clip to show with the session state the extension's host sends, once the page is ready. The file and its
 * name stay in the tab: the wire is the in-memory channel, and nothing here fetches.
 */
export class LocalFileHost implements WebHost {
  private post: ((message: unknown) => void) | null = null;
  private ready = false;
  private current: LocalClip | null = null;
  private next = 0;

  constructor(private readonly files: WebClipFiles) {}

  connect(post: (message: unknown) => void): void {
    this.post = post;
  }

  /** The page's reports (tiles, sizes, decoder requests) need no answer: the decoders read their file themselves. */
  onPageMessage(_message: unknown, _reply: (message: unknown) => void): void {}

  /** The platform's ready: a file picked before it opens now. */
  pageReady(): void {
    this.ready = true;
    this.sendState();
  }

  /** Shows `file` instead of the current clip. */
  open(file: File): void {
    const previous = this.current;
    this.next += 1;
    const clip: LocalClip = { id: `local-${this.next}`, file };
    this.files.add(clip.id, file);
    this.current = clip;
    this.sendState();
    // Before ready the page never saw it; after, HostRouter has applied the state synchronously and dropped its decoder.
    if (previous) this.files.remove(previous.id);
  }

  private sendState(): void {
    const clip = this.current;
    if (!this.ready || !this.post || !clip) return;
    this.post({
      type: 'sessionState',
      clips: [
        {
          clipId: clip.id,
          label: clip.file.name,
          name: clip.file.name,
          size: clip.file.size,
          kind: 'file',
          sourceKind: 'file',
        },
      ],
      order: [clip.id],
    });
  }
}
