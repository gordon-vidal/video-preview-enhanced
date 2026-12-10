import { signal, type ReadonlySignal } from '@preact/signals-core';
import type { ClipId } from '../session/contracts';
import type { ChapterMark, InspectionControls, InspectionView, InspectorMode, ScopeMode } from '../session/HostPorts';
import type { InspectionPort, ScopesHandle, XrayHandle, XrayParts } from '../ui/inspectionPort';
import { objectFitRect, type PixelRead, type PixelTarget } from '../ui/PixelProbe';

/** media/player-tool-hosts.js, as the Svelte player's inspection borrows it. */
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
  pixelRead(x: number, y: number): PixelRead | null;
  pixelSize(): { readonly width: number; readonly height: number } | null;
}

export interface InspectionSurfaceOptions {
  readonly controls: InspectionControls;
  readonly tools: InspectionToolHosts;
  /** The Svelte stage's canvases (ClipSurfacePort.canvasOf): the only stage the page has. */
  readonly canvasOf: (clipId: ClipId) => HTMLCanvasElement | null;
  readonly clockId: () => ClipId | null;
  readonly win: Pick<Window, 'getComputedStyle'>;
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
    const fit = this.o.win.getComputedStyle(canvas).objectFit || 'fill';
    const rect = objectFitRect(canvas.getBoundingClientRect(), canvas.width, canvas.height, fit);
    const size = this.o.tools.pixelSize() ?? { width: canvas.width, height: canvas.height };
    return rect ? { rect, width: size.width, height: size.height } : null;
  }

  probe(x: number, y: number): PixelRead | null {
    try {
      return this.o.tools.pixelRead(x, y);
    } catch {
      return null;
    }
  }

  gridAllowed(): boolean {
    return !this.o.controls.state.peek().multi;
  }
}
