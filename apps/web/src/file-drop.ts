export interface FileDropEvents {
  onFile(file: File): void;
  onRefused(why: string): void;
}

/**
 * Files dragged from the desktop. A drop anywhere on the page opens in the player, since the browser would otherwise
 * leave the page for the file; `frame` carries `is-drop` while a drag that holds files is over the window.
 */
export class FileDrop {
  private readonly listeners = new AbortController();

  constructor(
    win: Window,
    private readonly frame: HTMLElement,
    private readonly events: FileDropEvents,
  ) {
    const options = { signal: this.listeners.signal, capture: true };
    win.addEventListener('dragenter', (event) => this.over(event), options);
    win.addEventListener('dragover', (event) => this.over(event), options);
    win.addEventListener(
      'dragleave',
      (event) => {
        // Only a drag that leaves the window has nowhere it goes to.
        if (!event.relatedTarget) this.mark(false);
      },
      options,
    );
    win.addEventListener('dragend', () => this.mark(false), options);
    win.addEventListener('drop', (event) => this.drop(event), options);
  }

  dispose(): void {
    this.listeners.abort();
    this.mark(false);
  }

  private over(event: DragEvent): void {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    this.mark(true);
  }

  private drop(event: DragEvent): void {
    this.mark(false);
    if (!carriesFiles(event)) return;
    event.preventDefault();
    const items = Array.from(event.dataTransfer?.items ?? []);
    const files = Array.from(event.dataTransfer?.files ?? []);
    const [file] = files;
    if (!file) return;
    if (files.length > 1) this.events.onRefused('Drop one video at a time.');
    else if (items.some((item) => item.webkitGetAsEntry?.()?.isDirectory))
      this.events.onRefused(`“${file.name}” is a folder. Drop a video file.`);
    else this.events.onFile(file);
  }

  private mark(on: boolean): void {
    this.frame.classList.toggle('is-drop', on);
  }
}

function carriesFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files');
}
