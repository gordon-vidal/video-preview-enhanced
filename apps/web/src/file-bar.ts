/**
 * The player's file bar: the name of the file on screen, one Open video… button (the browser's own picker, no upload)
 * and one status line for what the last pick did. It sits between the site header and the player, outside both.
 */
export class FileBar {
  private readonly button: HTMLButtonElement;
  private readonly root: HTMLElement;
  private readonly name: HTMLSpanElement;
  private readonly status: HTMLDivElement;
  private readonly text: HTMLSpanElement;
  private readonly dismiss: HTMLButtonElement;
  private readonly input: HTMLInputElement;
  private readonly listeners = new AbortController();
  private disposed = false;

  constructor(doc: Document, open: (file: File) => void) {
    const signal = this.listeners.signal;
    this.root = el(doc, 'section', 'vpe-web-file');
    this.root.setAttribute('aria-label', 'Video file');
    const row = el(doc, 'div', 'vpe-web-file-row');
    this.name = el(doc, 'span', 'vpe-web-file-name');
    const note = el(doc, 'p', 'vpe-web-file-note');
    note.textContent = 'It plays in this browser tab and is never uploaded.';
    const hint = el(doc, 'p', 'vpe-web-file-note vpe-web-file-hint');
    hint.textContent = 'Or drop a file here: MP4, MOV, MKV, WebM, AVI and more';
    this.button = el(doc, 'button', 'vpe-web-open');
    this.button.type = 'button';
    this.button.textContent = 'Open video…';
    this.status = el(doc, 'div', 'vpe-web-status');
    this.text = el(doc, 'span', 'vpe-web-status-text');
    this.text.setAttribute('role', 'status');
    this.dismiss = el(doc, 'button', 'vpe-web-dismiss');
    this.dismiss.type = 'button';
    this.dismiss.textContent = '×';
    this.dismiss.setAttribute('aria-label', 'Dismiss message');
    this.dismiss.title = 'Dismiss message';
    this.dismiss.addEventListener('click', () => this.say(''), { signal });
    this.status.append(this.text, this.dismiss);
    this.input = el(doc, 'input', '');
    this.input.type = 'file';
    this.input.hidden = true;
    this.input.tabIndex = -1;
    this.input.setAttribute('aria-hidden', 'true');
    this.input.addEventListener(
      'change',
      () => {
        const file = this.input.files?.[0];
        this.input.value = '';
        if (file && !this.disposed) open(file);
      },
      { signal },
    );
    this.button.addEventListener('click', () => this.input.click(), { signal });
    row.append(this.name, this.button);
    this.root.append(row, hint, note, this.status, this.input);
    this.show('');
    this.say('');
  }

  get loaded(): boolean {
    return this.root.dataset['state'] === 'loaded';
  }

  /** In the DOM before the player boots, so ready is never observed without it. */
  placeBefore(player: HTMLElement): void {
    player.before(this.root);
  }

  /** The file on screen, '' before the first: empty, the bar is the stage's one Open video… action. */
  show(name: string): void {
    if (this.disposed) return;
    this.name.textContent = name;
    this.name.title = name;
    this.root.dataset['state'] = name ? 'loaded' : 'empty';
  }

  // A live region added or unhidden with its text is often not announced: empty, it stays mounted with no box.
  say(text: string): void {
    if (this.disposed) return;
    this.text.textContent = text;
    this.text.title = text;
    this.status.classList.toggle('is-on', !!text);
    this.dismiss.hidden = !text;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.listeners.abort();
    this.root.remove();
  }
}

function el<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, className: string): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  return node;
}
