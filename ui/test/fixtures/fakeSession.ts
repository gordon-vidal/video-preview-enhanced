import { signal, type Signal } from '@preact/signals-core';
import type { PlaybackClockSnapshot } from '../../src/lib/clock';
import type {
  ChromeView, ISessionController, LayoutMode, LayoutView, NoticeView, OnEndMode, PictureMode, SessionCommand, TileView, TransportView,
} from '../../src/lib/session';

export interface FakeSession extends ISessionController {
  readonly commands: SessionCommand[];
  readonly layoutState: Signal<LayoutView>;
  readonly chromeState: Signal<ChromeView>;
  readonly transportState: Signal<TransportView>;
  setTiles(count: number): void;
}

export interface FakeOptions {
  readonly tiles?: number;
  readonly capture?: boolean;
  readonly maxVideos?: number;
  readonly audioBlocked?: boolean;
  readonly muted?: boolean;
  readonly ab?: TransportView['ab'];
  readonly liveTranscode?: boolean;
  readonly nextInFolder?: boolean;
  readonly panel?: 'settings' | 'compare' | null;
  readonly notices?: readonly NoticeView[];
  readonly toast?: string | null;
  readonly onEnd?: OnEndMode;
  readonly picture?: PictureMode;
  readonly loading?: boolean;
  readonly layout?: LayoutMode;
  readonly folderRail?: boolean;
  readonly overlay?: 'shortcuts' | null;
  readonly railColumns?: number;
}

const NO_AB: TransportView['ab'] = { a: null, b: null, isRange: false, endTarget: null };

const tile = (index: number) => ({
  clipId: `clip-${index}`, index, letter: String.fromCharCode(65 + index), name: `clip-${index}.mp4`,
  offset: { unit: 'frames' as const, value: 0 }, isClock: index === 0, isSound: index === 0, isSpotlight: false,
  statsOpen: false, removeConfirm: false,
});

export function fakeSession(
  {
    tiles = 1, capture = false, maxVideos = 4, audioBlocked = false, muted = false, ab = NO_AB, liveTranscode = false,
    nextInFolder = false, panel = null, notices = [], toast = null, onEnd = 'off', picture = 'fit', loading = false,
    layout = 'split', folderRail = false, overlay = null, railColumns = 1,
  }: FakeOptions = {},
): FakeSession {
  const commands: SessionCommand[] = [];
  const transportState = signal<TransportView>({
    audioBlocked, clockId: 'clip-0', playing: false, frame: 0, maxFrame: 239, fps: 24, time: 0, duration: 10,
    rate: 1, volume: 0.8, muted, onEnd, loading: loading ? ['clip-0'] : [], ab, end: null,
  });
  const layoutState = signal<LayoutView>({
    mode: tiles > 1 ? 'compare' : 'single', tiles: Array.from({ length: tiles }, (_, i) => tile(i)), layout,
    clockId: 'clip-0', soundId: 'clip-0', spotlightId: null, split: 0.5, dock: 'top', heroRatio: 0.7, syncMode: true,
    maxVideos, canAdd: tiles < maxVideos,
    picture: { mode: picture, zoom: 1, cx: 0.5, cy: 0.5, zoomed: false },
  });
  const chromeState = signal<ChromeView>({
    panel: panel ? { id: panel, subpage: null } : null, overlay, notices,
    toast: toast === null ? null : { id: 1, text: toast, ms: 1500 },
    rail: { available: folderRail, open: folderRail, width: 240, columns: railColumns, layout: 'list' },
    capture, fullscreen: false, transcode: 'auto',
    available: {
      folderRail, nextInFolder, setupFfmpeg: false, transcode: liveTranscode, fullscreen: true, copy: true,
      subtitles: false, inspector: false,
    },
  });

  const count = (): number => layoutState.value.tiles.length;
  const setLayout = (layout: LayoutMode): void => {
    const s = layoutState.value;
    if (count() < 2 || (layout === 'split' && count() !== 2) || s.layout === layout) return;
    layoutState.value = { ...s, layout };
  };

  return {
    commands,
    setTiles(n) {
      const s = layoutState.value;
      const layout = n !== 2 && s.layout === 'split' ? 'grid' : s.layout;
      layoutState.value = {
        ...s, mode: n > 1 ? 'compare' : 'single', tiles: Array.from({ length: n }, (_, i) => tile(i)), layout,
        canAdd: n < maxVideos,
      };
    },
    layoutState,
    chromeState,
    transportState,
    transport: transportState,
    layout: layoutState,
    chrome: chromeState,
    capabilities: { folderRail, nativeFfmpeg: false, liveTranscode, fullscreen: true, clipboard: true, maxVideos },
    execute(command) {
      commands.push(command);
      if (command.type === 'setLayout') setLayout(command.layout);
      if (command.type === 'swapSides' && count() === 2) {
        const [a, b] = layoutState.value.tiles;
        layoutState.value = { ...layoutState.value, tiles: [b!, a!] };
      }
      if (command.type === 'toggleMute') {
        const t = transportState.value;
        if (t.muted || !t.audioBlocked) transportState.value = { ...t, muted: !t.muted };
      }
      if (command.type === 'toggleSyncMode') layoutState.value = { ...layoutState.value, syncMode: !layoutState.value.syncMode };
      if (command.type === 'setSplit') layoutState.value = { ...layoutState.value, split: command.ratio };
      if (command.type === 'toggleCapture') chromeState.value = { ...chromeState.value, capture: !chromeState.value.capture };
      const chrome = chromeState.value;
      if (command.type === 'closePanel') chromeState.value = { ...chrome, panel: null };
      if (command.type === 'openPanel') chromeState.value = { ...chrome, panel: { id: command.panel, subpage: null } };
      if (command.type === 'dismissNotice') {
        chromeState.value = { ...chrome, notices: chrome.notices.filter((n) => n.id !== command.id) };
      }
      if (command.type === 'noticeAction') {
        chromeState.value = {
          ...chrome,
          notices: chrome.notices.filter((n) => !(n.id === command.id && n.revision === command.revision)),
        };
      }
      if (command.type === 'closeOverlay') chromeState.value = { ...chrome, overlay: null };
      if (command.type === 'toggleShortcuts') {
        chromeState.value = { ...chrome, overlay: chrome.overlay ? null : 'shortcuts' };
      }
      if (command.type === 'setHeroRatio') {
        layoutState.value = { ...layoutState.value, heroRatio: Math.min(0.9, Math.max(0.1, command.ratio)) };
      }
      if (command.type === 'setRemoveConfirm') {
        layoutState.value = {
          ...layoutState.value,
          tiles: layoutState.value.tiles.map((t) => ({ ...t, removeConfirm: t.clipId === command.clipId })),
        };
      }
      if (command.type === 'toggleRail') chromeState.value = { ...chrome, rail: { ...chrome.rail, open: !chrome.rail.open } };
      if (command.type === 'setRailLayout') chromeState.value = { ...chrome, rail: { ...chrome.rail, layout: command.layout } };
      if (command.type === 'setRailWidth') chromeState.value = { ...chrome, rail: { ...chrome.rail, width: command.width } };
      if (command.type === 'setTranscodeMode') chromeState.value = { ...chrome, transcode: command.mode };
      if (command.type === 'setOnEnd') transportState.value = { ...transportState.value, onEnd: command.mode };
      if (command.type === 'setPicture') {
        layoutState.value = { ...layoutState.value, picture: { ...layoutState.value.picture, mode: command.mode } };
      }
      if (command.type === 'removeClip' || command.type === 'leaveCompare') {
        const s = layoutState.value;
        if (s.tiles.length < 2) return;
        const keeps = command.type === 'leaveCompare'
          ? (t: TileView) => t.clipId === (command.keepId ?? s.clockId ?? s.tiles[0]!.clipId)
          : (t: TileView) => t.clipId !== command.clipId;
        const left = s.tiles
          .filter(keeps)
          .map((t, index) => ({ ...t, index, letter: String.fromCharCode(65 + index), isSpotlight: false }));
        layoutState.value = {
          ...s, tiles: left, mode: left.length > 1 ? 'compare' : 'single', spotlightId: null,
          layout: left.length !== 2 && s.layout === 'split' ? 'grid' : s.layout, canAdd: left.length < maxVideos,
        };
      }
      if (command.type === 'toggleEnlarge') {
        const s = layoutState.value;
        const off = s.spotlightId === command.clipId;
        layoutState.value = {
          ...s, layout: off ? 'grid' : 'spotlight', spotlightId: off ? null : command.clipId,
          tiles: s.tiles.map((t) => ({ ...t, isSpotlight: !off && t.clipId === command.clipId })),
        };
      }
    },
    handleHostEvent() {},
    handlePlaybackEvent() {},
    adoptTab() {},
    dispose() {},
  };
}

export function clockAt(time: number, extra: Partial<PlaybackClockSnapshot> = {}): PlaybackClockSnapshot {
  const fps = extra.fps ?? 24;
  return { time, frame: Math.floor(time * fps + 1e-6), duration: 10, frames: 240, fps, playing: false, bufferedEnd: 6, ...extra };
}
