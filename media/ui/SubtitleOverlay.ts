// The subtitle overlay (ADR 0004/0005 view layer): text cues in #subs placed over the displayed picture, picture
// subtitles (PGS / DVB / DVD) in .subs-pic, both drawn from media/session/subtitles/ cues. Only DOM work here: which
// cues show comes from SubtitleSession.cuesAt.
import type { BitmapCue, Cue, TextCue } from '../session/subtitles/cue';
import type { BitmapBox } from '../session/subtitles/BitmapCueIndex';
import type { BitmapRect } from '../session/subtitles/cue';
import type { SubtitleBackground } from '../session/subtitles/SubtitleSettings';

/** Client pixels. */
export interface ClientRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface SubtitleFrame {
  readonly cues: readonly Cue[];
  /** The displayed picture (zoom and pan included), or null when none shows. */
  readonly picture: ClientRect | null;
  /** The part of the page the picture may show in (the stage): text stays inside it. */
  readonly visible: ClientRect | null;
  /** How far the bottom text must rise to clear the bar or an open popover. */
  readonly liftPx: number;
  readonly sizePct: number;
  readonly background: SubtitleBackground;
}

/** The pixel helpers the session core has (passed in: the UI bundle imports types only from it). */
export interface BitmapPixels {
  rgba(r: BitmapRect): Uint8ClampedArray<ArrayBuffer>;
  box(r: BitmapRect, frame: readonly number[]): BitmapBox;
}

/** Draws text cues into a layer, rebuilding the DOM only when the shown cues change. */
class TextCueRenderer {
  private sig = '';
  private readonly ids = new WeakMap<Cue, number>();
  private nextId = 1;
  private readonly regions: readonly HTMLElement[];
  private readonly abs: HTMLElement;

  constructor(private readonly layer: HTMLElement) {
    const doc = layer.ownerDocument;
    layer.textContent = '';
    this.regions = ['top', 'middle', 'bottom'].map((n) => {
      const d = doc.createElement('div');
      d.className = `subs-region ${n}`;
      layer.appendChild(d);
      return d;
    });
    this.abs = doc.createElement('div');
    this.abs.className = 'subs-abs';
    layer.appendChild(this.abs);
  }

  render(cues: readonly TextCue[]): void {
    const sig = cues.map((c) => this.id(c)).join(',');
    if (sig === this.sig) return;
    this.sig = sig;
    for (const r of this.regions) r.textContent = '';
    this.abs.textContent = '';
    for (const c of cues) {
      const el = this.cueElement(c);
      if (c.pos) this.abs.appendChild(el);
      else this.regions[c.an >= 7 ? 0 : c.an >= 4 ? 1 : 2]?.appendChild(el);
    }
  }

  clear(): void { this.render([]); }

  private id(c: Cue): number {
    let v = this.ids.get(c);
    if (v === undefined) { v = this.nextId++; this.ids.set(c, v); }
    return v;
  }

  private cueElement(c: TextCue): HTMLElement {
    const doc = this.layer.ownerDocument;
    const el = doc.createElement('div');
    const h = (c.an - 1) % 3; // 0 left, 1 centre, 2 right
    el.className = `subs-cue h${h}`;
    el.setAttribute('dir', 'auto');
    if (c.scale && c.scale !== 1) el.style.fontSize = `${c.scale}em`;
    // One inline box per cue: Box draws its background per line around it.
    const text = doc.createElement('span');
    text.className = 'subs-text';
    c.lines.forEach((line, k) => {
      if (k) text.appendChild(doc.createElement('br'));
      for (const r of line) {
        const s = doc.createElement('span');
        s.textContent = r.text;
        if (r.i) s.style.fontStyle = 'italic';
        if (r.b) s.style.fontWeight = '800';
        const deco = `${r.u ? 'underline ' : ''}${r.s ? 'line-through' : ''}`.trim();
        if (deco) s.style.textDecoration = deco;
        if (r.c) s.style.color = r.c;
        text.appendChild(s);
      }
    });
    el.appendChild(text);
    if (c.pos) {
      const v = c.an >= 7 ? 0 : c.an >= 4 ? -50 : -100;
      el.classList.add('pos');
      el.style.left = `${c.pos.x * 100}%`;
      el.style.top = `${c.pos.y * 100}%`;
      el.style.transform = `translate(${-50 * h}%, ${v}%)`;
    }
    return el;
  }
}

/** Draws the shown picture into `box` (an element covering the whole picture): one canvas per rect. */
class BitmapCueRenderer {
  private cur: BitmapCue | null = null;

  constructor(private readonly box: HTMLElement, private readonly pixels: BitmapPixels) {}

  render(cues: readonly BitmapCue[]): void {
    const c = cues[0] ?? null;
    if (c === this.cur) return;
    this.cur = c;
    this.box.textContent = '';
    if (!c) return;
    const doc = this.box.ownerDocument;
    for (const r of c.rects) {
      const cv = doc.createElement('canvas');
      cv.width = r.w;
      cv.height = r.h;
      cv.className = 'subs-bitmap';
      const g = typeof cv.getContext === 'function' ? cv.getContext('2d') : null;
      if (g && typeof ImageData === 'function') g.putImageData(new ImageData(this.pixels.rgba(r), r.w, r.h), 0, 0);
      const b = this.pixels.box(r, c.frame);
      Object.assign(cv.style, { left: `${b.left}%`, top: `${b.top}%`, width: `${b.width}%`, height: `${b.height}%` });
      this.box.appendChild(cv);
    }
  }

  clear(): void { this.render([]); }
}

const px = (n: number): string => `${Math.round(n * 10) / 10}px`;

export class SubtitleOverlay {
  private readonly text: TextCueRenderer;
  private readonly pic: HTMLElement;
  private readonly picFrame: HTMLElement;
  private readonly bitmaps: BitmapCueRenderer;
  private placed = '';
  private picPlaced = '';
  private disposed = false;

  /** `layer` is #subs (position: fixed); the picture box goes right before it. */
  constructor(private readonly layer: HTMLElement, pixels: BitmapPixels) {
    const doc = layer.ownerDocument;
    this.text = new TextCueRenderer(layer);
    this.pic = doc.createElement('div');
    this.pic.className = 'subs-pic';
    this.pic.hidden = true;
    this.picFrame = doc.createElement('div');
    this.picFrame.className = 'subs-frame';
    this.pic.appendChild(this.picFrame);
    layer.parentNode?.insertBefore(this.pic, layer);
    this.bitmaps = new BitmapCueRenderer(this.picFrame, pixels);
  }

  render(frame: SubtitleFrame): void {
    if (this.disposed) return;
    const text = frame.cues.filter((c): c is TextCue => c.kind === 'text');
    const pics = frame.cues.filter((c): c is BitmapCue => c.kind === 'bitmap');
    if (pics.length && frame.picture && this.placePicture(frame.picture, frame.visible)) {
      this.pic.hidden = false;
      this.bitmaps.render(pics);
    } else this.hidePictures();
    if (text.length && frame.picture && this.placeOverPicture(frame.picture, frame.liftPx, frame)) {
      this.layer.setAttribute('data-bg', frame.background);
      this.layer.hidden = false;
      this.text.render(text);
    } else this.hideText();
  }

  hide(): void {
    this.hideText();
    this.hidePictures();
  }

  dispose(): void {
    this.hide();
    this.disposed = true;
    this.pic.parentNode?.removeChild(this.pic);
  }

  /**
   * Puts the text layer over the picture's visible part (actual size scrolls inside the stage) with its bottom
   * raised by `liftPx` as space allows; the font follows the picture and the size. False: too small.
   */
  private placeOverPicture(r: ClientRect, liftPx: number, o: Pick<SubtitleFrame, 'visible' | 'sizePct'>): boolean {
    const v = o.visible;
    const left = v ? Math.max(r.left, v.left) : r.left;
    const right = v ? Math.min(r.left + r.width, v.left + v.width) : r.left + r.width;
    const top = v ? Math.max(r.top, v.top) : r.top;
    const bottom = v ? Math.min(r.top + r.height, v.top + v.height) : r.top + r.height;
    if (right - left < 20 || bottom - top < 20) return false;
    const lift = Math.max(0, liftPx);
    const font = Math.max(12, Math.min(bottom - top, right - left) * 0.05) * o.sizePct / 100;
    const key = [left, top, right, bottom, lift, font].map((n) => n.toFixed(1)).join(',');
    if (key !== this.placed) {
      this.placed = key;
      const s = this.layer.style;
      s.left = px(left);
      s.top = px(top);
      s.width = px(right - left);
      s.height = px(bottom - top);
      s.fontSize = px(font);
      s.setProperty?.('--subs-lift', px(lift));
      s.setProperty?.('--subs-height', px(bottom - top));
    }
    return true;
  }

  /** Picture subtitles stay where they are in the picture: the frame covers the whole picture, the box clips it. */
  private placePicture(r: ClientRect, v: ClientRect | null): boolean {
    const left = v ? Math.max(r.left, v.left) : r.left;
    const right = v ? Math.min(r.left + r.width, v.left + v.width) : r.left + r.width;
    const top = v ? Math.max(r.top, v.top) : r.top;
    const bottom = v ? Math.min(r.top + r.height, v.top + v.height) : r.top + r.height;
    if (right - left < 4 || bottom - top < 4) return false;
    const key = [left, top, right, bottom, r.left, r.top, r.width, r.height].map((n) => n.toFixed(1)).join(',');
    if (key !== this.picPlaced) {
      this.picPlaced = key;
      Object.assign(this.pic.style, { left: `${left}px`, top: `${top}px`, width: `${right - left}px`, height: `${bottom - top}px` });
      Object.assign(this.picFrame.style, {
        left: `${r.left - left}px`, top: `${r.top - top}px`, width: `${r.width}px`, height: `${r.height}px`,
      });
    }
    return true;
  }

  private hideText(): void {
    this.text.clear();
    if (!this.layer.hidden) { this.layer.hidden = true; this.placed = ''; }
  }

  private hidePictures(): void {
    this.bitmaps.clear();
    if (!this.pic.hidden) { this.pic.hidden = true; this.picPlaced = ''; }
  }
}

/** For the classic page scripts (media/player-ui.js). */
export const createSubtitleOverlay = (layer: HTMLElement, pixels: BitmapPixels): SubtitleOverlay => new SubtitleOverlay(layer, pixels);
