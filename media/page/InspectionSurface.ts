import { signal, type ReadonlySignal } from '@preact/signals-core';
import { type FitMode, pictureRect } from '../playback/picture-geometry';
import type { ClipId } from '../session/contracts';
import type { ChapterMark, InspectionControls, InspectionView, InspectorMode, ScopeMode } from '../session/HostPorts';
import type { InspectionPort, ScopesHandle, XrayHandle, XrayParts } from '../ui/inspectionPort';
import type { CommittedPicture, PictureBoundary } from '../ui/PictureProvenance';
import {
  type InspectMath,
  LOUPE_PX,
  type PixelRead,
  type PixelTarget,
  type ProbeDecoder,
  readBlock,
  yuvOf,
} from '../ui/PixelProbe';

/** null when `read` throws: a canvas the browser will not read back. */
function attempt<T>(read: () => T | null): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

/** The clock tile's decoder, as the tool hosts hold it. */
export interface ProbePlayer extends ProbeDecoder {
  readonly cv?: { readonly width: number; readonly height: number } | null;
  readonly canvas?: { readonly width: number; readonly height: number } | null;
  /** What names the picture it shows, for the exact frame held of it. */
  committedPicture?(): CommittedPicture | null;
  readonly nativeLossy?: boolean;
}

/** The host's exact picture of the shown frame (ExactRequester.ts), held while it is the committed one. */
export interface ExactPicture {
  readonly w: number;
  readonly h: number;
}

/** PageToolHosts.ts, as the Svelte player's inspection borrows it. */
export interface InspectionToolHosts {
  readonly scopesHost: {
    useExternal(): void;
    adopt(view: HTMLCanvasElement, source: HTMLCanvasElement): ScopesHandle | null;
  };
  readonly xrayHost: {
    useExternal(): void;
    adopt(parts: XrayParts, onChapters?: (list: readonly ChapterMark[]) => void): () => void;
  };
  readonly pixelHost: {
    useExternal(o: { active(): boolean; changed(): void }): void;
  };
  readonly exactHost: {
    of(p: ProbePlayer | null): ExactPicture | null;
    ctxOf(e: ExactPicture): { getImageData(x: number, y: number, w: number, h: number): ImageData };
  };
  clockPlayer(): ProbePlayer | null;
}

export interface InspectionSurfaceOptions {
  readonly controls: InspectionControls;
  readonly tools: InspectionToolHosts;
  readonly pictures: PictureBoundary;
  /** The engine adapter's pixel reads: a decoder without a readable canvas answers the centre pixel only. */
  readonly engine: {
    hasPicture(clipId: ClipId): boolean;
    pixelAt(
      clipId: ClipId,
      x: number,
      y: number,
    ): { readonly r: number; readonly g: number; readonly b: number } | null;
  };
  readonly inspect: InspectMath | null;
  readonly doc: Document | null;
  /** The Svelte stage's canvases (ClipSurfacePort.canvasOf): the only stage the page has. */
  readonly canvasOf: (clipId: ClipId) => HTMLCanvasElement | null;
  readonly clockId: () => ClipId | null;
  /** How the stage lays the picture out (the session's picture mode). */
  readonly mode: () => FitMode;
}

/**
 * The Svelte player's inspection: the InspectionTools' switches plus the page's scopes, X-ray strip and pixel
 * reads, drawn into the elements the Svelte overlays own.
 */
export class InspectionSurface implements InspectionPort {
  private readonly marks = signal<readonly ChapterMark[]>([]);
  private readonly exactCount = signal(0);

  constructor(private readonly o: InspectionSurfaceOptions) {
    o.tools.scopesHost.useExternal();
    o.tools.xrayHost.useExternal();
    // Paused, the page fetches the exact frame (the path Scopes use) while the pixel inspector is on: the host asks here, and the overlay re-reads when it lands.
    o.tools.pixelHost.useExternal({
      active: () => this.o.controls.state.peek().inspector !== null && !this.o.controls.state.peek().multi,
      changed: () => {
        this.exactCount.value += 1;
      },
    });
  }

  get state(): ReadonlySignal<InspectionView> {
    return this.o.controls.state;
  }
  get statsText(): ReadonlySignal<string> {
    return this.o.controls.statsText;
  }
  get chapters(): ReadonlySignal<readonly ChapterMark[]> {
    return this.marks;
  }
  /** Counts the exact frames that landed: the pixel overlay reads again when it changes. */
  get exactFrames(): ReadonlySignal<number> {
    return this.exactCount;
  }

  setScopes(mode: ScopeMode | null): void {
    this.o.controls.setScopes(mode);
  }
  setInspector(mode: InspectorMode | null): void {
    this.o.controls.setInspector(mode);
  }
  toggleStats(): void {
    this.o.controls.toggleStats();
  }
  toggleXray(): void {
    this.o.controls.toggleXray();
  }
  stepKey(dir: 1 | -1): void {
    this.o.controls.stepKey(dir);
  }
  pickAt(x: number, y: number): boolean {
    return this.o.controls.pickAt(x, y);
  }

  createScopes(view: HTMLCanvasElement, source: HTMLCanvasElement): ScopesHandle | null {
    return this.o.tools.scopesHost.adopt(view, source);
  }

  createXray(parts: XrayParts): XrayHandle {
    let live = true;
    const release = this.o.tools.xrayHost.adopt(parts, (list) => {
      if (live) this.marks.value = list;
    });
    return {
      dispose: () => {
        if (!live) return;
        live = false;
        release();
        this.marks.value = [];
      },
    };
  }

  picture(): PixelTarget | null {
    const id = this.o.clockId();
    const canvas = id === null ? null : this.o.canvasOf(id);
    if (!canvas || !canvas.isConnected || !(canvas.width > 0 && canvas.height > 0)) return null;
    const rect = pictureRect(this.o.mode(), canvas.getBoundingClientRect(), { w: canvas.width, h: canvas.height });
    const ex = this.o.tools.exactHost.of(this.o.tools.clockPlayer());
    const size = ex ? { width: ex.w, height: ex.h } : { width: canvas.width, height: canvas.height };
    return rect ? { rect, ...size } : null;
  }

  /**
   * The clock tile's pixels around (x, y), the exact frame's when one is held, stamped in the turn they are read: a
   * WebCodecs YUV copy that lands after the picture changed answers null, never its values.
   */
  probe(x: number, y: number): PixelRead | null {
    const id = this.o.clockId();
    const { tools, pictures } = this.o;
    const p = id === null ? null : tools.clockPlayer();
    const cv = p && (p.cv || p.canvas);
    if (id === null || !p || !cv || !this.o.engine.hasPicture(id)) return null;
    const exact = this.exactRead(id, p, x, y);
    if (exact) return exact;
    const provenance = pictures.stamp(id, 'display-rgb');
    if (!provenance) return null;
    const block = attempt(() => readBlock(p, cv, x, y, LOUPE_PX, this.o.doc));
    const px = block ? null : this.o.engine.pixelAt(id, x, y);
    const rgb = px && Number.isFinite(px.r) ? [px.r, px.g, px.b] : null;
    const rot = provenance.rotation;
    const planes = pictures.stamp(id, 'decoded-planes');
    const read = planes && yuvOf(this.o.inspect, p, cv, x, y, rot);
    const yuv = planes && read && 'then' in read ? pictures.guard(planes, read) : read || null;
    return { block, rgb, rot, yuv, provenance, planes };
  }

  /** The held exact frame's pixels: the host's original picture of the committed one. */
  private exactRead(id: ClipId, p: ProbePlayer, x: number, y: number): PixelRead | null {
    const { exactHost } = this.o.tools;
    const ex = exactHost.of(p);
    const provenance = ex && this.o.pictures.stamp(id, 'host-original');
    if (!ex || !provenance) return null;
    const h = LOUPE_PX >> 1;
    const block = attempt(() => exactHost.ctxOf(ex).getImageData(x - h, y - h, LOUPE_PX, LOUPE_PX).data);
    return block ? { block, rgb: null, rot: 0, yuv: null, provenance } : null;
  }

  gridAllowed(): boolean {
    return !this.o.controls.state.peek().multi;
  }
}
