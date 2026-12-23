import type { PageDecoder, PageEngine, TabState } from './types';

const BAR = '[data-player-bar]';

export const SVELTE_CONTROLS: Readonly<Record<string, string>> = Object.freeze({
  stage: 'main[aria-label="Video"]',
  cells: '[data-stage]',
  bar: BAR,
  seek: '[role="slider"][aria-label="Seek"]',
  tip: '[data-seek-preview]',
  abMarks: '[data-seek-ab], [data-seek-a], [data-seek-b]',
  play: `${BAR} [data-testid="play"]`,
  prev: `${BAR} [data-testid="prev"]`,
  next: `${BAR} [data-testid="next"]`,
  mute: `${BAR} [data-testid="mute"]`,
  volume: `${BAR} [role="slider"][aria-label="Volume level"], ${BAR} button[aria-label="Volume"]`,
  time: `${BAR} [data-timecode]`,
  tracks: `${BAR} button[aria-label="Subtitles"]`,
  rate: `${BAR} [data-opt="speed"] button[aria-label="Playback speed"]`,
  rateReset: `${BAR} [data-opt="speed"] button[aria-label="Reset speed to 1×"]`,
  cog: `${BAR} button[aria-label="Settings"]`,
  full: `${BAR} [data-opt="full"] button`,
  picBtn: `${BAR} [data-picture-chip]`,
  cmpBtn: `${BAR} [data-active-tool="compare"]`,
  toast: '[data-toast]',
  live: '[data-testid="toast-live"]',
  ctxmenu: '[data-stage] [role="menu"]',
  menu: '[data-stage] [role="menu"]',
});

export const SVELTE_PORTALED: Readonly<Record<string, string>> = Object.freeze({
  panel: '[data-popover-content]',
  sheet: '[data-shortcuts]',
  speedSlider: '[role="slider"][aria-label="Playback speed slider"]',
});

const own = (table: Readonly<Record<string, string>>, id: string): string | null =>
  Object.prototype.hasOwnProperty.call(table, id) ? (table[id] ?? null) : null;

const none = (): null => null;
const nothing = (): void => {};

/** What a control the page does not show reads as: the probes name it instead of reading it. */
function standIn(id: string) {
  return {
    id,
    standIn: true,
    hidden: true,
    disabled: false,
    textContent: '',
    innerText: '',
    value: '0',
    max: '0',
    min: '0',
    title: '',
    style: {},
    dataset: {},
    children: [],
    className: '',
    offsetWidth: 0,
    offsetHeight: 0,
    classList: { contains: () => false, add: nothing, remove: nothing, toggle: nothing },
    getAttribute: none,
    hasAttribute: () => false,
    setAttribute: nothing,
    querySelector: none,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0 }),
    addEventListener: nothing,
    removeEventListener: nothing,
    dispatchEvent: () => true,
    click: nothing,
    focus: nothing,
    closest: none,
  };
}

export interface StageLookupDeps {
  readonly doc: Document;
  readonly players: ReadonlyMap<string, PageDecoder>;
  readonly engine: () => Pick<PageEngine, 'pictureRect'>;
  clockIdOf(tab: TabState): string | null;
  /** Null until the view is mounted. */
  tab(): TabState | null;
}

/** Finds the Svelte player's controls, and the picture the tools and the captions lay themselves over. */
export class StageLookup {
  constructor(private readonly deps: StageLookupDeps) {}

  readonly clockId = (): string | null => {
    const t = this.deps.tab();
    return t ? this.deps.clockIdOf(t) : null;
  };

  readonly clockPlayer = (): PageDecoder | null => {
    const id = this.clockId();
    return id === null ? null : this.deps.players.get(id) || null;
  };

  readonly find = (id: string): Element | null => this.deps.doc.getElementById(id) || this.svelte(id);

  readonly elOf = (id: string) => this.find(id) || standIn(id);

  readonly visibleCellCanvas = (): HTMLCanvasElement | null => this.svelteTile()?.querySelector('canvas') || null;

  readonly pictureClientRect = (): { left: number; top: number; width: number; height: number } | null => {
    const t = this.deps.tab();
    if (!t) return null;
    // The box the picture is laid out in: the Svelte tile, not its canvas (a zoom scales that one).
    const canvas = this.visibleCellCanvas();
    const box = canvas?.closest?.('#vpe-svelte [data-tile]') || canvas;
    const base = box?.getBoundingClientRect?.();
    if (!base || !(base.width > 0 && base.height > 0)) return null;
    const id = this.deps.clockIdOf(t);
    if (id === null) return null;
    const r = this.deps.engine().pictureRect(id, base.width, base.height, t.picMode, t.zoom, t.panX, t.panY);
    if (!r || !(r.w > 0 && r.h > 0)) return null;
    return { left: base.left + r.x, top: base.top + r.y, width: r.w, height: r.h };
  };

  /** A real element: drawImage and the scopes need one. */
  readonly realCanvas = (): HTMLCanvasElement | null => {
    const p = this.clockPlayer();
    return (p && (p.cv || p.canvas)) || (this.deps.doc.getElementById?.('canvas') as HTMLCanvasElement | null) || null;
  };

  private svelte(id: string): Element | null {
    const { doc } = this.deps;
    const root = doc.getElementById('vpe-svelte');
    if (!root || typeof root.querySelector !== 'function') return null;
    if (id === 'panel')
      return root.querySelector('[data-vpe-panel]') || doc.querySelector(SVELTE_PORTALED['panel'] as string);
    const portaled = own(SVELTE_PORTALED, id);
    if (portaled) return doc.querySelector(portaled);
    const sel = own(SVELTE_CONTROLS, id);
    return sel ? root.querySelector(sel) : null;
  }

  /** The Svelte player moves each decoder canvas out of #cells into its own tile: the clock's, else the first. */
  private svelteTile(): Element | null {
    const root = this.deps.doc.getElementById('vpe-svelte');
    if (!root || typeof root.querySelectorAll !== 'function') return null;
    const clockId = this.clockId();
    const tiles = Array.from(root.querySelectorAll<HTMLElement>('[data-tile]'));
    return tiles.find((el) => el.dataset['tile'] === clockId) || tiles[0] || null;
  }
}
