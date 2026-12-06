import { FloatingMenu, type MenuCloseReason, type MenuEntry } from './FloatingMenu';

export interface TileMenuContext {
  readonly tile: number;
  readonly letter: string;
  readonly playing?: boolean;
  readonly isClock?: boolean;
  readonly isSound?: boolean;
  readonly offsetHint?: string;
  readonly timeHint?: string;
  /** Five or more tiles: a copy is the tile as shown, not the source frame. */
  readonly dense?: boolean;
  readonly canAdd?: boolean;
}

export type TileMenuAction = 'playPause' | 'setClock' | 'setSound' | 'offset' | 'copyFrame' | 'copyTime' | 'replace' | 'remove'
  | 'add' | 'leave' | 'keys' | 'settings';

export interface TileMenuItem {
  readonly id: TileMenuAction;
  readonly label: string;
  readonly hint?: string;
  readonly checked?: boolean;
}

/** `null` is a separator. */
export function tileMenuItems(c: TileMenuContext): Array<TileMenuItem | null> {
  const k = c.letter;
  return [
    { id: 'playPause', label: c.playing ? 'Pause' : 'Play', hint: 'Space' },
    null,
    { id: 'setClock', label: `${k} sets the clock`, checked: !!c.isClock },
    { id: 'setSound', label: `Sound from ${k}`, checked: !!c.isSound },
    { id: 'offset', label: `Offset of ${k}…`, hint: c.offsetHint || '' },
    null,
    { id: 'copyFrame', label: c.dense ? `Copy tile as shown (${k})` : `Copy frame (${k})` },
    { id: 'copyTime', label: `Copy timestamp (${k})`, hint: c.timeHint || '' },
    null,
    { id: 'replace', label: `Replace ${k}…` },
    { id: 'remove', label: `Remove ${k}` },
    ...(c.canAdd ? [{ id: 'add' as const, label: 'Add video…' }] : []),
    { id: 'leave', label: 'Leave compare' },
    null,
    { id: 'keys', label: 'Keyboard shortcuts', hint: '?' },
    { id: 'settings', label: 'Settings…' },
  ];
}

export interface TileMenuOptions {
  readonly menu: HTMLElement;
  readonly signal: AbortSignal;
  readonly onAction: (action: TileMenuAction, ctx: TileMenuContext) => void;
  readonly onClose?: (reason: MenuCloseReason) => void;
}

/** A Compare tile's right-click menu. Unlike the player's menu it keeps other keys (a letter does not close it). */
export class TileMenu {
  private readonly menu: FloatingMenu;

  constructor(private readonly options: TileMenuOptions) {
    const el = options.menu;
    this.menu = new FloatingMenu({
      menu: el, signal: options.signal, itemSelector: '.vpe-mi',
      onClose: (reason) => {
        delete el.dataset.tile;
        options.onClose?.(reason);
      },
    });
  }

  open(x: number, y: number, ctx: TileMenuContext): void {
    const entries: MenuEntry[] = tileMenuItems(ctx).map((it) => (it ? {
      kind: 'item', label: it.label, key: it.hint, checked: it.checked, attrs: { 'data-action': it.id },
      onPick: () => {
        this.menu.close('action');
        this.options.onAction(it.id, ctx);
      },
    } : { kind: 'sep' }));
    const el = this.options.menu;
    el.setAttribute('role', 'menu');
    el.dataset.tile = String(ctx.tile);
    this.menu.open(entries, x, y, { focusFirst: true });
  }

  close(): void {
    this.menu.close('api');
  }

  isOpen(): boolean {
    return this.menu.isOpen();
  }
}
