import { signal, type Signal } from '@preact/signals-core';
import {
  LOUPE_PX,
  type ChapterMark,
  type InspectionPort,
  type InspectionView,
  type MediaFacts,
  type MediaInfoControls,
  type MediaInfoState,
  type PixelRead,
  type PixelTarget,
  type SourceActions,
  type XrayParts,
} from '../../src/lib/inspect';
import type { QualityControls, StreamQualityView } from '../../src/lib/quality';

export const NO_VIEW: InspectionView = {
  scopes: null,
  inspector: null,
  stats: false,
  xray: false,
  xrayAvailable: true,
  multi: false,
};

export interface FakeInspection extends InspectionPort {
  readonly view: Signal<InspectionView>;
  readonly text: Signal<string>;
  readonly marks: Signal<readonly ChapterMark[]>;
  readonly calls: unknown[][];
  readonly counts: {
    scopesCreated: number;
    scopesTicks: number;
    scopesDisposed: number;
    xrayCreated: number;
    xrayDisposed: number;
    probes: number;
  };
  xrayParts: XrayParts | null;
  /** The element the picture fills, picture pixels `width`×`height`. */
  target: (() => Element | null) | null;
}

/** An InspectionPort that records what the views ask of it; the picture is a 64×36 grey ramp. */
export function fakeInspection(
  initial: Partial<InspectionView> = {},
  size = { width: 64, height: 36 },
): FakeInspection {
  const view = signal<InspectionView>({ ...NO_VIEW, ...initial });
  const text = signal('');
  const marks = signal<readonly ChapterMark[]>([]);
  const calls: unknown[][] = [];
  const counts = { scopesCreated: 0, scopesTicks: 0, scopesDisposed: 0, xrayCreated: 0, xrayDisposed: 0, probes: 0 };
  const patch = (next: Partial<InspectionView>): void => {
    view.value = { ...view.peek(), ...next };
  };
  const fake: FakeInspection = {
    view,
    text,
    marks,
    calls,
    counts,
    xrayParts: null,
    target: null,
    state: view,
    statsText: text,
    chapters: marks,
    setScopes: (mode) => {
      calls.push(['setScopes', mode]);
      patch({ scopes: mode });
    },
    setInspector: (mode) => {
      calls.push(['setInspector', mode]);
      patch({ inspector: mode });
    },
    toggleStats: () => {
      calls.push(['toggleStats']);
      patch({ stats: !view.peek().stats });
    },
    toggleXray: () => {
      calls.push(['toggleXray']);
      patch({ xray: !view.peek().xray });
    },
    stepKey: (dir) => {
      calls.push(['stepKey', dir]);
    },
    pickAt: (x, y) => {
      calls.push(['pickAt', x, y]);
      return !!view.peek().inspector;
    },
    createScopes: () => {
      counts.scopesCreated++;
      return {
        tick: () => {
          counts.scopesTicks++;
        },
        dispose: () => {
          counts.scopesDisposed++;
        },
      };
    },
    createXray: (parts) => {
      counts.xrayCreated++;
      fake.xrayParts = parts;
      parts.legend.textContent = 'I P B · H.264';
      marks.value = [
        { start: 0, title: 'Opening' },
        { start: 5, title: 'Middle' },
      ];
      return {
        dispose: () => {
          counts.xrayDisposed++;
          marks.value = [];
        },
      };
    },
    picture: (): PixelTarget | null => {
      const el = fake.target?.();
      if (!el) return null;
      const { left, top, width, height } = el.getBoundingClientRect();
      return { rect: { left, top, width, height }, ...size };
    },
    probe: (x, y): PixelRead | null => {
      counts.probes++;
      const block = new Uint8ClampedArray(LOUPE_PX * LOUPE_PX * 4);
      for (let i = 0; i < block.length; i += 4) {
        block[i] = x * 3;
        block[i + 1] = y * 5;
        block[i + 2] = 40;
        block[i + 3] = 255;
      }
      return { block, yuv: Promise.resolve({ y: 100, u: 120, v: 130, depth: 8 }) };
    },
    gridAllowed: () => !view.peek().multi,
  };
  return fake;
}

const FACTS: readonly MediaFacts[] = [
  {
    title: 'a.mp4',
    sub: '1920×1080 · 24 fps',
    rows: [
      ['Video', 'H.264 High'],
      ['Audio', 'AAC 48 kHz'],
    ],
  },
  {
    title: 'b.mkv',
    sub: '1280×720 · 30 fps',
    rows: [
      ['Video', 'HEVC Main 10'],
      ['Audio', 'Opus'],
    ],
  },
];

export function fakeMediaInfo(
  initial: Partial<MediaInfoState> = {},
): MediaInfoControls & { state: Signal<MediaInfoState>; calls: unknown[][] } {
  const calls: unknown[][] = [];
  const state = signal<MediaInfoState>({ facts: FACTS[0]!, tabs: null, sel: 0, transcoded: false, ...initial });
  return {
    state,
    calls,
    select: (i) => {
      calls.push(['select', i]);
      state.value = { ...state.peek(), sel: i, facts: FACTS[i % FACTS.length]! };
    },
    copy: () => {
      calls.push(['copy']);
    },
    useOriginal: () => {
      calls.push(['useOriginal']);
      state.value = { ...state.peek(), transcoded: false };
    },
  };
}

export const REMOTE: StreamQualityView = {
  variants: [
    { id: 0, width: 640, height: 360, bandwidth: 900_000 },
    { id: 1, width: 1280, height: 720, bandwidth: 3_000_000 },
    { id: 2, width: 1920, height: 1080, bandwidth: 6_500_000 },
  ],
  current: 2,
  pick: 'auto',
};

export function fakeQuality(
  initial: StreamQualityView | null = REMOTE,
): QualityControls & { state: Signal<StreamQualityView | null>; calls: unknown[][] } {
  const calls: unknown[][] = [];
  const state = signal<StreamQualityView | null>(initial);
  return {
    state,
    calls,
    pick: (pick) => {
      calls.push(['pick', pick]);
      const now = state.peek();
      if (now) state.value = { ...now, pick, current: pick === 'auto' ? now.current : pick };
    },
  };
}

export function fakeSourceActions(canExternal = true): SourceActions & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    canExternal: signal(canExternal),
    openUrl: () => calls.push('openUrl'),
    openExternal: () => calls.push('openExternal'),
  };
}
