import { computed, signal, type ReadonlySignal } from '@preact/signals-core';
import { objectFitRect } from '../../../media/ui/PixelProbe';
import {
  LOUPE_PX,
  type ChapterMark,
  type InspectionPort,
  type InspectionView,
  type InspectorMode,
  type MediaFacts,
  type MediaInfoControls,
  type MediaInfoState,
  type PixelRead,
  type PixelTarget,
  type ScopeMode,
  type ScopesHandle,
  type SourceActions,
  type XrayHandle,
  type XrayParts,
} from '../lib/inspect';
import type { QualityControls, StreamQualityView } from '../lib/quality';
import type { TranscodeStatus } from '../lib/transcode';
import type { DemoSession, DemoSurfaces } from './demo';

const DURATION = 12;
const GOP = 2;
const CHAPTERS: readonly ChapterMark[] = [
  { start: 0, title: 'Harbour at dawn' },
  { start: 3.5, title: 'Gulls' },
  { start: 7.25, title: 'Ferry leaves' },
];

/** The inspection tools against the demo's test pattern: scopes, X-ray and pixel reads come from its canvases. */
export class DemoInspection implements InspectionPort {
  readonly #view = signal<InspectionView>({
    scopes: null,
    inspector: null,
    stats: false,
    xray: false,
    xrayAvailable: true,
    multi: false,
  });
  readonly #stats = signal('');
  readonly #marks = signal<readonly ChapterMark[]>([]);
  readonly #session: DemoSession;
  readonly #surfaces: DemoSurfaces;
  readonly #log: (line: string) => void;
  readonly #unsubscribe: () => void;
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(session: DemoSession, surfaces: DemoSurfaces, log: (line: string) => void) {
    this.#session = session;
    this.#surfaces = surfaces;
    this.#log = log;
    this.#unsubscribe = session.layoutState.subscribe((layout) => {
      const multi = layout.tiles.length > 1;
      if (multi !== this.#view.peek().multi)
        this.#patch({ multi, inspector: multi ? null : this.#view.peek().inspector });
    });
  }

  get state(): ReadonlySignal<InspectionView> {
    return this.#view;
  }
  get statsText(): ReadonlySignal<string> {
    return this.#stats;
  }
  get chapters(): ReadonlySignal<readonly ChapterMark[]> {
    return this.#marks;
  }

  setScopes(mode: ScopeMode | null): void {
    this.#patch({ scopes: mode });
    this.#log(`inspection.setScopes ${mode}`);
  }
  setInspector(mode: InspectorMode | null): void {
    this.#patch({ inspector: mode });
    this.#log(`inspection.setInspector ${mode}`);
  }
  toggleXray(): void {
    this.#patch({ xray: !this.#view.peek().xray });
    this.#log('inspection.toggleXray');
  }
  stepKey(dir: 1 | -1): void {
    this.#session.execute({ type: 'step', frames: dir });
  }

  toggleStats(): void {
    const stats = !this.#view.peek().stats;
    this.#patch({ stats });
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    this.#stats.value = '';
    if (!stats) return;
    const write = (): void => {
      const t = this.#session.transportState.peek();
      this.#stats.value = [
        'harbour-dawn.mp4  H.264 High  1920×1080  24 fps',
        `frame ${t.frame}  ${t.time.toFixed(3)} s  ${t.playing ? 'playing' : 'paused'}`,
        'decoder WebCodecs  queue 3  dropped 0',
        'bitrate 8.2 Mb/s  GOP 48',
      ].join('\n');
    };
    write();
    this.#timer = setInterval(write, 250);
  }

  pickAt(x: number, y: number): boolean {
    if (!this.#view.peek().inspector) return false;
    const read = this.probe(x, y);
    const c = ((LOUPE_PX >> 1) * LOUPE_PX + (LOUPE_PX >> 1)) * 4;
    const px = read?.block ? [read.block[c], read.block[c + 1], read.block[c + 2]] : [];
    this.#session.execute({ type: 'showToast', text: `Copied x ${x} y ${y} RGB ${px.join(' ')}`, ms: 1400 });
    return true;
  }

  createScopes(view: HTMLCanvasElement, source: HTMLCanvasElement): ScopesHandle {
    const ctx = view.getContext('2d');
    const sample = document.createElement('canvas');
    sample.width = 128;
    sample.height = 72;
    const sctx = sample.getContext('2d', { willReadFrequently: true });
    return {
      tick: () => {
        if (!ctx || !sctx) return;
        sctx.drawImage(source, 0, 0, sample.width, sample.height);
        const px = sctx.getImageData(0, 0, sample.width, sample.height).data;
        const mode = this.#view.peek().scopes ?? 'waveform';
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, view.width, view.height);
        ctx.fillStyle = 'rgba(120, 255, 140, 0.35)';
        const sx = view.width / sample.width;
        for (let i = 0; i < px.length; i += 4) {
          const r = px[i] ?? 0;
          const g = px[i + 1] ?? 0;
          const b = px[i + 2] ?? 0;
          const col = (i / 4) % sample.width;
          if (mode === 'vector') {
            const u = -0.1146 * r - 0.3854 * g + 0.5 * b;
            const v = 0.5 * r - 0.4542 * g - 0.0458 * b;
            ctx.fillRect(view.width / 2 + u * 0.9, view.height / 2 - v * 0.9, 2, 2);
          } else {
            const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            ctx.fillRect(col * sx, view.height - (luma / 255) * view.height, sx, 2);
          }
        }
      },
      dispose: () => undefined,
    };
  }

  createXray(parts: XrayParts): XrayHandle {
    const { canvas, legend, tip, hoverTarget } = parts;
    const life = new AbortController();
    const bars = Array.from({ length: DURATION * 24 }, (_, i) => {
      const kind = i % (GOP * 24) === 0 ? 'i' : i % 3 === 0 ? 'p' : 'b';
      return { kind, size: kind === 'i' ? 1 : kind === 'p' ? 0.35 + ((i * 7) % 10) / 40 : 0.12 + ((i * 3) % 10) / 60 };
    });
    const colour = (el: HTMLElement, name: string): string =>
      getComputedStyle(el).getPropertyValue(name).trim() || '#888';
    const draw = (): void => {
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const tones = {
        i: colour(canvas, '--vpe-chart-red'),
        p: colour(canvas, '--vpe-chart-blue'),
        b: colour(canvas, '--vpe-chart-green'),
      };
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const w = canvas.width / bars.length;
      bars.forEach((bar, i) => {
        ctx.fillStyle = tones[bar.kind as 'i' | 'p' | 'b'];
        const h = bar.size * canvas.height * 0.8;
        ctx.fillRect(i * w, canvas.height - h, Math.max(1, w - 0.5), h);
      });
    };
    legend.innerHTML = '<b class="i">I</b> <b class="p">P</b> <b class="b">B</b> H.264 · 8.2 Mb/s avg';
    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(canvas);
    hoverTarget.addEventListener(
      'pointermove',
      (e) => {
        const box = hoverTarget.getBoundingClientRect();
        const i = Math.floor(((e.clientX - box.left) / box.width) * bars.length);
        const bar = bars[i];
        if (!bar) return;
        tip.hidden = false;
        tip.style.left = `${e.clientX - box.left}px`;
        tip.textContent = `#${i} ${bar.kind.toUpperCase()} · ${Math.round(bar.size * 180)} KB`;
      },
      { signal: life.signal },
    );
    hoverTarget.addEventListener(
      'pointerleave',
      () => {
        tip.hidden = true;
      },
      { signal: life.signal },
    );
    hoverTarget.addEventListener(
      'click',
      (e) => {
        const box = hoverTarget.getBoundingClientRect();
        this.#session.execute({ type: 'seekTime', seconds: ((e.clientX - box.left) / box.width) * DURATION });
      },
      { signal: life.signal },
    );
    this.#marks.value = CHAPTERS;
    return {
      dispose: () => {
        life.abort();
        ro.disconnect();
        this.#marks.value = [];
      },
    };
  }

  picture(): PixelTarget | null {
    const id = this.#session.layoutState.peek().clockId;
    const canvas = id ? this.#surfaces.canvasOf(id) : null;
    if (!canvas?.isConnected) return null;
    const rect = objectFitRect(
      canvas.getBoundingClientRect(),
      canvas.width,
      canvas.height,
      getComputedStyle(canvas).objectFit || 'fill',
    );
    return rect ? { rect, width: canvas.width, height: canvas.height } : null;
  }

  probe(x: number, y: number): PixelRead | null {
    const id = this.#session.layoutState.peek().clockId;
    const ctx = id ? this.#surfaces.canvasOf(id)?.getContext('2d', { willReadFrequently: true }) : null;
    if (!ctx) return null;
    const half = LOUPE_PX >> 1;
    const block = ctx.getImageData(x - half, y - half, LOUPE_PX, LOUPE_PX).data;
    const c = (half * LOUPE_PX + half) * 4;
    const [r = 0, g = 0, b = 0] = [block[c], block[c + 1], block[c + 2]];
    const yv = Math.round(16 + (0.1826 * r + 0.6142 * g + 0.062 * b));
    const u = Math.round(128 + (-0.1006 * r - 0.3386 * g + 0.4392 * b));
    const v = Math.round(128 + (0.4392 * r - 0.3989 * g - 0.0403 * b));
    return { block, yuv: Promise.resolve({ y: yv, u, v, depth: 8 }) };
  }

  gridAllowed(): boolean {
    return !this.#view.peek().multi;
  }

  dispose(): void {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    this.#unsubscribe();
  }

  #patch(next: Partial<InspectionView>): void {
    this.#view.value = { ...this.#view.peek(), ...next };
  }
}

const FACTS: readonly MediaFacts[] = [
  {
    title: 'harbour-dawn.mp4',
    sub: '1920×1080 · 24 fps · 0:12',
    rows: [
      ['Video', 'H.264 High 4.1 · 8-bit 4:2:0'],
      ['Bitrate', '8.2 Mb/s'],
      ['Colour', 'BT.709 · limited'],
      ['Audio', 'AAC LC · 48 kHz · stereo'],
      ['Size', '12.4 MB'],
      ['Decoder', 'WebCodecs'],
    ],
  },
  {
    title: 'harbour-dawn_x265.mkv',
    sub: '1920×1080 · 24 fps · 0:12',
    rows: [
      ['Video', 'HEVC Main 10 · 10-bit 4:2:0'],
      ['Bitrate', '4.6 Mb/s'],
      ['Colour', 'BT.2020 · PQ'],
      ['Audio', 'Opus · 48 kHz · stereo'],
      ['Size', '7.0 MB'],
      ['Decoder', 'FFmpeg (built-in)'],
    ],
  },
  {
    title: 'harbour-dawn_av1.webm',
    sub: '1920×1080 · 24 fps · 0:12',
    rows: [
      ['Video', 'AV1 Main · 8-bit 4:2:0'],
      ['Bitrate', '3.9 Mb/s'],
      ['Colour', 'BT.709 · limited'],
      ['Audio', 'Opus · 48 kHz · stereo'],
      ['Size', '5.9 MB'],
      ['Decoder', 'FFmpeg (built-in)'],
    ],
  },
];

export function demoMediaInfo(
  session: DemoSession,
  transcode: ReadonlySignal<TranscodeStatus>,
  useOriginal: () => void,
  log: (line: string) => void,
): MediaInfoControls {
  const sel = signal(0);
  const state = computed<MediaInfoState>(() => {
    const tiles = session.layoutState.value.tiles;
    const index = tiles.length > 1 ? Math.min(sel.value, tiles.length - 1) : 0;
    return {
      facts: FACTS[index % FACTS.length]!,
      tabs: tiles.length > 1 ? tiles.map((t) => t.letter) : null,
      sel: index,
      transcoded: transcode.value.active,
    };
  });
  return {
    state,
    select: (index) => {
      sel.value = index;
    },
    copy: () => {
      session.execute({ type: 'showToast', text: 'Copied media info', ms: 1200 });
      log(`mediaInfo.copy ${state.peek().facts.title}`);
    },
    useOriginal,
  };
}

export function demoQuality(log: (line: string) => void): QualityControls & { setRemote(on: boolean): void } {
  const REMOTE: StreamQualityView = {
    variants: [
      { id: 0, width: 640, height: 360, bandwidth: 900_000 },
      { id: 1, width: 1280, height: 720, bandwidth: 3_000_000 },
      { id: 2, width: 1920, height: 1080, bandwidth: 6_500_000 },
    ],
    current: 2,
    pick: 'auto',
  };
  const state = signal<StreamQualityView | null>(null);
  return {
    state,
    setRemote(on) {
      state.value = on ? REMOTE : null;
    },
    pick(pick) {
      const now = state.peek();
      if (!now) return;
      state.value = { ...now, pick, current: pick === 'auto' ? 2 : pick };
      log(`quality.pick ${pick}`);
    },
  };
}

export function demoSourceActions(session: DemoSession, log: (line: string) => void): SourceActions {
  return {
    canExternal: computed(() => session.layoutState.value.tiles.length === 1),
    openUrl: () => log('source.openUrl'),
    openExternal: () => {
      session.execute({ type: 'showToast', text: 'Opened in the system player', ms: 1200 });
      log('source.openExternal');
    },
  };
}
