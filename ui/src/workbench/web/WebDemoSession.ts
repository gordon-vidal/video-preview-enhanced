import { batch, signal } from '@preact/signals-core';
import { PictureTransformController } from '../../../../media/session/PictureTransformController';
import type { ClipId, LayoutMode, LayoutView, PlatformCapabilities, SessionCommand, TileView } from '../../lib/session';
import { DemoSession, tileOf } from '../demo';

export type WebPage = 'player' | 'compare';

const FPS = 24;
const SAMPLE_DELAY_FRAMES = 12;
/** The moving disc sits on the middle of the picture, so the wipe shows both clips' halves of it. */
const SHOWN_AT = 6;
const SOURCE = { w: 640, h: 360 };

/** The demo session as a web page would lend it: local files only, at most two clips, and one picture view for both. */
export class WebDemoSession extends DemoSession {
  override readonly capabilities: Readonly<PlatformCapabilities>;
  readonly #layout: LayoutMode;
  readonly #picture = new PictureTransformController('fit', signal(SOURCE));
  readonly #unfollow: () => void;
  #nextClip = 2;

  constructor(log: (line: string) => void, page: WebPage, layout: LayoutMode = 'split') {
    super(log);
    this.capabilities = {
      folderRail: false,
      nativeFfmpeg: false,
      liveTranscode: false,
      fullscreen: true,
      clipboard: true,
      maxVideos: page === 'compare' ? 2 : 1,
      hostCommands: false,
      detailRuler: true,
    };
    this.#layout = layout;
    this.scenario(page === 'compare' ? 'split' : 'single');
    this.#show({ layout, canAdd: false });
    this.seekTo(SHOWN_AT);
    this.#unfollow = this.#picture.view.subscribe((picture) => this.#show({ picture }));
  }

  override sceneDelay(clipId: ClipId): number {
    return clipId === 'clip-1' ? SAMPLE_DELAY_FRAMES / FPS : 0;
  }

  override execute(command: SessionCommand): void {
    switch (command.type) {
      case 'setViewport':
        this.#picture.setViewport(command.size, command.dpr, command.source);
        return;
      case 'zoomBy':
        this.#picture.zoomBy(command.factor, command.at);
        return;
      case 'panBy':
        this.#picture.panBy(command.dx, command.dy);
        return;
      case 'setPicture':
        this.#picture.setMode(command.mode);
        return;
      case 'resetPicture':
        this.#picture.reset();
        return;
      case 'setOffset':
        this.#showTiles((t) => (t.clipId === command.clipId ? { ...t, offset: command.offset } : t));
        return;
      case 'swapSides':
        this.#move(0, 1);
        return;
      case 'moveTile':
        this.#move(command.from, command.to);
        return;
      default:
        super.execute(command);
        this.#followClock();
    }
  }

  /** Puts a file in slot A (0) or B (1); a new pair starts in sync, at the place on screen. */
  openClip(slot: 0 | 1, name: string): void {
    const view = this.layoutState.peek();
    const old = view.tiles[slot];
    const at = Math.min(slot, view.tiles.length);
    const fresh = { ...tileOf(at, name), clipId: `clip-${this.#nextClip++}` };
    const tiles = view.tiles.slice();
    tiles[at] = fresh;
    const keep = (id: ClipId | null): ClipId => (id === null || id === old?.clipId ? fresh.clipId : id);
    const clockId = keep(view.clockId);
    const soundId = keep(view.soundId);
    batch(() => {
      this.#show({
        mode: tiles.length > 1 ? 'compare' : 'single',
        layout: old ? view.layout : this.#layout,
        clockId,
        soundId,
        canAdd: tiles.length < this.capabilities.maxVideos,
        tiles: tiles.map((t) => ({
          ...t,
          offset: { unit: 'frames', value: 0 },
          isClock: t.clipId === clockId,
          isSound: t.clipId === soundId,
        })),
      });
      this.#followClock();
      if (!view.tiles.length) this.seekTo(0);
    });
  }

  closeAll(): void {
    batch(() => {
      this.execute({ type: 'pause' });
      this.execute({ type: 'closePanel' });
      this.#show({ mode: 'empty', tiles: [], clockId: null, soundId: null, canAdd: true });
      this.#followClock();
    });
  }

  override dispose(): void {
    this.#unfollow();
    super.dispose();
  }

  #show(patch: Partial<LayoutView>): void {
    this.layoutState.value = { ...this.layoutState.peek(), ...patch };
  }

  #showTiles(map: (tile: TileView, index: number) => TileView): void {
    this.#show({ tiles: this.layoutState.peek().tiles.map(map) });
  }

  #move(from: number, to: number): void {
    const tiles = this.layoutState.peek().tiles.slice();
    const [moved] = tiles.splice(from, 1);
    if (!moved || to > tiles.length) return;
    tiles.splice(to, 0, moved);
    this.#show({ tiles: tiles.map((t, index) => ({ ...t, index, letter: String.fromCharCode(65 + index) })) });
  }

  #followClock(): void {
    const { clockId } = this.layoutState.peek();
    const transport = this.transportState.peek();
    if (transport.clockId !== clockId) this.transportState.value = { ...transport, clockId };
  }
}
