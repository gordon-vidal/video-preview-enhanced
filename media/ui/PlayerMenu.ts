import { FloatingMenu, type MenuEntry } from './FloatingMenu';

export interface PlayerMenuState {
  readonly ready: boolean;
  readonly playing: boolean;
  readonly loop: boolean;
  readonly abSet: boolean;
  readonly file: boolean;
  readonly compareOpen: boolean;
}

export type PlayerMenuAction = 'playPause' | 'loop' | 'setA' | 'setB' | 'clearAB' | 'copyFrame' | 'saveFrame' | 'copyTime'
  | 'startCompare' | 'addToCompare' | 'keys' | 'cog';

export interface PlayerMenuItem {
  readonly id: string;
  readonly action: PlayerMenuAction;
  readonly label: string;
  readonly key?: string;
  readonly checked?: boolean;
}

export type PlayerMenuRow = PlayerMenuItem | { readonly sep: true };

export function playerMenuItems(s: PlayerMenuState): PlayerMenuRow[] {
  const groups: PlayerMenuItem[][] = [
    [
      { id: 'play', action: 'playPause', label: s.playing ? 'Pause' : 'Play', key: 'Space' },
      { id: 'loop', action: 'loop', label: 'Loop', key: 'R', checked: s.loop },
    ],
    s.ready ? [
      { id: 'setA', action: 'setA', label: 'Set Range Start (A)', key: 'A' },
      { id: 'setB', action: 'setB', label: 'Set Range End (B)', key: 'B' },
      ...(s.abSet ? [{ id: 'clearAB', action: 'clearAB' as const, label: 'Clear A–B Range', key: 'Backspace' }] : []),
    ] : [],
    s.ready ? [
      { id: 'copyFrame', action: 'copyFrame', label: 'Copy Frame', key: 'Ctrl+C' },
      { id: 'saveFrame', action: 'saveFrame', label: 'Save Frame as PNG…', key: 'S' },
      { id: 'copyTime', action: 'copyTime', label: 'Copy Timestamp', key: 'T' },
    ] : [],
    s.file ? [
      s.compareOpen
        ? { id: 'addToCompare', action: 'addToCompare', label: 'Add to Compare', key: 'Shift+D' }
        : { id: 'startCompare', action: 'startCompare', label: 'Start Compare', key: 'Shift+D' },
    ] : [],
    [
      { id: 'keys', action: 'keys', label: 'Keyboard Shortcuts', key: '?' },
      { id: 'playerSettings', action: 'cog', label: 'Settings…' },
    ],
  ];
  const out: PlayerMenuRow[] = [];
  for (const g of groups.filter((x) => x.length)) {
    if (out.length) out.push({ sep: true });
    out.push(...g);
  }
  return out;
}

export interface PlayerMenuOptions {
  readonly menu: HTMLElement;
  readonly bar: HTMLElement;
  readonly stage: HTMLElement;
  readonly signal: AbortSignal;
  readonly getState: () => PlayerMenuState;
  readonly run: (action: PlayerMenuAction) => void;
  readonly beforeOpen?: () => void;
  /** True while another view (the Svelte player) draws its own menus: this one then never opens by a right-click. */
  readonly suppressed?: () => boolean;
}

export interface PlayerMenuSnapshot {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly items: ReadonlyArray<{ id: string | undefined; role: string | null; checked: string | null; label: string | null | undefined; key: string }>;
  readonly seps: number;
  readonly focused: string;
}

const TEXT_FIELD = 'input:not([type=range]):not([type=button]), textarea, select, [contenteditable=""], [contenteditable="true"]';

/** The player's right-click menu. Not VS Code's native webview menu: that cannot right-align a shortcut, draw a check mark, or show over fullscreen. */
export class PlayerMenu {
  private readonly menu: FloatingMenu;
  private dismissedAtPress = false;

  constructor(private readonly options: PlayerMenuOptions) {
    const { signal } = options;
    const doc = options.menu.ownerDocument;
    // Capture phase, before the menu's outside-press handler.
    doc.addEventListener('pointerdown', () => { this.dismissedAtPress = false; }, { capture: true, signal });
    this.menu = new FloatingMenu({
      menu: options.menu, signal, passThroughKeys: true, closeOnResize: true,
      onOutsideDown: (e) => {
        const t = e.target as Node | null;
        this.dismissedAtPress = !(t && options.bar.contains(t));
      },
    });
    doc.addEventListener('contextmenu', (e) => this.onContextMenu(e as PointerEvent), { signal });
  }

  open(x: number, y: number, focusFirst = false): void {
    this.options.beforeOpen?.();
    const entries: MenuEntry[] = playerMenuItems(this.options.getState()).map((it) => ('sep' in it ? { kind: 'sep' } : {
      kind: 'item', label: it.label, key: it.key, checked: it.checked,
      attrs: { 'data-id': it.id, tabindex: '-1', ...(it.key ? { 'aria-keyshortcuts': it.key.replace('Ctrl', 'Control') } : {}) },
      onPick: () => {
        this.close(false);
        this.options.run(it.action);
      },
    }));
    this.menu.open(entries, x, y, { focusFirst });
  }

  close(refocus = false): void {
    this.menu.close('api', { refocus });
  }

  isOpen(): boolean {
    return this.menu.isOpen();
  }

  /** Whether the last press only closed this menu, so the picture's click that follows does not play or pause. */
  consumeDismiss(): boolean {
    const d = this.dismissedAtPress;
    this.dismissedAtPress = false;
    return d;
  }

  snapshot(): PlayerMenuSnapshot | null {
    if (!this.isOpen()) return null;
    const el = this.options.menu;
    const active = el.ownerDocument.activeElement as HTMLElement | null;
    return {
      left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight,
      items: this.menu.items().map((b) => ({
        id: b.dataset.id, role: b.getAttribute('role'), checked: b.getAttribute('aria-checked'),
        label: b.querySelector('.vpe-mi-label')?.textContent, key: b.querySelector('.vpe-mi-key')?.textContent || '',
      })),
      seps: el.querySelectorAll('[role=separator]').length,
      focused: active?.dataset?.id || '',
    };
  }

  private onContextMenu(e: PointerEvent): void {
    if (this.options.suppressed?.()) return;
    const t = e.target as Element | null;
    if (t && typeof t.closest === 'function' && t.closest(TEXT_FIELD)) return;
    e.preventDefault();
    const kb = e.pointerType === '';
    if (kb && !e.clientX && !e.clientY) {
      const r = this.options.stage.getBoundingClientRect();
      this.open(r.left + r.width / 2, r.top + r.height / 2, true);
    } else this.open(e.clientX, e.clientY, kb);
  }
}
