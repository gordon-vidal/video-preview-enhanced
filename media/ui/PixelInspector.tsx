import { render } from 'preact';

import {
  LOUPE_PX, LOUPE_SCALE, besidePointer, drawLoupe, gridLayout, pixelUnder, readout, yuvLine,
  type PixelRead, type PixelTarget,
} from './PixelProbe';

export { GRID_AT, LOUPE_PX } from './PixelProbe';
export type { PixelRead, PixelTarget, Yuv } from './PixelProbe';

export type InspectorMode = 'loupe' | 'readout';

export interface PixelInspectorOptions {
  readonly stageEl: HTMLElement;
  /** The picture on screen and its pixel size, or null when none shows. */
  readonly getTarget: () => PixelTarget | null;
  /** (x, y) are picture pixels. */
  readonly read: (x: number, y: number) => PixelRead | null;
  readonly gridAllowed?: () => boolean;
}

export interface PixelInspectorState {
  readonly mode: InspectorMode | null;
  readonly grid: boolean;
  readonly shown: boolean;
  readonly text: string;
  readonly last: { readonly x: number; readonly y: number; readonly text: string } | null;
}

const attempt = <T,>(fn: () => T): T | null => { try { return fn(); } catch { return null; } };

/** The pixel read-out under the pointer (#pxread, with its loupe) and the pixel grid from 800 % (#pxgrid). */
export class PixelInspector {
  private readonly doc: Document;
  private readonly grid: HTMLElement;
  private readonly readout: HTMLElement;
  private readonly owned: HTMLElement[] = [];
  private loupe: HTMLCanvasElement | null = null;
  private loupeShown = false;
  private readonly scratch: { tile: HTMLCanvasElement | null } = { tile: null };
  private mode: InspectorMode | null = null;
  private mouse: { x: number; y: number } | null = null;
  private queued = false;
  private seq = 0;
  private text = '';
  private last: PixelInspectorState['last'] = null;
  private readonly lifetime = new AbortController();

  constructor(private readonly o: PixelInspectorOptions) {
    this.doc = o.stageEl.ownerDocument;
    this.grid = this.own('div', 'pxgrid');
    this.readout = this.own('div', 'pxread');
    const signal = this.lifetime.signal;
    o.stageEl.addEventListener('pointermove', (e) => this.onMove(e), { signal });
    o.stageEl.addEventListener('pointerleave', () => { this.mouse = null; if (this.mode) this.hide(); }, { signal });
  }

  setMode(m: string | null): void {
    this.mode = m === 'loupe' || m === 'readout' ? m : null;
    this.o.stageEl.classList.toggle('inspecting', !!this.mode);
    if (!this.mode) this.hide();
    else if (this.mouse) this.pick();
  }

  refresh(): void {
    this.layoutGrid();
    if (this.mode && this.mouse) this.pick();
  }

  getState(): PixelInspectorState {
    return { mode: this.mode, grid: !this.grid.hidden, shown: !this.readout.hidden, text: this.readout.hidden ? '' : this.text, last: this.last };
  }

  /** A pending YUV answer or animation frame changes nothing after this. */
  dispose(): void {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort();
    this.o.stageEl.classList.remove('inspecting');
    render(null, this.readout);
    for (const e of this.owned) e.remove();
  }

  pick(): void {
    if (this.lifetime.signal.aborted || !this.mode || !this.mouse) return;
    const t = attempt(() => this.o.getTarget());
    const at = pixelUnder(t, this.mouse.x, this.mouse.y);
    if (!at) { this.hide(); return; }
    const r = readout(at.x, at.y, attempt(() => this.o.read(at.x, at.y)));
    if (!r) { this.hide(); return; }
    const mine = ++this.seq;
    r.yuv?.then((v) => {
      if (!v || this.lifetime.signal.aborted || mine !== this.seq || this.readout.hidden) return;
      this.draw(`${this.text}\n${yuvLine(v)}`);
    }, () => undefined);
    this.last = { x: r.x, y: r.y, text: r.lines.join(' ') };
    this.loupeShown = this.mode === 'loupe' && !!r.block;
    this.draw(r.lines.join('\n'));
    if (r.block && this.loupeShown && this.loupe && !drawLoupe(this.loupe, r.block, this.scratch)) {
      this.loupeShown = false;
      this.loupe.hidden = true;
    }
    this.readout.hidden = false;
    this.place();
  }

  private own(tag: string, id: string): HTMLElement {
    let e = this.doc.getElementById(id);
    if (!e) {
      e = this.doc.createElement(tag);
      e.id = id;
      this.o.stageEl.appendChild(e);
      this.owned.push(e);
    }
    e.hidden = true;
    return e;
  }

  private onMove(e: PointerEvent): void {
    if (e.pointerType === 'touch') return;
    this.mouse = { x: e.clientX, y: e.clientY };
    if (!this.mode || this.queued) return;
    this.queued = true;
    const win = this.doc.defaultView;
    if (win && typeof win.requestAnimationFrame === 'function') {
      win.requestAnimationFrame(() => { this.queued = false; this.pick(); });
    } else { this.queued = false; this.pick(); }
  }

  private hide(): void {
    this.readout.hidden = true;
    this.last = null;
  }

  private draw(text: string): void {
    this.text = text;
    render(
      <>
        <canvas
          class="loupe"
          width={LOUPE_PX * LOUPE_SCALE}
          height={LOUPE_PX * LOUPE_SCALE}
          hidden={!this.loupeShown}
          ref={(c) => { this.loupe = c; }}
        />
        <div>{text}</div>
      </>,
      this.readout,
    );
  }

  private place(): void {
    const mouse = this.mouse;
    if (!mouse) return;
    const at = besidePointer(mouse, this.o.stageEl.getBoundingClientRect(), this.readout.offsetWidth || 0, this.readout.offsetHeight || 0);
    this.readout.style.left = `${at.left}px`;
    this.readout.style.top = `${at.top}px`;
  }

  private layoutGrid(): void {
    const g = gridLayout(attempt(() => this.o.getTarget()), this.o.stageEl.getBoundingClientRect(), this.o.gridAllowed ? this.o.gridAllowed() : true);
    if (!g) { this.grid.hidden = true; return; }
    const s = this.grid.style;
    s.left = `${g.left}px`;
    s.top = `${g.top}px`;
    s.width = `${g.width}px`;
    s.height = `${g.height}px`;
    s.backgroundSize = `${g.cellWidth}px ${g.cellHeight}px`;
    s.backgroundPosition = `${g.offsetX}px ${g.offsetY}px`;
    this.grid.hidden = false;
  }
}
