import type { PanelId } from '../session/contracts';
import type { PageSession } from '../session/PageSession';
import type { ProbeContextMenu, ProbeControls, ProbeMenuSnapshot } from './types';

const PANEL_IDS: ReadonlySet<string> = new Set<PanelId>([
  'speed',
  'picture',
  'tracks',
  'settings',
  'compare',
  'sync',
  'inspect',
]);
const STAGE = '#vpe-svelte [data-stage]';

type PageWindow = Window & typeof globalThis;

/** The session's open panel and shortcuts sheet, driven by id. */
export class SessionProbeControls implements ProbeControls {
  constructor(private readonly session: PageSession) {}

  view(): string | null {
    return this.session.chrome.peek().panel?.id ?? null;
  }

  sheetOpen(): boolean {
    return this.session.chrome.peek().overlay === 'shortcuts';
  }

  show(view: string): void {
    if (!PANEL_IDS.has(view)) throw new Error(`svelte page: no panel ${view}`);
    this.session.execute({ type: 'openPanel', panel: view as PanelId });
  }

  closeAll(): void {
    const chrome = this.session.chrome.peek();
    if (chrome.overlay) this.session.execute({ type: 'closeOverlay' });
    if (chrome.panel) this.session.execute({ type: 'closePanel' });
  }
}

/** The stage's right-click menu, opened and closed the way a user does. */
export class StageProbeContextMenu implements ProbeContextMenu {
  constructor(
    private readonly doc: Document,
    private readonly win: Window | null,
  ) {}

  open(x: number, y: number): void {
    const stage = this.doc.querySelector<HTMLElement>(STAGE);
    const win = this.win as PageWindow | null;
    if (!stage || !win) throw new Error('svelte page: no stage to right-click');
    const r = stage.getBoundingClientRect();
    const cx = Math.min(Math.max(r.left + 1, x), r.right - 1);
    const cy = Math.min(Math.max(r.top + 1, y), r.bottom - 1);
    const hit = this.doc.elementFromPoint(cx, cy);
    const on = hit && stage.contains(hit) ? hit : stage;
    on.dispatchEvent(
      new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: cx, clientY: cy, button: 2 }),
    );
  }

  close(): void {
    const win = this.win as PageWindow | null;
    if (win) win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  }

  snapshot(): ProbeMenuSnapshot | null {
    const menu = this.doc.querySelector(`${STAGE} [role="menu"]`);
    if (!menu) return null;
    const text = (e: Element | null): string => (e?.textContent || '').replace(/\s+/g, ' ').trim();
    const r = menu.getBoundingClientRect();
    return {
      label: menu.getAttribute('aria-label'),
      items: Array.from(menu.querySelectorAll('button')).map((b) => ({
        label: text(b.querySelector('span')).replace(/^✓ /, ''),
        key: text(b.querySelector('kbd')),
        role: b.getAttribute('role'),
        checked: b.getAttribute('aria-checked'),
      })),
      seps: menu.querySelectorAll('[role="separator"]').length,
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
    };
  }
}
