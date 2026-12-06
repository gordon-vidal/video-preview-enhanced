import { signal, type Signal } from '@preact/signals-core';
import type { PlaybackClockSnapshot } from '../../src/lib/clock';
import type { ChromeView, ISessionController, LayoutView, SessionCommand, TransportView } from '../../src/lib/session';

export interface FakeSession extends ISessionController {
  readonly commands: SessionCommand[];
  readonly layoutState: Signal<LayoutView>;
  readonly chromeState: Signal<ChromeView>;
  readonly transportState: Signal<TransportView>;
}

export interface FakeOptions {
  readonly tiles?: number;
  readonly capture?: boolean;
  readonly maxVideos?: number;
}

const tile = (index: number) => ({
  clipId: `clip-${index}`, index, letter: String.fromCharCode(65 + index), name: `clip-${index}.mp4`,
  offset: { unit: 'frames' as const, value: 0 }, isClock: index === 0, isSound: index === 0, isSpotlight: false,
  statsOpen: false, removeConfirm: false,
});

export function fakeSession({ tiles = 1, capture = false, maxVideos = 4 }: FakeOptions = {}): FakeSession {
  const commands: SessionCommand[] = [];
  const transportState = signal<TransportView>({
    audioBlocked: false, clockId: 'clip-0', playing: false, frame: 0, maxFrame: 239, fps: 24, time: 0, duration: 10,
    rate: 1, volume: 0.8, muted: false, onEnd: 'off', loading: [],
    ab: { a: { frame: 24, time: 1 }, b: { frame: 120, time: 5 }, isRange: true, endTarget: null }, end: null,
  });
  const layoutState = signal<LayoutView>({
    mode: tiles > 1 ? 'compare' : 'single', tiles: Array.from({ length: tiles }, (_, i) => tile(i)), layout: 'split',
    clockId: 'clip-0', soundId: 'clip-0', spotlightId: null, split: 0.5, dock: 'bottom', heroRatio: 0.7, syncMode: true,
    maxVideos, canAdd: tiles < maxVideos,
    picture: { mode: 'fit', zoom: 1, cx: 0.5, cy: 0.5, zoomed: false },
  });
  const chromeState = signal<ChromeView>({
    panel: null, overlay: null, notices: [], toast: null,
    rail: { available: false, open: false, width: 240, columns: 1, layout: 'list' },
    capture, fullscreen: false, transcode: 'auto',
    available: {
      folderRail: false, nextInFolder: false, setupFfmpeg: false, transcode: false, fullscreen: true, copy: true,
      subtitles: false, inspector: false,
    },
  });

  return {
    commands,
    layoutState,
    chromeState,
    transportState,
    transport: transportState,
    layout: layoutState,
    chrome: chromeState,
    capabilities: { folderRail: false, nativeFfmpeg: false, liveTranscode: false, fullscreen: true, clipboard: true, maxVideos },
    execute(command) {
      commands.push(command);
      if (command.type === 'setLayout') layoutState.value = { ...layoutState.value, layout: command.layout };
      if (command.type === 'toggleSyncMode') layoutState.value = { ...layoutState.value, syncMode: !layoutState.value.syncMode };
      if (command.type === 'toggleCapture') chromeState.value = { ...chromeState.value, capture: !chromeState.value.capture };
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
