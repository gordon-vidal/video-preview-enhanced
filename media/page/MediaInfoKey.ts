/** The page's I key over the Svelte shell's Media info; the page hotkeys have already left out owned and typed keys. */
export class MediaInfoKey {
  private held = false;

  constructor(private readonly show: () => boolean) {}

  /** True when this press toggled Media info, or is the repeat of one that did. */
  readonly press = (event: KeyboardEvent): boolean => {
    if (event.repeat) return this.held;
    // keyCommand lets AltGr (Ctrl+Alt on Windows) through for typed symbols; I must stay unmodified for VS Code.
    this.held = !event.defaultPrevented && !event.ctrlKey && !event.altKey && this.show();
    return this.held;
  };
}
