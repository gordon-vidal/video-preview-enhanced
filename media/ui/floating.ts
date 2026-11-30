import { autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/dom';
import type { Placement } from '@floating-ui/dom';

type PopoverElement = HTMLElement & { showPopover?: () => void; hidePopover?: () => void };

function isTopLayerOpen(el: HTMLElement): boolean {
  try {
    return el.matches(':popover-open');
  } catch {
    return false;
  }
}

/** Call after un-hiding the element. Never throws; a no-op where the Popover API is missing. */
export function showTopLayer(el: HTMLElement): boolean {
  const p = el as PopoverElement;
  if (typeof p.showPopover !== 'function') return false;
  try {
    if (!p.hasAttribute('popover')) p.setAttribute('popover', 'manual');
    if (!isTopLayerOpen(p)) p.showPopover();
    return true;
  } catch {
    p.removeAttribute('popover');
    return false;
  }
}

export function hideTopLayer(el: HTMLElement): void {
  const p = el as PopoverElement;
  if (typeof p.hidePopover !== 'function') return;
  try {
    if (isTopLayerOpen(p)) p.hidePopover();
  } catch {}
}

export interface PointOptions {
  padding?: number;
}

/** Must match VpeUi.clampToViewport: a surface's position before Floating UI answers, and in a fake DOM. */
function clampPoint(x: number, y: number, w: number, h: number, vw: number, vh: number, margin: number) {
  return {
    left: Math.max(margin, Math.min(x, vw - w - margin)),
    top: Math.max(margin, Math.min(y, vh - h - margin)),
  };
}

const pointTokens = new WeakMap<HTMLElement, number>();

/** Synchronous: the clamped position is set at once (a measurement right after the call sees it). */
export function positionAtPoint(el: HTMLElement, x: number, y: number, opts: PointOptions = {}): void {
  const padding = opts.padding ?? 4;
  const doc = el.ownerDocument;
  const root = doc.documentElement;
  const vw = (root && root.clientWidth) || doc.defaultView?.innerWidth || 0;
  const vh = (root && root.clientHeight) || doc.defaultView?.innerHeight || 0;
  const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : { width: 0, height: 0 };
  const w = el.offsetWidth || rect.width || 0;
  const h = el.offsetHeight || rect.height || 0;
  const pos = clampPoint(x, y, w, h, vw, vh, padding);
  el.style.left = `${pos.left}px`;
  el.style.top = `${pos.top}px`;

  const token = (pointTokens.get(el) ?? 0) + 1;
  pointTokens.set(el, token);
  // Clamp the point into the page first: flip() would put a menu for a point past the bottom edge still off-page.
  const px = Math.min(Math.max(x, 0), vw || x);
  const py = Math.min(Math.max(y, 0), vh || y);
  const reference = {
    getBoundingClientRect: () => ({ x: px, y: py, left: px, top: py, right: px, bottom: py, width: 0, height: 0 }),
  };
  computePosition(reference, el, {
    strategy: 'fixed',
    placement: 'bottom-start',
    // crossAxis: without it shift() moves only sideways, so a menu fitting neither below nor above stays off-screen.
    middleware: [flip({ padding }), shift({ padding, crossAxis: true })],
  }).then((r) => {
    if (pointTokens.get(el) !== token || el.hidden) return;
    el.style.left = `${r.x}px`;
    el.style.top = `${r.y}px`;
  }, () => {});
}

export interface AnchoredOptions {
  placement?: Placement;
  offset?: number;
  padding?: number;
  axis?: 'x' | 'y' | 'both';
  autoUpdate?: boolean;
}

/** Returns a cleanup that stops following and drops a late answer: call it on close or anchor change. */
export function positionAnchored(anchor: Element, el: HTMLElement, opts: AnchoredOptions = {}): () => void {
  const axis = opts.axis ?? 'both';
  const padding = opts.padding ?? 8;
  let live = true;
  const update = () => {
    computePosition(anchor, el, {
      strategy: 'fixed',
      placement: opts.placement ?? 'bottom',
      middleware: [offset(opts.offset ?? 4), flip({ padding }), shift({ padding })],
    }).then((r) => {
      if (!live || el.hidden) return;
      if (axis !== 'y') el.style.left = `${r.x}px`;
      if (axis !== 'x') el.style.top = `${r.y}px`;
    }, () => {});
  };
  let stop: () => void = () => {};
  if (opts.autoUpdate === false) {
    update();
  } else {
    try {
      stop = autoUpdate(anchor, el, update);
    } catch {
      update();
    }
  }
  return () => {
    live = false;
    stop();
  };
}
