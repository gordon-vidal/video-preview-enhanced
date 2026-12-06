import { render } from 'preact';
import { hideTopLayer, positionAtPoint, showTopLayer } from './floating';

export interface MenuItemEntry {
  readonly kind: 'item';
  readonly label: string;
  readonly key?: string;
  readonly checked?: boolean;
  readonly attrs?: Readonly<Record<string, string>>;
  readonly onPick: () => void;
}

export interface MenuSeparatorEntry {
  readonly kind: 'sep';
}

export type MenuEntry = MenuItemEntry | MenuSeparatorEntry;

export type MenuCloseReason = 'api' | 'action' | 'escape' | 'tab' | 'key' | 'outside' | 'blur' | 'resize' | 'dispose';

export interface FloatingMenuOptions {
  readonly menu: HTMLElement;
  readonly signal: AbortSignal;
  readonly itemSelector?: string;
  /** Close on any key the menu does not use, and let it through, so the player's shortcuts still fire. */
  readonly passThroughKeys?: boolean;
  readonly closeOnResize?: boolean;
  readonly margin?: number;
  /** Before the menu closes for a press outside it. */
  readonly onOutsideDown?: (e: Event) => void;
  readonly onClose?: (reason: MenuCloseReason) => void;
}

export interface MenuOpenOptions {
  readonly focusFirst?: boolean;
}

/** One row of every menu (docs/DESIGN.md): the check column, the label and the shortcut. */
export function MenuItem({ entry, onClick }: { entry: MenuItemEntry; onClick: (e: MouseEvent) => void }) {
  const checkable = entry.checked !== undefined;
  return (
    <button
      type="button"
      class="vpe-mi"
      role={checkable ? 'menuitemcheckbox' : 'menuitem'}
      aria-checked={checkable ? (entry.checked ? 'true' : 'false') : undefined}
      {...entry.attrs}
      onClick={onClick}
    >
      <span class="vpe-mi-check" aria-hidden="true">{entry.checked ? '✓' : ''}</span>
      <span class="vpe-mi-label">{entry.label}</span>
      {entry.key ? <span class="vpe-mi-key" aria-hidden="true">{entry.key}</span> : null}
    </button>
  );
}

export function MenuSeparator() {
  return <div class="vpe-msep" role="separator" />;
}

/** A menu at a point: top layer, roving focus, Escape back to the opener, closed by outside presses and blur. */
export class FloatingMenu {
  private readonly menu: HTMLElement;
  private readonly doc: Document;
  private readonly itemSelector: string;
  private readonly margin: number;
  private opener: HTMLElement | null = null;

  constructor(private readonly options: FloatingMenuOptions) {
    const { menu, signal } = options;
    this.menu = menu;
    this.doc = menu.ownerDocument;
    this.itemSelector = options.itemSelector ?? '[role^="menuitem"]';
    this.margin = options.margin ?? 4;
    const win = this.doc.defaultView;
    menu.addEventListener('keydown', (e) => this.onKey(e as KeyboardEvent), { signal });
    menu.addEventListener('click', (e) => e.stopPropagation(), { signal });
    this.doc.addEventListener('pointerdown', (e) => this.onDocDown(e), { capture: true, signal });
    if (win) {
      win.addEventListener('blur', () => this.close('blur'), { signal });
      if (options.closeOnResize) win.addEventListener('resize', () => this.close('resize'), { signal });
    }
    signal.addEventListener('abort', () => this.close('dispose'), { once: true });
  }

  isOpen(): boolean {
    return !this.menu.hidden;
  }

  items(): HTMLElement[] {
    return [...this.menu.querySelectorAll<HTMLElement>(this.itemSelector)];
  }

  open(entries: readonly MenuEntry[], x: number, y: number, opts: MenuOpenOptions = {}): void {
    if (this.options.signal.aborted) return;
    if (!this.isOpen()) this.opener = this.doc.activeElement as HTMLElement | null;
    const pick = (entry: MenuItemEntry) => (e: MouseEvent) => {
      e.stopPropagation();
      entry.onPick();
    };
    render(
      <>{entries.map((entry, i) => (entry.kind === 'sep' ? <MenuSeparator key={i} /> : <MenuItem key={i} entry={entry} onClick={pick(entry)} />))}</>,
      this.menu,
    );
    const menu = this.menu;
    menu.hidden = false;
    showTopLayer(menu);
    menu.style.left = '0px';
    menu.style.top = '0px';
    positionAtPoint(menu, x, y, { padding: this.margin });
    const first = this.items()[0];
    if (opts.focusFirst !== false && first) first.focus();
    else menu.focus();
  }

  close(reason: MenuCloseReason = 'api', opts: { refocus?: boolean } = {}): void {
    if (!this.isOpen()) return;
    hideTopLayer(this.menu);
    this.menu.hidden = true;
    render(null, this.menu);
    const back = this.opener;
    this.opener = null;
    if (opts.refocus && back && back.isConnected) back.focus();
    this.options.onClose?.(reason);
  }

  private onKey(e: KeyboardEvent): void {
    if (!this.isOpen()) return;
    const list = this.items();
    if (!list.length) return;
    const i = list.indexOf(this.doc.activeElement as HTMLElement);
    const n = list.length;
    let handled = true;
    switch (e.key) {
      case 'ArrowDown': list[i < 0 ? 0 : (i + 1) % n]?.focus(); break;
      case 'ArrowUp': list[i < 0 ? n - 1 : (i - 1 + n) % n]?.focus(); break;
      case 'Home': list[0]?.focus(); break;
      case 'End': list[n - 1]?.focus(); break;
      case 'Escape': this.close('escape', { refocus: true }); break;
      case 'Tab': this.close('tab', { refocus: true }); break;
      case 'Enter': case ' ': if (i >= 0) list[i]?.click(); break;
      default: handled = false;
    }
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (this.options.passThroughKeys) this.close('key');
  }

  private onDocDown(e: Event): void {
    if (!this.isOpen()) return;
    const t = e.target as Node | null;
    if (t && this.menu.contains(t)) return;
    this.options.onOutsideDown?.(e);
    this.close('outside');
  }
}
