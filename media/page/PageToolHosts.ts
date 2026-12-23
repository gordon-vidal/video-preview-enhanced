import { bestEffort } from '../playback/best-effort';
import type { PictureBoundary } from '../ui/PictureProvenance';
import type { KeyedDecoder } from './ExactFrames';
import { ScopesPanel } from './ScopesPanel';
import { SettledExact } from './SettledExact';
import { StageLookup, type StageLookupDeps } from './StageLookup';
import type { PageConfig, PageDecoder, ToolHosts } from './types';
import { XrayStrip } from './XrayStrip';

export interface PageToolHostsDeps extends StageLookupDeps {
  readonly cfg: PageConfig;
  readonly pictures: PictureBoundary;
  /** The classic scripts' modules, by name. */
  widget(name: string): unknown;
  fmtTime(seconds: number): string;
  toast(text: unknown, ms?: unknown): void;
  log(line: string): void;
  disposed(): boolean;
  scheduleTick(): void;
  grabExact(id: string, p: PageDecoder, opts: { notify: boolean }): unknown;
  pictureKeyOf(p: KeyedDecoder): string;
  exactUsable(p: PageDecoder | null): boolean;
  seekPaused(seconds: number): void;
}

/** The Svelte player's own pixel overlay: it says when it inspects and hears when the exact frame lands. */
interface PixelOverlay {
  active(): boolean;
  changed(): void;
}

class PixelHost {
  private external: PixelOverlay | null = null;

  constructor(private readonly scheduleTick: () => void) {}

  readonly inspecting = (): boolean => !!this.external?.active();
  readonly useExternal = (overlay: PixelOverlay): void => {
    this.external = overlay;
  };
  readonly setMode = (mode: string | null): void => {
    if (this.external && mode) this.scheduleTick();
  };
  readonly refresh = (): void => {
    bestEffort(() => this.external?.changed());
  };
  readonly dispose = (): void => {
    this.external = null;
  };
}

/**
 * The inspection tools over the clock tile (exact frames, pixel reads, X-ray, scopes). Every member is an own,
 * bound property: the page spreads them into the probe's environment, which calls some detached.
 */
export class PageToolHosts implements ToolHosts {
  readonly elOf: StageLookup['elOf'];
  readonly visibleCellCanvas: StageLookup['visibleCellCanvas'];
  readonly pictureClientRect: StageLookup['pictureClientRect'];
  readonly realCanvas: StageLookup['realCanvas'];
  readonly clockPlayer: StageLookup['clockPlayer'];
  readonly chaptersOf: XrayStrip['chaptersOf'];
  readonly exactHost: SettledExact & { dispose(): void };
  readonly pixelHost: PixelHost;
  readonly xrayHost: XrayStrip;
  readonly scopesHost: ScopesPanel;

  constructor(deps: PageToolHostsDeps) {
    const stage = new StageLookup(deps);
    this.pixelHost = new PixelHost(() => deps.scheduleTick());
    this.elOf = stage.elOf;
    this.visibleCellCanvas = stage.visibleCellCanvas;
    this.pictureClientRect = stage.pictureClientRect;
    this.realCanvas = stage.realCanvas;
    this.clockPlayer = stage.clockPlayer;
    this.xrayHost = new XrayStrip({
      cfg: deps.cfg,
      doc: deps.doc,
      players: deps.players,
      widget: (name) => deps.widget(name),
      find: stage.find,
      elOf: stage.elOf,
      clockPlayer: stage.clockPlayer,
      fmtTime: (s) => deps.fmtTime(s),
      seek: (s) => deps.seekPaused(s),
      toast: (text, ms) => deps.toast(text, ms),
      log: (line) => deps.log(line),
      disposed: () => deps.disposed(),
    });
    this.chaptersOf = this.xrayHost.chaptersOf;
    this.scopesHost = new ScopesPanel({
      doc: deps.doc,
      pictures: deps.pictures,
      widget: (name) => deps.widget(name),
      clockId: stage.clockId,
      clockPlayer: stage.clockPlayer,
      realCanvas: stage.realCanvas,
      exactOf: (p) => this.exactHost.of(p),
      log: (line) => deps.log(line),
      disposed: () => deps.disposed(),
      scheduleTick: () => deps.scheduleTick(),
    });
    const settled = new SettledExact({
      doc: deps.doc,
      needed: () => {
        const t = deps.tab();
        return !!t && !t.playing && (this.pixelHost.inspecting() || this.scopesHost.active());
      },
      clockPlayer: stage.clockPlayer,
      clockId: stage.clockId,
      grabExact: (id, p, opts) => deps.grabExact(id, p, opts),
      pictureKeyOf: (p) => deps.pictureKeyOf(p),
      exactUsable: (p) => deps.exactUsable(p),
      disposed: () => deps.disposed(),
      landed: (r, frame) => {
        // The layer-4 scenarios wait for this line.
        if (deps.cfg.debug && r.png) deps.log(`exact frame ${r.w}x${r.h} for frame ${frame + 1}`);
        this.pixelHost.refresh();
        deps.scheduleTick();
      },
    });
    this.exactHost = Object.assign(settled, { dispose: () => undefined });
  }
}
