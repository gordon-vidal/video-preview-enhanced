import type { ClipId } from '../session/contracts';
import { fireAndLog } from '../session/release';
import { CaptureTicket } from './CaptureTicket';

export const SCOPE_MODES = ['waveform', 'parade', 'vector', 'histogram'] as const;
export const SCOPE_NAMES: Readonly<Record<(typeof SCOPE_MODES)[number], string>> = {
  waveform: 'Luma waveform',
  parade: 'RGB parade',
  vector: 'Vectorscope',
  histogram: 'Histogram',
};
export const INSPECTOR_MODES = ['loupe', 'readout'] as const;
export const STATS_MS = 250;

export interface PacketEntry {
  readonly t: number;
  readonly key?: boolean;
}

export interface ChapterEntry {
  readonly start: number;
  readonly title?: string;
}

/** The decoder's optional inspection hooks: null when this video's decoder has none. */
export interface InspectionEngine {
  readonly statsText: ((clipId: ClipId) => unknown) | null;
  readonly packetIndex:
    | ((clipId: ClipId) => readonly PacketEntry[] | null | Promise<readonly PacketEntry[] | null>)
    | null;
  /** Indexes the keyframe before (-1) or after (1) the shown picture, so packetIndex lists it with X-ray off too. */
  readonly indexKeys?: ((clipId: ClipId, dir: number) => unknown) | null;
  readonly chapters: ((clipId: ClipId) => readonly ChapterEntry[] | null) | null;
  readonly pixelAt: ((clipId: ClipId, x: number, y: number) => string | { readonly text?: string } | null) | null;
}

export interface InspectionWidgets {
  readonly scopes?: { setMode(mode: string | null): void } | null;
  readonly inspector?: { setMode(mode: string | null): void } | null;
  readonly xray?: { show(list: readonly PacketEntry[]): void; hide(): void } | null;
}

export interface InspectionToolsOptions {
  readonly engine: InspectionEngine;
  readonly widgets?: InspectionWidgets;
  /** #stats: the stats text while Shift+I is on. */
  readonly statsEl?: HTMLElement | null;
  /** Hears the same text as statsEl (the Svelte player's stats card); either or both may be given. */
  readonly statsSink?: StatsSink | null;
  /** The clock for the stats refresh when there is no statsEl to take the page's window from. */
  readonly timers?: Pick<Window, 'setInterval' | 'clearInterval'>;
  readonly signal: AbortSignal;
  readonly activeClip: () => ClipId | null;
  /** Seconds of the shown frame. */
  readonly time: () => number;
  readonly toast: (text: string) => void;
  readonly seek: (seconds: number) => void;
  readonly copyText: (text: string) => void;
  /** Before a tool opens: the reduced-picture notice may explain what it reads. */
  readonly beforeInspect?: (tool: 'scopes' | 'inspector') => void;
  readonly isSingle: () => boolean;
  /** After a tool turned on or off, whichever key, menu or row did it. */
  readonly onChange?: () => void;
  readonly log?: (line: string) => void;
}

export interface StatsSink {
  set(text: string): void;
  hide(): void;
}

export interface InspectionState {
  readonly scopes: string | null;
  readonly inspector: string | null;
  readonly stats: boolean;
  readonly xray: boolean;
}

const errText = (e: unknown): string => String((e as { message?: unknown } | null)?.message || e);
const typing = (t: EventTarget | null): boolean => {
  const el = t as HTMLElement | null;
  return !!el && (el.localName === 'input' || el.localName === 'textarea' || el.isContentEditable === true);
};

/** The inspection tools' keys and state: W scopes, X pixel inspector, Shift+I stats, Shift+X X-ray, { } keyframes. */
export class InspectionTools {
  private scope = -1;
  private inspector = -1;
  private statsOn = false;
  private statsTimer: number | null = null;
  private xrayOn = false;
  private packets: readonly PacketEntry[] | null = null;
  private loading: Promise<readonly PacketEntry[] | null | undefined> | null = null;
  private loadingClip: ClipId | null = null;
  /** Each index request's tag: a clip change or the mount's end makes every older answer stale. */
  private generation = 0;

  constructor(private readonly o: InspectionToolsOptions) {
    o.signal.addEventListener(
      'abort',
      () => {
        this.dropPackets();
        this.stopStats();
        this.o.statsSink?.hide();
      },
      { once: true },
    );
  }

  cycleScopes(): void {
    this.o.beforeInspect?.('scopes');
    this.setScope(this.scope + 1 >= SCOPE_MODES.length ? -1 : this.scope + 1);
    const mode = SCOPE_MODES[this.scope];
    this.o.toast(mode ? SCOPE_NAMES[mode] : 'Scopes off');
  }

  /** Turns the scopes to `mode` (a SCOPE_MODES name) or off; unknown names are off. */
  setScopes(mode: string | null): void {
    const i = mode ? SCOPE_MODES.indexOf(mode as (typeof SCOPE_MODES)[number]) : -1;
    if (i === this.scope) return;
    if (i >= 0) this.o.beforeInspect?.('scopes');
    this.setScope(i);
    const name = SCOPE_MODES[i];
    this.o.toast(name ? SCOPE_NAMES[name] : 'Scopes off');
  }

  /** Turns the pixel inspector to `mode` (an INSPECTOR_MODES name) or off. */
  setInspectorMode(mode: string | null): void {
    const i = mode ? INSPECTOR_MODES.indexOf(mode as (typeof INSPECTOR_MODES)[number]) : -1;
    if (i === this.inspector) return;
    if (i >= 0) this.o.beforeInspect?.('inspector');
    this.setInspector(i);
    this.o.toast(
      i === 0
        ? 'Pixel inspector: click copies the value'
        : i === 1
          ? 'Pixel inspector without loupe'
          : 'Pixel inspector off',
    );
  }

  /** Which tools this video's decoder can feed. */
  available(): { readonly stats: boolean; readonly xray: boolean; readonly pixel: boolean } {
    const e = this.o.engine;
    return { stats: !!e.statsText, xray: !!e.packetIndex, pixel: !!e.pixelAt };
  }

  cycleInspector(): void {
    this.o.beforeInspect?.('inspector');
    const next = this.inspector + 1 >= INSPECTOR_MODES.length ? -1 : this.inspector + 1;
    this.setInspector(next);
    this.o.toast(
      next === 0
        ? 'Pixel inspector: click copies the value (X again: no loupe)'
        : next === 1
          ? 'Pixel inspector without loupe'
          : 'Pixel inspector off',
    );
  }

  /** (x, y) are picture pixels; false when the inspector is off (the click is the stage's). */
  pickAt(x: number, y: number): boolean {
    if (this.inspector < 0) return false;
    const pixelAt = this.o.engine.pixelAt;
    if (!pixelAt) {
      this.o.toast('Pixel values are not available for this video');
      return true;
    }
    const clip = this.o.activeClip();
    let px: ReturnType<typeof pixelAt> = null;
    try {
      px = clip === null ? null : pixelAt(clip, x, y);
    } catch {
      px = null;
    }
    const text = px && (typeof px === 'string' ? px : px.text);
    if (!text) {
      this.o.toast('No pixel here');
      return true;
    }
    this.o.copyText(text);
    this.o.toast('Pixel value copied');
    return true;
  }

  toggleStats(on?: boolean): void {
    if (this.o.signal.aborted) return;
    const want = on === undefined ? !this.statsOn : !!on;
    if (want && !this.o.engine.statsText) {
      this.o.toast('Stats are not available for this video');
      return;
    }
    this.statsOn = want;
    if (this.o.statsEl) this.o.statsEl.hidden = !want;
    if (!want) this.o.statsSink?.hide();
    this.stopStats();
    if (want) {
      this.drawStats();
      this.statsTimer = this.timers().setInterval(() => this.drawStats(), STATS_MS);
    }
    this.o.onChange?.();
  }

  private fire(work: Promise<void>, what: string): void {
    fireAndLog(work, what, (line) => this.o.log?.(line));
  }

  toggleXray(on?: boolean): Promise<void> {
    const want = on === undefined ? !this.xrayOn : !!on;
    if (want && !this.o.engine.packetIndex) {
      this.o.toast('Codec X-ray needs the built-in decoder engine (not used for this file)');
      return Promise.resolve();
    }
    this.xrayOn = want;
    this.o.onChange?.();
    this.o.toast(want ? 'Codec X-ray on (Shift+X)' : 'Codec X-ray off');
    if (!want) {
      this.o.widgets?.xray?.hide();
      return Promise.resolve();
    }
    const loaded = this.loadPackets();
    const ticket = this.ticket();
    return loaded.then((list) => {
      if (list === undefined || !this.still(ticket)) return;
      if (this.xrayOn) this.o.widgets?.xray?.show(list || []);
    });
  }

  stepKey(dir: number): Promise<void> {
    if (!this.o.engine.packetIndex) {
      this.o.toast('Keyframe steps need the built-in decoder engine');
      return Promise.resolve();
    }
    const clip = this.o.activeClip();
    const index = this.o.engine.indexKeys;
    const indexed =
      index && clip !== null
        ? Promise.resolve()
            .then(() => index(clip, dir))
            .catch(() => false)
        : Promise.resolve(false);
    return indexed.then(() => {
      if (this.o.signal.aborted || this.o.activeClip() !== clip) return undefined;
      return this.readKeys(dir);
    });
  }

  private readKeys(dir: number): Promise<void> {
    const loaded = this.loadPackets();
    const ticket = this.ticket();
    return loaded.then((list) => {
      if (list === undefined || !this.still(ticket)) return;
      const keys = (list || [])
        .filter((p) => p && p.key)
        .map((p) => Number(p.t))
        .filter(Number.isFinite)
        .sort((a, b) => a - b);
      if (!keys.length) {
        this.o.toast('No keyframe index for this file');
        return;
      }
      const cur = this.o.time();
      const eps = 1e-6;
      const target = dir > 0 ? keys.find((t) => t > cur + eps) : [...keys].reverse().find((t) => t < cur - eps);
      if (target === undefined) {
        this.o.toast(dir > 0 ? 'No later keyframe' : 'No earlier keyframe');
        return;
      }
      this.o.seek(target);
    });
  }

  stepChapter(dir: number): void {
    const clip = this.o.activeClip();
    let ch: readonly ChapterEntry[] = [];
    try {
      ch = (clip !== null && this.o.engine.chapters?.(clip)) || [];
    } catch {
      ch = [];
    }
    if (!ch.length) {
      this.o.toast('No chapters in this file');
      return;
    }
    const cur = this.o.time();
    let target: ChapterEntry | undefined;
    if (dir > 0) target = ch.find((c) => c.start > cur + 0.05);
    else
      for (let i = ch.length - 1; i >= 0; i--)
        if ((ch[i]?.start ?? Infinity) < cur - 1) {
          target = ch[i];
          break;
        }
    if (!target) {
      if (dir < 0) {
        this.o.seek(0);
        this.o.toast('Start');
      } else this.o.toast('Last chapter');
      return;
    }
    this.o.seek(Math.max(0, target.start));
    const n = ch.indexOf(target) + 1;
    this.o.toast(target.title ? `Chapter ${n}: ${target.title}` : `Chapter ${n}`);
  }

  /** Esc closes the inspector, then the scopes, then X-ray. */
  handleEscape(): boolean {
    if (this.inspector >= 0) {
      this.setInspector(-1);
      this.o.toast('Pixel inspector off');
      return true;
    }
    if (this.scope >= 0) {
      this.setScope(-1);
      this.o.toast('Scopes off');
      return true;
    }
    if (this.xrayOn) {
      this.fire(this.toggleXray(false), 'X-ray off');
      return true;
    }
    return false;
  }

  /** AltGr types { } on many layouts: it counts as no modifier. */
  handleKey(e: KeyboardEvent): boolean {
    if (this.o.signal.aborted) return false;
    const altGr = !!e.getModifierState?.('AltGraph');
    if (e.metaKey || (!altGr && (e.ctrlKey || e.altKey)) || typing(e.target)) return false;
    switch (e.key) {
      case 'Escape':
        return this.handleEscape();
      case 'w':
      case 'W':
        if (e.shiftKey) return false;
        this.cycleScopes();
        return true;
      case 'x':
        if (e.shiftKey || !this.o.isSingle()) return false;
        this.cycleInspector();
        return true;
      case 'X':
        if (e.shiftKey) {
          this.fire(this.toggleXray(), 'X-ray');
          return true;
        }
        if (!this.o.isSingle()) return false;
        this.cycleInspector();
        return true;
      case 'I':
        if (!e.shiftKey) return false;
        this.toggleStats();
        return true;
      case '{':
        this.fire(this.stepKey(-1), 'keyframe step');
        return true;
      case '}':
        this.fire(this.stepKey(1), 'keyframe step');
        return true;
      case 'PageUp':
        this.stepChapter(-1);
        return true;
      case 'PageDown':
        this.stepChapter(1);
        return true;
      default:
        return false;
    }
  }

  refresh(o: { readonly clipChanged?: boolean } = {}): void {
    if (o.clipChanged) {
      this.dropPackets();
      if (this.xrayOn) this.fire(this.toggleXray(true), 'X-ray refresh');
    }
    this.drawStats();
    if (this.scope >= 0) this.setScope(this.scope);
  }

  isAnyOpen(): boolean {
    return this.scope >= 0 || this.inspector >= 0 || this.statsOn || this.xrayOn;
  }

  getState(): InspectionState {
    return {
      scopes: SCOPE_MODES[this.scope] ?? null,
      inspector: INSPECTOR_MODES[this.inspector] ?? null,
      stats: this.statsOn,
      xray: this.xrayOn,
    };
  }

  private setScope(m: number): void {
    const changed = m !== this.scope;
    this.scope = m;
    this.o.widgets?.scopes?.setMode(SCOPE_MODES[m] ?? null);
    if (changed) this.o.onChange?.();
  }

  private setInspector(m: number): void {
    const changed = m !== this.inspector;
    this.inspector = m;
    this.o.widgets?.inspector?.setMode(INSPECTOR_MODES[m] ?? null);
    if (changed) this.o.onChange?.();
  }

  private drawStats(): void {
    if (!this.statsOn || this.o.signal.aborted) return;
    const clip = this.o.activeClip();
    let text: string;
    try {
      text = String(clip === null ? '' : this.o.engine.statsText?.(clip));
    } catch (e) {
      text = `stats: ${errText(e)}`;
    }
    if (this.o.statsEl) this.o.statsEl.textContent = text;
    this.o.statsSink?.set(text);
  }

  private stopStats(): void {
    if (this.statsTimer !== null) this.timers().clearInterval(this.statsTimer);
    this.statsTimer = null;
  }

  /** The page's window: a host page may run on another clock than the bare globals. */
  private timers(): Pick<Window, 'setInterval' | 'clearInterval'> {
    return this.o.timers ?? this.o.statsEl?.ownerDocument.defaultView ?? globalThis;
  }

  /** Taken after loadPackets(), which may have moved to another clip: a cache hit answers in the same task. */
  private ticket(): CaptureTicket | null {
    const clip = this.o.activeClip();
    if (clip === null) return null;
    const generation = this.generation;
    return new CaptureTicket(
      clip,
      [this.o.signal],
      () => this.generation === generation && this.o.activeClip() === clip,
    );
  }

  private still(ticket: CaptureTicket | null): boolean {
    return ticket ? ticket.live() : !this.o.signal.aborted;
  }

  private dropPackets(): void {
    this.generation++;
    this.packets = null;
    this.loading = null;
    this.loadingClip = null;
  }

  /** Resolves undefined when the answer came too late (another clip, the mount ended): callers then do nothing. */
  private loadPackets(): Promise<readonly PacketEntry[] | null | undefined> {
    const clip = this.o.activeClip();
    if (this.loadingClip !== clip && (this.packets || this.loading)) this.dropPackets();
    if (this.packets) return Promise.resolve(this.packets);
    const packetIndex = this.o.engine.packetIndex;
    if (!packetIndex || clip === null) return Promise.resolve(null);
    if (!this.loading) {
      const tag = { clip, generation: this.generation };
      const current = (): boolean => {
        if (this.o.signal.aborted || tag.generation !== this.generation) return false;
        if (this.o.activeClip() === tag.clip) return true;
        this.loading = null;
        this.loadingClip = null;
        return false;
      };
      this.loadingClip = clip;
      this.loading = Promise.resolve()
        .then(() => packetIndex(clip))
        .then(
          (list) => {
            if (!current()) return undefined;
            this.packets = Array.isArray(list) ? list : null;
            this.loading = null;
            return this.packets;
          },
          () => {
            if (!current()) return undefined;
            this.loading = null;
            return null;
          },
        );
    }
    return this.loading;
  }
}
