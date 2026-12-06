import { render } from 'preact';

/** Odd: the centre pixel is the cursor. Same values as media/inspect.js. */
export const LOUPE_PX = 15;
const LOUPE_SCALE = 8;
/** Same threshold as media/inspect.js: 8 CSS px per video pixel. */
export const GRID_AT = 8;

export interface PixelTarget {
  readonly rect: { readonly left: number; readonly top: number; readonly width: number; readonly height: number };
  readonly width: number;
  readonly height: number;
}

export interface Yuv {
  readonly y: number;
  readonly u: number;
  readonly v: number;
  readonly depth: number;
}

/** `block`: LOUPE_PX² RGBA around the pixel; `yuv` may arrive later (WebCodecs frames answer through copyTo). */
export interface PixelRead {
  readonly block?: ArrayLike<number> | null;
  readonly rgb?: readonly number[] | null;
  readonly yuv?: Yuv | Promise<Yuv | null> | null;
  readonly rot?: number;
}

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

const hexOf = (r: number, g: number, b: number): string =>
  `#${[r, g, b].map((c) => c.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
const attempt = <T,>(fn: () => T): T | null => { try { return fn(); } catch { return null; } };
const yuvLine = (v: Yuv): string => `YUV ${v.y} ${v.u} ${v.v}  ${v.depth}-bit`;

/** The pixel read-out under the pointer (#pxread, with its loupe) and the pixel grid from 800 % (#pxgrid). */
export class PixelInspector {
  private readonly doc: Document;
  private readonly grid: HTMLElement;
  private readonly readout: HTMLElement;
  private readonly owned: HTMLElement[] = [];
  private loupe: HTMLCanvasElement | null = null;
  private loupeShown = false;
  private tile: HTMLCanvasElement | null = null;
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
    if (!t || !(t.rect.width > 0 && t.rect.height > 0) || !(t.width > 0 && t.height > 0)) { this.hide(); return; }
    const x = Math.floor(((this.mouse.x - t.rect.left) / t.rect.width) * t.width);
    const y = Math.floor(((this.mouse.y - t.rect.top) / t.rect.height) * t.height);
    if (x < 0 || y < 0 || x >= t.width || y >= t.height) { this.hide(); return; }
    const px = attempt(() => this.o.read(x, y));
    const c = ((LOUPE_PX >> 1) * LOUPE_PX + (LOUPE_PX >> 1)) * 4;
    const block = px?.block && px.block.length >= LOUPE_PX * LOUPE_PX * 4 ? px.block : null;
    const rgb = block ? [block[c] ?? 0, block[c + 1] ?? 0, block[c + 2] ?? 0] : px?.rgb ?? null;
    if (!rgb) { this.hide(); return; }
    const [R = 0, G = 0, B = 0] = rgb;
    const rot = px?.rot || 0;
    const lines = [`x ${x}  y ${y}${rot ? `  (turned ${rot}°)` : ''}`, `RGB ${R} ${G} ${B}  ${hexOf(R, G, B)}`];
    const yuv = px?.yuv ?? null;
    const mine = ++this.seq;
    if (yuv && 'then' in yuv) {
      yuv.then((v) => {
        if (!v || this.lifetime.signal.aborted || mine !== this.seq || this.readout.hidden) return;
        this.draw(`${this.text}\n${yuvLine(v)}`);
      }, () => undefined);
    } else if (yuv) lines.push(yuvLine(yuv));
    this.last = { x, y, text: lines.join(' ') };
    this.loupeShown = this.mode === 'loupe' && !!block;
    this.draw(lines.join('\n'));
    if (block && this.loupeShown && this.loupe && !this.drawLoupe(this.loupe, block, R + G + B)) {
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

  private drawLoupe(loupe: HTMLCanvasElement, block: ArrayLike<number>, sum: number): boolean {
    const ImageDataCtor = this.doc.defaultView?.ImageData ?? (globalThis as { ImageData?: typeof ImageData }).ImageData;
    const lctx = typeof loupe.getContext === 'function' ? loupe.getContext('2d') : null;
    if (!ImageDataCtor || !lctx) return false;
    if (!this.tile) {
      this.tile = this.doc.createElement('canvas');
      this.tile.width = LOUPE_PX;
      this.tile.height = LOUPE_PX;
    }
    const tctx = typeof this.tile.getContext === 'function' ? this.tile.getContext('2d') : null;
    if (!tctx) return false;
    tctx.putImageData(new ImageDataCtor(Uint8ClampedArray.from(block), LOUPE_PX, LOUPE_PX), 0, 0);
    lctx.imageSmoothingEnabled = false;
    lctx.clearRect(0, 0, loupe.width, loupe.height);
    lctx.drawImage(this.tile, 0, 0, loupe.width, loupe.height);
    const m = (LOUPE_PX >> 1) * LOUPE_SCALE;
    lctx.strokeStyle = sum > 382 ? '#000' : '#fff';
    lctx.strokeRect(m + 0.5, m + 0.5, LOUPE_SCALE - 1, LOUPE_SCALE - 1);
    return true;
  }

  private place(): void {
    const mouse = this.mouse;
    if (!mouse) return;
    const sr = this.o.stageEl.getBoundingClientRect();
    const bw = this.readout.offsetWidth || 0;
    const bh = this.readout.offsetHeight || 0;
    let left = mouse.x - sr.left + 18;
    let top = mouse.y - sr.top + 18;
    if (left + bw > sr.width - 4) left = mouse.x - sr.left - bw - 18;
    if (top + bh > sr.height - 4) top = mouse.y - sr.top - bh - 18;
    this.readout.style.left = `${Math.max(4, left)}px`;
    this.readout.style.top = `${Math.max(4, top)}px`;
  }

  private layoutGrid(): void {
    const t = attempt(() => this.o.getTarget());
    const k = t && t.width > 0 ? t.rect.width / t.width : 0;
    const allowed = this.o.gridAllowed ? this.o.gridAllowed() : true;
    if (!t || !(k >= GRID_AT) || !allowed) { this.grid.hidden = true; return; }
    const sr = this.o.stageEl.getBoundingClientRect();
    const r = { x: t.rect.left - sr.left, y: t.rect.top - sr.top, w: t.rect.width, h: t.rect.height };
    const x0 = Math.max(0, r.x);
    const y0 = Math.max(0, r.y);
    const x1 = Math.min(sr.width, r.x + r.w);
    const y1 = Math.min(sr.height, r.y + r.h);
    if (x1 <= x0 || y1 <= y0) { this.grid.hidden = true; return; }
    const s = this.grid.style;
    s.left = `${x0}px`;
    s.top = `${y0}px`;
    s.width = `${x1 - x0}px`;
    s.height = `${y1 - y0}px`;
    s.backgroundSize = `${r.w / t.width}px ${r.h / t.height}px`;
    s.backgroundPosition = `${r.x - x0}px ${r.y - y0}px`;
    this.grid.hidden = false;
  }
}
