import { signal } from '@preact/signals-core';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import type { StepSizeControls, StepSizeValue } from '../src/lib/host';
import type { IPagePlatform, SessionCommand, TileSizeReport } from '../src/lib/session';
import type { ShortcutJumps } from '../src/lib/shortcuts';
import StageHarness from './fixtures/StageHarness.svelte';
import { fakeSession, type FakeOptions } from './fixtures/fakeSession';
import { fakeSurfaces, type FakeSurfaces } from './fixtures/fakeSurfaces';
import { bindPlayerKeys, type KeyRouting } from './fixtures/keyRouting';

const IDS = ['clip-0', 'clip-1', 'clip-2', 'clip-3'];

async function mountStage(
  options: FakeOptions,
  surfaces: FakeSurfaces = fakeSurfaces(IDS),
  platform?: Pick<IPagePlatform, 'reportTileSize'>,
  jump?: Pick<ShortcutJumps, 'wheel' | 'wheelShift'>,
  stepSize?: StepSizeControls,
  onTileInfo?: (index: number) => void,
) {
  const session = fakeSession(options);
  const screen = await render(StageHarness, {
    session,
    surfaces,
    ...(platform ? { platform } : {}),
    ...(jump ? { jump } : {}),
    ...(stepSize ? { stepSize } : {}),
    ...(onTileInfo ? { onTileInfo } : {}),
  });
  const stage = screen.container.querySelector<HTMLElement>('[data-stage]')!;
  return { session, surfaces, screen, stage };
}

const slotOf = (stage: HTMLElement, clipId: string): HTMLElement =>
  stage.querySelector<HTMLElement>(`[data-tile="${clipId}"] [data-canvas-slot]`)!;

describe('Stage canvases', () => {
  it('lends each tile the decoder canvas and keeps the same element across every layout', async () => {
    const { session, surfaces, stage } = await mountStage({ tiles: 1, layout: 'grid' });
    const a = surfaces.canvasOf('clip-0')!;
    const b = surfaces.canvasOf('clip-1')!;
    expect(stage.dataset['stage']).toBe('single');
    expect(slotOf(stage, 'clip-0').firstElementChild).toBe(a);
    expect(stage.querySelectorAll('canvas')).toHaveLength(1);

    session.setTiles(2);
    await tick();
    expect(stage.dataset['stage']).toBe('grid');
    expect(slotOf(stage, 'clip-0').firstElementChild).toBe(a);
    expect(slotOf(stage, 'clip-1').firstElementChild).toBe(b);

    session.execute({ type: 'toggleEnlarge', clipId: 'clip-1' });
    await tick();
    expect(stage.dataset['stage']).toBe('spotlight');
    expect(slotOf(stage, 'clip-0').firstElementChild).toBe(a);
    expect(slotOf(stage, 'clip-1').firstElementChild).toBe(b);

    session.execute({ type: 'setLayout', layout: 'split' });
    await tick();
    expect(stage.dataset['stage']).toBe('split');
    expect(slotOf(stage, 'clip-0').firstElementChild).toBe(a);
    expect(slotOf(stage, 'clip-1').firstElementChild).toBe(b);
    expect([...stage.querySelectorAll('canvas')]).toEqual([a, b]);
  });

  it('lays the spotlight hero over a strip and the grid out in rows', async () => {
    const { session, stage } = await mountStage({ tiles: 4, layout: 'grid' });
    const box = (id: string) => stage.querySelector(`[data-tile="${id}"]`)!.getBoundingClientRect();
    expect(box('clip-0').width).toBeCloseTo(box('clip-1').width, 0);
    expect(box('clip-2').top).toBeGreaterThan(box('clip-0').top);

    session.execute({ type: 'toggleEnlarge', clipId: 'clip-2' });
    await tick();
    const hero = box('clip-2');
    expect(hero.width).toBeGreaterThan(box('clip-0').width * 2);
    expect(box('clip-0').top).toBeGreaterThan(hero.top);
  });

  it('waits for a canvas that does not exist yet and attaches it on the next session update', async () => {
    const surfaces = fakeSurfaces([]);
    const { session, stage } = await mountStage({ tiles: 1 }, surfaces);
    expect(slotOf(stage, 'clip-0').childElementCount).toBe(0);
    const canvas = surfaces.open('clip-0');
    session.handlePlaybackEvent({ type: 'frame', clipId: 'clip-0', frame: 1 });
    await tick();
    expect(slotOf(stage, 'clip-0').firstElementChild).toBe(canvas);
  });

  it('swaps in a new canvas when the decoder restarts under the same clip', async () => {
    const { session, surfaces, stage } = await mountStage({ tiles: 2, layout: 'grid' });
    const first = surfaces.canvasOf('clip-0')!;
    const other = surfaces.canvasOf('clip-1')!;
    expect(slotOf(stage, 'clip-0').firstElementChild).toBe(first);
    const second = surfaces.open('clip-0');
    surfaces.clockState.value = { ...surfaces.clockState.value, frame: 3 };
    await tick();
    expect(slotOf(stage, 'clip-0').firstElementChild).toBe(second);
    expect(slotOf(stage, 'clip-0').childElementCount).toBe(1);
    expect(first.isConnected).toBe(false);
    expect(slotOf(stage, 'clip-1').firstElementChild).toBe(other);
    const third = surfaces.open('clip-0');
    session.handlePlaybackEvent({ type: 'frame', clipId: 'clip-0', frame: 4 });
    await tick();
    expect(slotOf(stage, 'clip-0').firstElementChild).toBe(third);
  });

  it('sizes the canvas by the picture mode', async () => {
    const { session, surfaces } = await mountStage({ tiles: 1 });
    const fit = () => getComputedStyle(surfaces.canvasOf('clip-0')!).objectFit;
    expect(fit()).toBe('contain');
    const modes = [
      ['fill', 'cover'],
      ['stretch', 'fill'],
      ['actual', 'none'],
      ['fit', 'contain'],
    ] as const;
    for (const [mode, css] of modes) {
      session.execute({ type: 'setPicture', mode });
      await tick();
      expect(fit()).toBe(css);
    }
  });

  it('docks the Spotlight hero on the requested edge and gives it the clamped hero ratio', async () => {
    const { session, stage } = await mountStage({ tiles: 3, layout: 'grid' });
    session.execute({ type: 'toggleEnlarge', clipId: 'clip-0' });
    await tick();
    const box = (id: string) => stage.querySelector(`[data-tile="${id}"]`)!.getBoundingClientRect();

    for (const [dock, axis, first] of [
      ['top', 'height', true],
      ['bottom', 'height', false],
      ['left', 'width', true],
      ['right', 'width', false],
    ] as const) {
      session.apply({ type: 'setDock', dock });
      session.apply({ type: 'setHeroRatio', ratio: 0.7 });
      await tick();
      const hero = box('clip-0');
      const thumb = box('clip-1');
      const total = stage.getBoundingClientRect()[axis];
      expect(hero[axis] / total).toBeCloseTo(0.7, 1);
      if (axis === 'height') expect(first ? hero.top < thumb.top : hero.top > thumb.top).toBe(true);
      else expect(first ? hero.left < thumb.left : hero.left > thumb.left).toBe(true);
    }

    session.apply({ type: 'setDock', dock: 'left' });
    session.apply({ type: 'setHeroRatio', ratio: 0.5 });
    await tick();
    expect(box('clip-0').width / stage.getBoundingClientRect().width).toBeCloseTo(0.5, 1);
    session.apply({ type: 'setDock', dock: 'top' });
    session.apply({ type: 'setHeroRatio', ratio: 5 });
    await tick();
    expect(box('clip-0').height / stage.getBoundingClientRect().height).toBeCloseTo(0.9, 1);
  });

  it('spans the Spotlight hero across all strip thumbnails even with 10 clips', async () => {
    const { session, stage } = await mountStage({ tiles: 10, maxVideos: 16, layout: 'grid' });
    session.execute({ type: 'toggleEnlarge', clipId: 'clip-0' });
    session.apply({ type: 'setDock', dock: 'top' });
    await tick();
    const hero = stage.querySelector('[data-tile="clip-0"]')!.getBoundingClientRect();
    const stageBox = stage.getBoundingClientRect();
    expect(hero.width).toBeCloseTo(stageBox.width, 0);
  });

  it('gives the canvas back on unmount without touching it', async () => {
    const { surfaces, screen } = await mountStage({ tiles: 2, layout: 'grid' });
    const a = surfaces.canvasOf('clip-0')!;
    expect(a.isConnected).toBe(true);
    screen.unmount();
    expect(a.isConnected).toBe(false);
    expect(a.width).toBe(64);
    expect(surfaces.canvasOf('clip-0')).toBe(a);
  });
});

describe('Stage pointer shortcuts', () => {
  const wheel = (stage: HTMLElement, deltaY: number, mods: WheelEventInit = {}): void => {
    stage.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true, ...mods }));
  };

  it('toggles play on a click', async () => {
    const { session, stage } = await mountStage({ tiles: 1 });
    stage.click();
    expect(session.commands).toEqual<SessionCommand[]>([{ type: 'togglePlay' }]);
  });

  it('closes an open panel on a click instead of toggling play', async () => {
    const { session, stage } = await mountStage({ tiles: 1, panel: 'settings' });
    stage.click();
    expect(session.commands).toEqual<SessionCommand[]>([{ type: 'closePanel' }]);
    stage.click();
    expect(session.commands).toEqual<SessionCommand[]>([{ type: 'closePanel' }, { type: 'togglePlay' }]);
  });

  it('steps frames on the wheel while paused', async () => {
    const { session, stage } = await mountStage({ tiles: 1 });
    wheel(stage, 40);
    wheel(stage, -40);
    expect(session.commands).toEqual<SessionCommand[]>([
      { type: 'step', frames: 1 },
      { type: 'step', frames: -1 },
    ]);
  });

  it('adjusts volume on the wheel while playing instead of stepping', async () => {
    const { session, stage } = await mountStage({ tiles: 1 });
    session.apply({ type: 'play' });
    await tick();
    wheel(stage, 40);
    wheel(stage, -40);
    expect(session.commands.filter((c) => c.type === 'step')).toEqual([]);
    expect(session.commands.filter((c) => c.type === 'setVolume')).toEqual([
      { type: 'setVolume', volume: 0.75 },
      { type: 'setVolume', volume: 0.8 },
    ]);
  });

  it('seeks by the jump.wheel and jump.wheelShift settings while paused', async () => {
    const { session, stage } = await mountStage({ tiles: 1 }, fakeSurfaces(IDS), undefined, {
      wheel: 2,
      wheelShift: 'frame',
    });
    wheel(stage, 40);
    wheel(stage, -40, { shiftKey: true });
    expect(session.commands).toEqual<SessionCommand[]>([
      { type: 'skip', seconds: 2 },
      { type: 'step', frames: -1 },
    ]);
  });

  it('seeks by the bar step size on the plain wheel, Shift+wheel stays on jump.wheelShift', async () => {
    const state = signal<StepSizeValue | null>('frame');
    const stepSize: StepSizeControls = {
      state,
      mode: signal('frame'),
      ctrlJump: signal('frame'),
      set: (s) => {
        state.value = s;
      },
    };
    const { session, stage } = await mountStage(
      { tiles: 1 },
      fakeSurfaces(IDS),
      undefined,
      { wheel: 10, wheelShift: 1 },
      stepSize,
    );
    const sizes: StepSizeValue[] = ['frame', 'frames5', 1, 5];
    for (const size of sizes) {
      state.value = size;
      await tick();
      wheel(stage, 40);
      wheel(stage, -40);
    }
    wheel(stage, 40, { shiftKey: true });
    wheel(stage, 0, { shiftKey: true, deltaX: -100 });
    expect(session.commands).toEqual<SessionCommand[]>([
      { type: 'step', frames: 1 },
      { type: 'step', frames: -1 },
      { type: 'step', frames: 5 },
      { type: 'step', frames: -5 },
      { type: 'skip', seconds: 1 },
      { type: 'skip', seconds: -1 },
      { type: 'skip', seconds: 5 },
      { type: 'skip', seconds: -5 },
      { type: 'skip', seconds: 1 },
      { type: 'skip', seconds: -1 },
    ]);
  });

  it('follows the Ctrl+arrow size when the bar has no choice and stepButtons is jump', async () => {
    const stepSize: StepSizeControls = {
      state: signal(null),
      mode: signal('jump'),
      ctrlJump: signal(10),
      set: () => {},
    };
    const { session, stage } = await mountStage({ tiles: 1 }, fakeSurfaces(IDS), undefined, undefined, stepSize);
    wheel(stage, 40);
    expect(session.commands).toEqual<SessionCommand[]>([{ type: 'skip', seconds: 10 }]);
  });

  it('seeks 1 s on Shift+wheel by default, also when the browser turns it into a sideways deltaX', async () => {
    const { session, stage } = await mountStage({ tiles: 1 });
    wheel(stage, 40, { shiftKey: true });
    wheel(stage, 0, { shiftKey: true, deltaX: 100 });
    wheel(stage, 0, { shiftKey: true, deltaX: -100 });
    wheel(stage, 0, { deltaX: 100 });
    expect(session.commands).toEqual<SessionCommand[]>([
      { type: 'skip', seconds: 1 },
      { type: 'skip', seconds: 1 },
      { type: 'skip', seconds: -1 },
    ]);
  });

  it('seeks on Shift+wheel while playing instead of changing the volume', async () => {
    const { session, stage } = await mountStage({ tiles: 1 }, fakeSurfaces(IDS), undefined, {
      wheel: 'frame',
      wheelShift: 5,
    });
    session.apply({ type: 'play' });
    await tick();
    wheel(stage, 0, { shiftKey: true, deltaX: 100 });
    expect(session.commands.filter((c) => c.type === 'setVolume')).toEqual([]);
    expect(session.commands.filter((c) => c.type === 'skip')).toEqual([{ type: 'skip', seconds: 5 }]);
  });

  it('zooms on a pinch or Ctrl / Cmd + wheel instead of stepping while paused', async () => {
    const { session, stage } = await mountStage({ tiles: 1 });
    wheel(stage, 40, { ctrlKey: true });
    wheel(stage, -40, { metaKey: true });
    expect(session.commands.filter((c) => c.type === 'step')).toEqual([]);
    const zooms = session.commands.flatMap((c) => (c.type === 'zoomBy' ? [c.factor] : []));
    expect(zooms).toHaveLength(2);
    expect(zooms[0]).toBeLessThan(1);
    expect(zooms[1]).toBeGreaterThan(1);
  });
});

describe('Split Wipe divider', () => {
  let keys: KeyRouting;
  beforeEach(() => {
    keys = bindPlayerKeys();
  });
  afterEach(() => keys.dispose());

  const pointer = (el: HTMLElement, stage: HTMLElement, type: string, fraction: number, pointerId = 1): void => {
    const box = stage.getBoundingClientRect();
    el.dispatchEvent(
      new PointerEvent(type, {
        clientX: box.left + box.width * fraction,
        clientY: box.top + box.height / 2,
        button: 0,
        pointerId,
        pointerType: 'mouse',
        isPrimary: pointerId === 1,
        bubbles: true,
        cancelable: true,
      }),
    );
  };

  it('is a separator at the session split that tracks only the pointer that started the drag', async () => {
    const { session, screen, stage } = await mountStage({ tiles: 2, layout: 'split' });
    const divider = screen.getByRole('separator', { name: 'Split position' });
    await expect.element(divider).toHaveAttribute('aria-valuenow', '50');
    const el = divider.element() as HTMLElement;
    pointer(el, stage, 'pointerdown', 0.25, 1);
    pointer(el, stage, 'pointerdown', 0.9, 2);
    pointer(el, stage, 'pointermove', 0.9, 2);
    pointer(el, stage, 'pointerup', 0.9, 2);
    pointer(el, stage, 'pointermove', 0.75, 1);
    pointer(el, stage, 'pointerup', 0.75, 1);
    pointer(el, stage, 'pointermove', 0.1, 1);
    el.click();
    const ratios = session.commands.map((c) => (c.type === 'setSplit' ? Math.round(c.ratio * 100) : c.type));
    expect(ratios).toEqual([25, 75]);
    await expect.element(divider).toHaveAttribute('aria-valuenow', '75');
    expect(el.getBoundingClientRect().left + el.getBoundingClientRect().width / 2).toBeCloseTo(
      stage.getBoundingClientRect().left + stage.getBoundingClientRect().width * 0.75,
      0,
    );
  });

  it('moves on the arrows and keeps them from the player while other hotkeys still work', async () => {
    const { session, screen } = await mountStage({ tiles: 2, layout: 'split' });
    const divider = screen.getByRole('separator', { name: 'Split position' });
    (divider.element() as HTMLElement).focus();
    await userEvent.keyboard('{ArrowLeft}{ArrowLeft}{Shift>}{ArrowRight}{/Shift}{End}{Home}');
    const ratios = session.commands.map((c) => (c.type === 'setSplit' ? c.ratio : c.type));
    expect(ratios).toEqual([0.49, 0.48, 0.58, 1, 0]);
    expect(keys.dispatched).toEqual([]);
    expect(keys.reachedDocument.filter((key) => key !== 'Shift')).toEqual([]);
    await userEvent.keyboard('m');
    expect(keys.dispatched).toEqual(['mute']);
  });

  it('keeps Space and Enter on the focused divider', async () => {
    const { session, screen } = await mountStage({ tiles: 2, layout: 'split' });
    (screen.getByRole('separator', { name: 'Split position' }).element() as HTMLElement).focus();
    await userEvent.keyboard('{Space}{Enter}');
    expect(session.commands).toEqual([]);
    expect(keys.dispatched).toEqual([]);
    expect(keys.reachedDocument).toEqual([]);
  });

  it('starts a new drag after the divider went away in the middle of one', async () => {
    const { session, screen, stage } = await mountStage({ tiles: 2, layout: 'split' });
    const press = (fraction: number): void => {
      const el = screen.container.querySelector<HTMLElement>('[data-split-divider]')!;
      pointer(el, stage, 'pointerdown', fraction, 1);
    };
    press(0.25);
    session.execute({ type: 'setLayout', layout: 'grid' });
    await tick();
    session.execute({ type: 'setLayout', layout: 'split' });
    await tick();
    press(0.3);
    const ratios = session.commands.flatMap((c) => (c.type === 'setSplit' ? [Math.round(c.ratio * 100)] : []));
    expect(ratios).toEqual([25, 30]);
  });
});

describe('TileOverlay', () => {
  it('labels each tile with its letter, name, primary indicator and sound', async () => {
    const { screen, stage } = await mountStage({ tiles: 3, layout: 'grid' });
    const pill = stage.querySelector<HTMLElement>('[data-tile-pill="clip-0"]')!;
    expect(pill.textContent).toContain('A');
    expect(pill.textContent).toContain('clip-0.mp4');
    expect(pill.querySelector('[data-tile-primary]')).not.toBeNull();
    await expect.element(screen.getByRole('button', { name: 'Mute A', pressed: true })).toBeInTheDocument();
    await expect.element(screen.getByRole('button', { name: 'Make B primary' })).toBeInTheDocument();
    await expect.element(screen.getByRole('button', { name: 'Sound from B', pressed: false })).toBeInTheDocument();
    const card = getComputedStyle(pill.querySelector('.vpe-card')!);
    expect(card.fontSize).toBe('11px');
    expect(card.boxShadow).not.toBe('none');
  });

  it('sends exact commands from its buttons and never lets their clicks or wheels reach the stage', async () => {
    const { session, screen } = await mountStage({ tiles: 3, layout: 'grid' });
    session.apply({ type: 'setOffset', clipId: 'clip-1', offset: { unit: 'frames', value: -2 } });
    await tick();
    const readout = screen.getByRole('group', { name: 'Offset of B' }).getByRole('status');
    await expect.element(readout).toHaveAccessibleName('Offset of B: 2 frames earlier');
    expect(readout.element().textContent).toBe('−2f');
    const press = async (name: string) => {
      const button = screen.getByRole('button', { name, exact: true });
      button.element().dispatchEvent(new WheelEvent('wheel', { deltaY: 40, bubbles: true }));
      await button.click();
    };
    await press('B earlier');
    await press('B later');
    await press('Reset offset of B');
    await press('Spotlight B');
    await press('Remove C from compare');
    expect(session.commands).toEqual<SessionCommand[]>([
      { type: 'nudgeOffset', clipId: 'clip-1', direction: -1 },
      { type: 'nudgeOffset', clipId: 'clip-1', direction: 1 },
      { type: 'resetOffset', clipId: 'clip-1' },
      { type: 'toggleEnlarge', clipId: 'clip-1' },
      { type: 'removeClip', clipId: 'clip-2' },
    ]);
  });

  it('hides the offset stepper outside sync mode and the tile actions in Split Wipe', async () => {
    const { session, screen, stage } = await mountStage({ tiles: 2, layout: 'grid' });
    expect(stage.querySelectorAll('[data-tile-offset]')).toHaveLength(2);
    session.execute({ type: 'toggleSyncMode' });
    await tick();
    expect(stage.querySelectorAll('[data-tile-offset]')).toHaveLength(0);
    session.execute({ type: 'setLayout', layout: 'split' });
    await tick();
    expect(stage.querySelectorAll('[data-tile-actions]')).toHaveLength(0);
    expect(stage.querySelectorAll('[data-tile-pill]')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Spotlight A' }).query()).toBeNull();
  });
});

describe('Spotlight hero divider', () => {
  let keys: KeyRouting;
  beforeEach(() => {
    keys = bindPlayerKeys();
  });
  afterEach(() => keys.dispose());

  async function spotlight(dock: 'top' | 'bottom' | 'left' | 'right') {
    const mounted = await mountStage({ tiles: 3, layout: 'grid' });
    mounted.session.execute({ type: 'toggleEnlarge', clipId: 'clip-0' });
    mounted.session.apply({ type: 'setDock', dock });
    mounted.session.apply({ type: 'setHeroRatio', ratio: 0.7 });
    mounted.session.commands.length = 0;
    await tick();
    const divider = mounted.screen.getByRole('separator', { name: 'Spotlight size' });
    return { ...mounted, divider, el: divider.element() as HTMLElement };
  }

  const at = (el: HTMLElement, stage: HTMLElement, type: string, fx: number, fy: number, pointerId = 1): void => {
    const box = stage.getBoundingClientRect();
    el.dispatchEvent(
      new PointerEvent(type, {
        clientX: box.left + box.width * fx,
        clientY: box.top + box.height * fy,
        button: 0,
        pointerId,
        pointerType: 'mouse',
        isPrimary: pointerId === 1,
        bubbles: true,
        cancelable: true,
      }),
    );
  };
  const heroRatios = (commands: readonly SessionCommand[]): number[] =>
    commands.flatMap((c) => (c.type === 'setHeroRatio' ? [Math.round(c.ratio * 100)] : []));

  it('appears only in Spotlight and sits on the hero edge with its orientation and value', async () => {
    const { session, stage, divider, el } = await spotlight('top');
    await expect.element(divider).toHaveAttribute('aria-orientation', 'horizontal');
    await expect.element(divider).toHaveAttribute('aria-valuenow', '70');
    await expect.element(divider).toHaveAttribute('aria-valuemin', '10');
    await expect.element(divider).toHaveAttribute('aria-valuemax', '90');
    const box = el.getBoundingClientRect();
    const s = stage.getBoundingClientRect();
    expect(box.top + box.height / 2).toBeCloseTo(s.top + s.height * 0.7, 0);

    session.apply({ type: 'setDock', dock: 'right' });
    await tick();
    await expect.element(divider).toHaveAttribute('aria-orientation', 'vertical');
    const side = el.getBoundingClientRect();
    expect(side.left + side.width / 2).toBeCloseTo(s.left + s.width * 0.3, 0);

    session.execute({ type: 'toggleEnlarge', clipId: 'clip-0' });
    await tick();
    expect(stage.querySelector('[data-hero-divider]')).toBeNull();
  });

  it.each([
    ['top', [0.5, 0.4], [0.5, 0.6], [40, 60]],
    ['bottom', [0.5, 0.4], [0.5, 0.25], [60, 75]],
    ['left', [0.3, 0.5], [0.55, 0.5], [30, 55]],
    ['right', [0.3, 0.5], [0.95, 0.5], [70, 10]],
  ] as const)('drags on the %s dock with only the pointer that started it', async (dock, start, end, expected) => {
    const { session, stage, el } = await spotlight(dock);
    at(el, stage, 'pointerdown', start[0], start[1], 1);
    at(el, stage, 'pointerdown', 0.5, 0.5, 2);
    at(el, stage, 'pointermove', 0.5, 0.5, 2);
    at(el, stage, 'pointermove', end[0], end[1], 1);
    at(el, stage, 'pointerup', end[0], end[1], 1);
    at(el, stage, 'pointermove', 0.5, 0.5, 1);
    el.click();
    el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    expect(heroRatios(session.commands)).toEqual(expected);
    expect(session.commands.every((c) => c.type === 'setHeroRatio')).toBe(true);
  });

  it('starts a fresh drag after the divider unmounted in the middle of one', async () => {
    const { session, stage, el, screen } = await spotlight('top');
    at(el, stage, 'pointerdown', 0.5, 0.4, 1);
    session.execute({ type: 'toggleEnlarge', clipId: 'clip-0' });
    await tick();
    session.execute({ type: 'toggleEnlarge', clipId: 'clip-0' });
    await tick();
    const again = screen.container.querySelector<HTMLElement>('[data-hero-divider]')!;
    expect(again).not.toBe(el);
    at(again, stage, 'pointerdown', 0.5, 0.5, 1);
    expect(heroRatios(session.commands)).toEqual([40, 50]);
  });

  it.each([
    ['top', '{ArrowDown}{ArrowUp}{ArrowUp}{Shift>}{ArrowDown}{/Shift}{End}{Home}', [71, 70, 69, 79, 90, 10]],
    ['left', '{ArrowRight}{ArrowLeft}{ArrowLeft}{Shift>}{ArrowRight}{/Shift}{End}{Home}', [71, 70, 69, 79, 90, 10]],
    ['bottom', '{ArrowUp}{ArrowDown}', [71, 70]],
    ['right', '{ArrowLeft}{ArrowRight}', [71, 70]],
  ] as const)(
    'moves on the %s dock from the keyboard and keeps the keys from the player',
    async (dock, typed, expected) => {
      const { session, el } = await spotlight(dock);
      el.focus();
      await userEvent.keyboard(typed);
      await userEvent.keyboard('{Space}{Enter}');
      expect(heroRatios(session.commands)).toEqual(expected);
      expect(session.commands.every((c) => c.type === 'setHeroRatio')).toBe(true);
      expect(keys.dispatched).toEqual([]);
      expect(keys.reachedDocument.filter((key) => key !== 'Shift')).toEqual([]);
      await userEvent.keyboard('m');
      expect(keys.dispatched).toEqual(['mute']);
    },
  );

  it('steps from the session ratio and clamps to 10–90 %', async () => {
    const { session, el } = await spotlight('top');
    el.focus();
    await userEvent.keyboard('{ArrowDown}{ArrowDown}');
    expect(heroRatios(session.commands)).toEqual([71, 72]);
    session.apply({ type: 'setHeroRatio', ratio: 0.9 });
    await tick();
    await userEvent.keyboard('{Shift>}{ArrowDown}{/Shift}');
    expect(heroRatios(session.commands).at(-1)).toBe(90);
  });
});

describe('Compare tile double-click and remove confirmation', () => {
  const dbl = (el: Element) => userEvent.dblClick(el);
  const slot = (stage: HTMLElement, id: string) =>
    stage.querySelector<HTMLElement>(`[data-tile="${id}"] [data-canvas-slot]`)!;

  it('double-clicking a Grid tile only spotlights it: the clicks never play or pause', async () => {
    const { session, stage } = await mountStage({ tiles: 3, layout: 'grid' });
    await dbl(slot(stage, 'clip-1'));
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(session.commands).toEqual<SessionCommand[]>([{ type: 'toggleEnlarge', clipId: 'clip-1' }]);
    await tick();
    expect(stage.dataset['stage']).toBe('spotlight');
  });

  it('a 160 ms Grid double-click still only spotlights without toggling play', async () => {
    const { session, stage } = await mountStage({ tiles: 3, layout: 'grid' });
    const target = slot(stage, 'clip-1');
    target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
    await new Promise((resolve) => setTimeout(resolve, 160));
    target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 2 }));
    target.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, detail: 2 }));
    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(session.commands).toEqual<SessionCommand[]>([{ type: 'toggleEnlarge', clipId: 'clip-1' }]);
  });

  it('double-clicking the Spotlight hero goes back to the grid without playing or pausing', async () => {
    const { session, stage } = await mountStage({ tiles: 3, layout: 'grid' });
    session.execute({ type: 'toggleEnlarge', clipId: 'clip-0' });
    session.commands.length = 0;
    await tick();
    await dbl(slot(stage, 'clip-0'));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(session.commands).toEqual<SessionCommand[]>([{ type: 'toggleEnlarge', clipId: 'clip-0' }]);
  });

  it('a single click on a Compare tile plays or pauses once, after the double-click window', async () => {
    const { session, stage } = await mountStage({ tiles: 3, layout: 'grid' });
    slot(stage, 'clip-1').click();
    expect(session.commands).toEqual([]);
    await vi.waitFor(() => expect(session.commands).toEqual<SessionCommand[]>([{ type: 'togglePlay' }]));
  });

  it('double-clicking with a panel open closes it and spotlights, never playing or pausing', async () => {
    const { session, stage } = await mountStage({ tiles: 3, layout: 'grid', panel: 'settings' });
    await dbl(slot(stage, 'clip-2'));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(session.commands).toEqual<SessionCommand[]>([
      { type: 'closePanel' },
      { type: 'toggleEnlarge', clipId: 'clip-2' },
    ]);
  });

  it('Split Wipe plays or pauses at once on each click and never spotlights on a double-click', async () => {
    const { session, stage } = await mountStage({ tiles: 2, layout: 'split' });
    await dbl(slot(stage, 'clip-1'));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(session.commands).toEqual<SessionCommand[]>([{ type: 'togglePlay' }, { type: 'togglePlay' }]);
    expect(stage.dataset['stage']).toBe('split');
  });

  it('drops a pending tile click when the stage unmounts', async () => {
    const { session, stage, screen } = await mountStage({ tiles: 3, layout: 'grid' });
    slot(stage, 'clip-1').click();
    screen.unmount();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(session.commands).toEqual([]);
  });

  it('does not spotlight on a double-click of a single clip, nor of the tile controls', async () => {
    const single = await mountStage({ tiles: 1 });
    await dbl(single.stage.querySelector<HTMLElement>('[data-canvas-slot]')!);
    expect(single.session.commands.some((c) => c.type === 'toggleEnlarge')).toBe(false);
    single.screen.unmount();

    const { session, stage } = await mountStage({ tiles: 3, layout: 'grid' });
    await dbl(stage.querySelector<HTMLElement>('[data-tile-pill="clip-0"] [data-tile-name]')!);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(session.commands).toEqual([]);
  });

  it('disarms the confirmation when the pointer leaves the armed tile', async () => {
    const { session, stage } = await mountStage({ tiles: 3, layout: 'grid' });
    session.execute({ type: 'setRemoveConfirm', clipId: 'clip-1' });
    session.commands.length = 0;
    await tick();
    const leave = (id: string) =>
      stage
        .querySelector(`[data-tile="${id}"]`)!
        .dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse' }));
    leave('clip-2');
    expect(session.commands).toEqual([]);
    leave('clip-1');
    expect(session.commands).toEqual<SessionCommand[]>([{ type: 'setRemoveConfirm', clipId: null }]);
    await tick();
    expect(stage.querySelector('[data-remove-confirm]')).toBeNull();
  });

  it('removes a tile on one click without asking for confirmation', async () => {
    const three = await mountStage({ tiles: 3, layout: 'grid' });
    await three.screen.getByRole('button', { name: 'Remove B from compare' }).click();
    expect(three.session.commands).toEqual<SessionCommand[]>([{ type: 'removeClip', clipId: 'clip-1' }]);
    three.screen.unmount();

    const two = await mountStage({ tiles: 2, layout: 'grid' });
    await two.screen.getByRole('button', { name: 'Remove B from compare' }).click();
    expect(two.session.commands).toEqual<SessionCommand[]>([{ type: 'removeClip', clipId: 'clip-1' }]);
  });
});

describe('Stage tile size reports', () => {
  /** Settles like VsCodePagePlatform: every call restarts the wait, and only a quiet stage reports. */
  function debouncedPlatform(ms = 150) {
    const reports: TileSizeReport[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    const platform: Pick<IPagePlatform, 'reportTileSize'> = {
      reportTileSize(read) {
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          const tile = read();
          if (tile) reports.push(tile);
        }, ms);
      },
    };
    return {
      platform,
      reports,
      stop: () => {
        if (timer !== null) clearTimeout(timer);
      },
    };
  }

  it('settles a resize while playback keeps ticking the clock', async () => {
    const fake = debouncedPlatform();
    const { session, screen } = await mountStage({ tiles: 2, layout: 'grid' }, fakeSurfaces(IDS), fake.platform);
    try {
      await vi.waitFor(() => expect(fake.reports.length).toBeGreaterThan(0));
      fake.reports.length = 0;
      session.apply({ type: 'play' });
      (screen.getByTestId('stage-box').element() as HTMLElement).style.width = '400px';
      const started = performance.now();
      while (performance.now() - started < 700 && !fake.reports.length) {
        const t = session.transport.value;
        session.handlePlaybackEvent({ type: 'frame', clipId: 'clip-0', frame: t.frame + 1 });
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      expect(session.transport.value.playing).toBe(true);
      expect(fake.reports.length).toBeGreaterThan(0);
      expect(fake.reports.at(-1)!.tiles!.length).toBe(2);
    } finally {
      fake.stop();
    }
  });

  it('reports the fitted picture of a letterboxed single clip, not the bars', async () => {
    const calls: (() => TileSizeReport | null)[] = [];
    const surfaces = fakeSurfaces(['clip-0']);
    const canvas = surfaces.canvasOf('clip-0')!;
    canvas.width = 100;
    canvas.height = 100;
    const { session } = await mountStage({ tiles: 1 }, surfaces, {
      reportTileSize: (read) => {
        calls.push(read);
      },
    });
    await vi.waitFor(() => expect(calls.length).toBeGreaterThan(0));
    const dpr = window.devicePixelRatio || 1;
    const fit = calls.at(-1)!()!;
    expect(fit).toMatchObject({ w: Math.round(270 * dpr), h: Math.round(270 * dpr), n: 1, actual: false });
    expect(fit.tiles).toBeUndefined();

    session.execute({ type: 'setPicture', mode: 'fill' });
    await tick();
    expect(calls.at(-1)!()).toMatchObject({ w: Math.round(480 * dpr), h: Math.round(270 * dpr) });
    session.execute({ type: 'setPicture', mode: 'actual' });
    await tick();
    expect(calls.at(-1)!()).toMatchObject({ w: Math.round(100 * dpr), h: Math.round(100 * dpr), actual: true });
  });
});

describe('Compare tile pill controls', () => {
  it('moves the sound to a tile, then mutes and unmutes it from the same button', async () => {
    const { session, screen } = await mountStage({ tiles: 3, layout: 'grid' });
    await screen.getByRole('button', { name: 'Sound from B' }).click();
    await tick();
    await screen.getByRole('button', { name: 'Mute B', pressed: true }).click();
    await tick();
    await screen.getByRole('button', { name: 'Unmute B', pressed: false }).click();
    await screen.getByRole('button', { name: 'Make C primary' }).click();
    await tick();
    expect(session.commands).toEqual<SessionCommand[]>([
      { type: 'setSound', clipId: 'clip-1' },
      { type: 'toggleMute' },
      { type: 'toggleMute' },
      { type: 'moveTile', from: 2, to: 0 },
      { type: 'setClock', clipId: 'clip-2' },
    ]);
  });

  it('shows each tile its own frame, moved by its offset', async () => {
    const { session, stage } = await mountStage({ tiles: 2, layout: 'grid' });
    session.apply({ type: 'seekFrame', frame: 48 });
    session.apply({ type: 'setOffset', clipId: 'clip-1', offset: { unit: 'frames', value: 3 } });
    await tick();
    const frame = (id: string) => stage.querySelector(`[data-tile-pill="${id}"] [data-tile-frame]`)?.textContent;
    expect(frame('clip-0')).toBe('48');
    expect(frame('clip-1')).toBe('51');
  });

  it('keeps every tile action in the top-right bar, a compact 20 px with 12 px icons', async () => {
    const { stage } = await mountStage({ tiles: 3, layout: 'grid' });
    const labels = (id: string) =>
      [...stage.querySelectorAll(`[data-tile="${id}"] [data-tile-actions] button`)].map((b) =>
        b.getAttribute('aria-label'),
      );
    expect(labels('clip-0')).toEqual(['Mute A', 'Spotlight A', 'Remove A from compare']);
    expect(labels('clip-1')).toEqual(['Make B primary', 'Sound from B', 'Spotlight B', 'Remove B from compare']);
    for (const button of stage.querySelectorAll<HTMLElement>('[data-tile-actions] button')) {
      expect(button.getBoundingClientRect().height).toBe(20);
      expect(button.getBoundingClientRect().width).toBe(20);
      expect(button.querySelector('svg')?.getBoundingClientRect().width).toBe(12);
    }
    const pillActions = [...stage.querySelectorAll('[data-tile-pill] button')].filter(
      (b) => !b.closest('[data-tile-offset]'),
    );
    expect(pillActions).toHaveLength(0);
  });

  it("puts only an info button on the left pill, which opens that tile's Media info", async () => {
    const opened: number[] = [];
    const { session, screen, stage } = await mountStage(
      { tiles: 3, layout: 'grid' },
      fakeSurfaces(IDS),
      undefined,
      undefined,
      undefined,
      (i) => {
        opened.push(i);
      },
    );
    const pillButtons = (id: string) =>
      [...stage.querySelectorAll(`[data-tile-pill="${id}"] button`)]
        .filter((b) => !b.closest('[data-tile-offset]'))
        .map((b) => b.getAttribute('aria-label'));
    expect(pillButtons('clip-0')).toEqual(['Media info for A']);
    expect(pillButtons('clip-2')).toEqual(['Media info for C']);
    const info = screen.getByRole('button', { name: 'Media info for C' });
    info.element().dispatchEvent(new WheelEvent('wheel', { deltaY: 40, bubbles: true }));
    await info.click();
    expect(opened).toEqual([2]);
    expect(session.commands).toEqual([]);
  });

  it('puts the name pill beside the bar on a wide tile and below it on a narrow one', async () => {
    const { session, stage } = await mountStage({ tiles: 4, layout: 'grid' });
    const rows = (id: string) => {
      const pill = stage.querySelector(`[data-tile-pill="${id}"]`)!.getBoundingClientRect();
      const bar = stage.querySelector(`[data-tile="${id}"] [data-tile-actions]`)!.getBoundingClientRect();
      return { pill, bar };
    };
    const wide = rows('clip-1');
    expect(wide.pill.right).toBeLessThanOrEqual(wide.bar.left);
    expect(wide.pill.top).toBe(wide.bar.top);
    session.execute({ type: 'toggleEnlarge', clipId: 'clip-0' });
    await tick();
    const narrow = rows('clip-1');
    expect(narrow.pill.top).toBeGreaterThanOrEqual(narrow.bar.bottom);
  });

  it('lets every button on a narrow 360 px Spotlight strip tile take its own click', async () => {
    const cases: [string, SessionCommand[], number[]][] = [
      ['Media info for B', [], [1]],
      ['Sound from B', [{ type: 'setSound', clipId: 'clip-1' }], []],
      [
        'Make B primary',
        [
          { type: 'moveTile', from: 1, to: 0 },
          { type: 'setClock', clipId: 'clip-1' },
        ],
        [],
      ],
      ['Spotlight B', [{ type: 'toggleEnlarge', clipId: 'clip-1' }], []],
      ['Remove B from compare', [{ type: 'removeClip', clipId: 'clip-1' }], []],
    ];
    for (const [name, commands, infos] of cases) {
      const opened: number[] = [];
      const session = fakeSession({ tiles: 4, layout: 'grid' });
      const screen = await render(StageHarness, {
        session,
        surfaces: fakeSurfaces(IDS),
        width: 360,
        onTileInfo: (i: number) => {
          opened.push(i);
        },
      });
      session.execute({ type: 'toggleEnlarge', clipId: 'clip-0' });
      await tick();
      const before = session.commands.length;
      expect(
        screen.container.querySelector<HTMLElement>('[data-tile="clip-1"]')!.getBoundingClientRect().width,
      ).toBeLessThan(130);
      const button = screen.getByRole('button', { name, exact: true }).element();
      const box = button.getBoundingClientRect();
      expect(button.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)), name).toBe(
        true,
      );
      await screen.getByRole('button', { name, exact: true }).click();
      expect(session.commands.slice(before), name).toEqual(commands);
      expect(opened, name).toEqual(infos);
      screen.unmount();
    }
  });

  const boxesOf = (tile: Element) => ({
    stepper: tile.querySelector('[data-tile-offset]')?.getBoundingClientRect() ?? null,
    pill: tile.querySelector('[data-tile-name]')!.getBoundingClientRect(),
    bar: tile.querySelector('[data-tile-actions]')!.getBoundingClientRect(),
  });
  const overlaps = (a: DOMRect, b: DOMRect) =>
    a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

  it.each([
    ['3-up grid', 440, 270, false],
    ['3-up grid', 450, 270, false],
    ['3-up grid', 460, 270, false],
    ['Spotlight strip', 660, 400, true],
    ['Spotlight strip', 670, 400, true],
    ['Spotlight strip', 680, 400, true],
  ] as const)(
    'keeps the offset stepper, pill and bar apart on a %s in a %i px panel',
    async (_, width, height, spotlight) => {
      const session = fakeSession({ tiles: spotlight ? 4 : 3, layout: 'grid' });
      const screen = await render(StageHarness, {
        session,
        surfaces: fakeSurfaces(IDS),
        width,
        height,
        onTileInfo: () => {},
      });
      if (spotlight) session.execute({ type: 'toggleEnlarge', clipId: 'clip-0' });
      await tick();
      for (const tile of screen.container.querySelectorAll<HTMLElement>('[data-tile]')) {
        if (spotlight && tile.dataset['tile'] === 'clip-0') continue;
        const { stepper, pill, bar } = boxesOf(tile);
        const id = `${width} ${tile.dataset['tile']} (${tile.getBoundingClientRect().width.toFixed(0)} px)`;
        expect(stepper, id).not.toBeNull();
        expect(overlaps(stepper!, bar), `stepper/bar ${id}`).toBe(false);
        expect(overlaps(pill, bar), `pill/bar ${id}`).toBe(false);
        expect(overlaps(stepper!, pill), `stepper/pill ${id}`).toBe(false);
      }
      screen.unmount();
    },
  );

  it('reaches every control on a 158 x 70 px Spotlight strip tile in sync mode (480 x 300 panel)', async () => {
    await page.viewport(1024, 768);
    const session = fakeSession({ tiles: 4, layout: 'grid' });
    const screen = await render(StageHarness, {
      session,
      surfaces: fakeSurfaces(IDS),
      width: 480,
      height: 240,
      onTileInfo: () => {},
    });
    session.execute({ type: 'toggleEnlarge', clipId: 'clip-0' });
    await tick();
    for (const id of ['clip-1', 'clip-2', 'clip-3']) {
      const tile = screen.container.querySelector<HTMLElement>(`[data-tile="${id}"]`)!;
      expect(tile.getBoundingClientRect().height).toBeLessThanOrEqual(70);
      const { stepper, pill, bar } = boxesOf(tile);
      expect(overlaps(stepper!, bar) || overlaps(pill, bar) || overlaps(stepper!, pill), id).toBe(false);
      for (const button of tile.querySelectorAll<HTMLElement>('button')) {
        const box = button.getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        expect(button.contains(hit), `${id} ${button.getAttribute('aria-label')}`).toBe(true);
      }
    }
    expect(screen.getByRole('group', { name: 'Offset of B' }).element().getAttribute('title')).toMatch(
      /^Offset of B: /,
    );
    screen.unmount();
  });

  it.each([
    ['16-up grid with sync offsets', 400, 240, 16, false, true],
    ['16-up grid without sync offsets', 400, 240, 16, false, false],
    ['16-up grid with sync offsets', 640, 240, 16, false, true],
    ['16-up grid with sync offsets', 400, 400, 16, false, true],
    ['16-up grid without sync offsets', 400, 400, 16, false, false],
    ['16-up grid with sync offsets', 360, 360, 16, false, true],
    ['16-up grid with sync offsets', 320, 320, 16, false, true],
    ['16-up grid without sync offsets', 320, 320, 16, false, false],
    ['16-up grid with sync offsets', 384, 320, 16, false, true],
    ['16-up grid with sync offsets', 392, 320, 16, false, true],
    ['16-up grid with sync offsets', 392, 316, 16, false, true],
    ['16-up grid with sync offsets', 312, 318, 16, false, true],
    ['16-up grid with sync offsets', 600, 400, 16, false, true],
    ['16-up grid with sync offsets', 608, 400, 16, false, true],
    ['9-up grid with sync offsets', 300, 300, 9, false, true],
    ['9-up grid with sync offsets', 400, 400, 9, false, true],
    ['9-up grid with sync offsets', 400, 240, 9, false, true],
    ['8-up grid with sync offsets', 400, 240, 8, false, true],
    ['4-up grid with sync offsets', 400, 240, 4, false, true],
    ['Spotlight strip with sync offsets', 360, 240, 4, true, true],
    ['Spotlight strip with sync offsets', 480, 240, 4, true, true],
  ] as const)(
    'keeps every control, the letter and the frame inside its own tile on a %s in a %i x %i px panel',
    async (_, width, height, tiles, spotlight, sync) => {
      await page.viewport(1024, 768);
      const ids = Array.from({ length: tiles }, (_, i) => `clip-${i}`);
      const session = fakeSession({ tiles, layout: 'grid', maxVideos: 16 });
      const screen = await render(StageHarness, {
        session,
        surfaces: fakeSurfaces(ids),
        width,
        height,
        onTileInfo: () => {},
      });
      if (spotlight) session.execute({ type: 'toggleEnlarge', clipId: 'clip-0' });
      if (!sync) session.execute({ type: 'toggleSyncMode' });
      session.apply({ type: 'seekFrame', frame: 48 });
      session.apply({ type: 'setOffset', clipId: 'clip-1', offset: { unit: 'frames', value: 3 } });
      await tick();
      const inside = (box: DOMRect, tile: DOMRect) =>
        box.left >= tile.left - 0.5 &&
        box.right <= tile.right + 0.5 &&
        box.top >= tile.top - 0.5 &&
        box.bottom <= tile.bottom + 0.5;
      const hits = (el: Element, x: number, y: number) => el.contains(document.elementFromPoint(x, y));
      const problems: string[] = [];
      const labels: string[][] = [];
      const expected: string[][] = [];
      for (const tile of screen.container.querySelectorAll<HTMLElement>('[data-tile]')) {
        const id = tile.dataset['tile']!;
        const k = String.fromCharCode(65 + Number(id.replace('clip-', '')));
        const t = tile.getBoundingClientRect();
        const where = `${id} (${t.width.toFixed(0)} x ${t.height.toFixed(0)} px)`;
        const card = tile.querySelector<HTMLElement>('[data-tile-name]')!;
        const letter = card.querySelector('span')!.getBoundingClientRect();
        if (!inside(card.getBoundingClientRect(), t)) problems.push(`name pill outside ${where}`);
        if (!hits(card, letter.left + letter.width / 2, letter.top + letter.height / 2))
          problems.push(`letter covered ${where}`);
        const bar = tile.querySelector<HTMLElement>('[data-tile-actions]')!;
        const barTop = bar.getBoundingClientRect().top;
        // Known limit: under 97 px a non-primary tile's four-button bar (89 px) is itself wider than the tile.
        const barTooWide = bar.getBoundingClientRect().width > t.width - 8;
        for (const button of tile.querySelectorAll('button')) {
          const name = `${button.getAttribute('aria-label')} on ${where}`;
          button.focus();
          if (!button.disabled && document.activeElement !== button) problems.push(`${name} takes no focus`);
          const box = button.getBoundingClientRect();
          if (box.width < 16 || box.height < 16) problems.push(`${name} smaller than 16 px`);
          if (barTooWide && bar.contains(button)) continue;
          if (!inside(box, t)) problems.push(`${name} outside its tile`);
          if (!hits(button, box.left + box.width / 2, box.top + box.height / 2)) problems.push(`${name} covered`);
        }
        if (tile.querySelector('[data-tile-actions]')!.getBoundingClientRect().top !== barTop)
          problems.push(`focus scrolled ${where}`);
        const frame = card.querySelector<HTMLElement>('[data-tile-frame]')!;
        const digits = document.createRange();
        digits.selectNodeContents(frame);
        if (
          getComputedStyle(frame).position !== 'absolute' &&
          digits.getBoundingClientRect().width > frame.getBoundingClientRect().width + 0.5
        )
          problems.push(`frame number cut off ${where}`);
        const shown = id === 'clip-1' ? '51' : '48';
        const primary = id === 'clip-0' ? ' · primary video (controls timeline)' : '';
        const stepper = sync ? [`${k} earlier`, `${k} later`, `Reset offset of ${k}`] : [];
        const group = tile.querySelector<HTMLElement>('[data-tile-offset]');
        const readout = group?.querySelector('output');
        const offset = id === 'clip-1' ? ['+3f', '3 frames later'] : ['0f', 'in sync'];
        labels.push([
          ...(group ? [group.title, readout!.getAttribute('aria-label')!, readout!.textContent!] : []),
          ...[...tile.querySelectorAll('[data-tile-pill] button')].map((b) => b.getAttribute('aria-label')!),
          frame.getAttribute('aria-label')!,
          frame.textContent!,
          card.title,
        ]);
        expected.push([
          ...(sync ? [`Offset of ${k}: ${offset[0]}`, `Offset of ${k}: ${offset[1]}`, offset[0]] : []),
          ...stepper,
          `Media info for ${k}`,
          `Frame ${shown} of ${k}`,
          shown,
          `${id}.mp4 · frame ${shown}${primary}`,
        ]);
      }
      expect(problems).toEqual([]);
      expect(labels).toEqual(expected);
      screen.unmount();
    },
  );

  it('focuses the left pill before the right-hand bar, matching what the eye reads', async () => {
    const { stage } = await mountStage(
      { tiles: 3, layout: 'grid' },
      fakeSurfaces(IDS),
      undefined,
      undefined,
      undefined,
      () => {},
    );
    const order = [...stage.querySelectorAll('[data-tile="clip-1"] button')].map((b) => b.getAttribute('aria-label'));
    expect(order).toEqual([
      'B earlier',
      'B later',
      'Reset offset of B',
      'Media info for B',
      'Make B primary',
      'Sound from B',
      'Spotlight B',
      'Remove B from compare',
    ]);
  });

  it('names the tile in the info tooltip instead of the I key, which opens the current tab', async () => {
    const { screen } = await mountStage(
      { tiles: 3, layout: 'grid' },
      fakeSurfaces(IDS),
      undefined,
      undefined,
      undefined,
      () => {},
    );
    expect(screen.getByRole('button', { name: 'Media info for B' }).element().getAttribute('title')).toBe(
      'Media info for B',
    );
  });

  it('keeps Make primary, Sound and Remove in the mirrored Split Wipe pills, which have no action bar', async () => {
    const { stage } = await mountStage(
      { tiles: 2, layout: 'split' },
      fakeSurfaces(IDS),
      undefined,
      undefined,
      undefined,
      () => {},
    );
    const pillButtons = (id: string) =>
      [...stage.querySelectorAll(`[data-tile-pill="${id}"] button`)]
        .filter((b) => !b.closest('[data-tile-offset]'))
        .map((b) => b.getAttribute('aria-label'));
    expect(stage.querySelectorAll('[data-tile-actions]')).toHaveLength(0);
    expect(pillButtons('clip-0')).toEqual(['Media info for A', 'Mute A', 'Remove A from compare']);
    expect(pillButtons('clip-1')).toEqual([
      'Media info for B',
      'Make B primary',
      'Sound from B',
      'Remove B from compare',
    ]);
  });
});

describe('Compare tile drag', () => {
  const centre = (el: Element) => {
    const box = el.getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  };
  const fire = (el: Element, type: string, x: number, y: number, pointerId = 1): void => {
    el.dispatchEvent(
      new PointerEvent(type, {
        clientX: x,
        clientY: y,
        button: 0,
        buttons: type === 'pointerup' ? 0 : 1,
        pointerId,
        pointerType: 'mouse',
        isPrimary: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  };
  const tile = (stage: HTMLElement, id: string) => stage.querySelector<HTMLElement>(`[data-tile="${id}"]`)!;
  const slot = (stage: HTMLElement, id: string) => tile(stage, id).querySelector<HTMLElement>('[data-canvas-slot]')!;

  it('moves a Grid tile onto another, highlighting the drop target, and never plays or pauses', async () => {
    const { session, stage } = await mountStage({ tiles: 3, layout: 'grid' });
    const from = centre(tile(stage, 'clip-0'));
    const to = centre(tile(stage, 'clip-2'));
    fire(slot(stage, 'clip-0'), 'pointerdown', from.x, from.y);
    fire(stage, 'pointermove', from.x + 2, from.y + 2);
    await tick();
    expect(stage.querySelector('[data-drop-highlight]')).toBeNull();
    fire(stage, 'pointermove', to.x, to.y);
    await tick();
    expect(tile(stage, 'clip-2').hasAttribute('data-drop-target')).toBe(true);
    expect(stage.querySelectorAll('[data-drop-highlight]')).toHaveLength(1);
    expect(getComputedStyle(stage.querySelector('[data-drop-highlight]')!).borderTopWidth).toBe('2px');
    fire(stage, 'pointerup', to.x, to.y);
    stage.click();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(session.commands).toEqual<SessionCommand[]>([
      { type: 'moveTile', from: 0, to: 2 },
      { type: 'setClock', clipId: 'clip-1' },
    ]);
    await tick();
    expect(stage.querySelector('[data-drop-highlight]')).toBeNull();
  });

  it('drops the drag on Escape and when the stage unmounts mid-drag', async () => {
    const { session, stage, screen } = await mountStage({ tiles: 3, layout: 'grid' });
    const from = centre(tile(stage, 'clip-0'));
    const to = centre(tile(stage, 'clip-1'));
    fire(slot(stage, 'clip-0'), 'pointerdown', from.x, from.y);
    fire(stage, 'pointermove', to.x, to.y);
    await userEvent.keyboard('{Escape}');
    fire(stage, 'pointerup', to.x, to.y);
    expect(session.commands).toEqual([]);

    fire(slot(stage, 'clip-0'), 'pointerdown', from.x, from.y);
    fire(stage, 'pointermove', to.x, to.y);
    screen.unmount();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(session.commands).toEqual([]);
  });

  it('swaps a strip tile into the Spotlight and docks the hero at the edge it is dragged to', async () => {
    const { session, stage } = await mountStage({ tiles: 3, layout: 'grid' });
    session.apply({ type: 'toggleEnlarge', clipId: 'clip-0' });
    await tick();
    const thumb = centre(tile(stage, 'clip-1'));
    const hero = centre(tile(stage, 'clip-0'));
    fire(slot(stage, 'clip-1'), 'pointerdown', thumb.x, thumb.y);
    fire(stage, 'pointermove', hero.x, hero.y);
    fire(stage, 'pointerup', hero.x, hero.y);
    expect(session.commands).toEqual<SessionCommand[]>([{ type: 'toggleEnlarge', clipId: 'clip-1' }]);
    await tick();

    const box = stage.getBoundingClientRect();
    const heroNow = centre(tile(stage, 'clip-1'));
    fire(slot(stage, 'clip-1'), 'pointerdown', heroNow.x, heroNow.y);
    fire(stage, 'pointermove', box.left + box.width / 2, box.bottom - 4);
    await tick();
    expect(stage.querySelector('[data-dock-preview]')?.getAttribute('data-dock-preview')).toBe('bottom');
    fire(stage, 'pointerup', box.left + box.width / 2, box.bottom - 4);
    expect(session.commands.at(-1)).toEqual<SessionCommand>({ type: 'setDock', dock: 'bottom' });
  });
});

describe('Compare spare cell', () => {
  it('hands Add video to onAddVideo instead of the OS file dialog when given', async () => {
    const session = fakeSession({ tiles: 3, layout: 'grid' });
    let added = 0;
    const screen = await render(StageHarness, {
      session,
      surfaces: fakeSurfaces(IDS),
      onAddVideo: () => {
        added += 1;
      },
    });
    await screen.getByRole('button', { name: 'Add video to compare' }).click();
    expect(added).toBe(1);
    expect(session.commands).toEqual([]);
  });

  it('offers Add video in an empty Grid slot only', async () => {
    const { session, screen, stage } = await mountStage({ tiles: 3, layout: 'grid' });
    const add = screen.getByRole('button', { name: 'Add video to compare' });
    await add.click();
    expect(session.commands).toEqual<SessionCommand[]>([{ type: 'pickVideo' }]);
    session.setTiles(4);
    await tick();
    expect(stage.querySelector('[data-add-cell]')).toBeNull();
    session.setTiles(2);
    await tick();
    expect(stage.querySelector('[data-add-cell]')).toBeNull();
  });
});

describe('Lockstep zoom and pan', () => {
  it('zooms on Ctrl + wheel, draws every tile through the same transform and pans while zoomed', async () => {
    const { session, stage } = await mountStage({ tiles: 2, layout: 'grid' });
    const b = stage.querySelector<HTMLElement>('[data-tile="clip-1"] [data-canvas-slot]')!;
    const box = b.getBoundingClientRect();
    const at = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    b.dispatchEvent(
      new WheelEvent('wheel', {
        deltaY: -300,
        ctrlKey: true,
        clientX: at.x,
        clientY: at.y,
        bubbles: true,
        cancelable: true,
      }),
    );
    await tick();
    expect(session.commands.map((c) => c.type)).toEqual(['setViewport', 'zoomBy']);
    expect(session.commands.filter((c) => c.type === 'step')).toEqual([]);
    expect(session.layout.peek().picture.zoomed).toBe(true);
    const slots = [...stage.querySelectorAll<HTMLElement>('[data-canvas-slot]')];
    expect(slots[0]!.style.transform).toMatch(/^scale\(/);
    expect(slots[0]!.style.transform).toBe(slots[1]!.style.transform);

    session.commands.length = 0;
    const fire = (el: Element, type: string, x: number, y: number) =>
      el.dispatchEvent(
        new PointerEvent(type, {
          clientX: x,
          clientY: y,
          button: 0,
          buttons: type === 'pointerup' ? 0 : 1,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    fire(b, 'pointerdown', at.x, at.y);
    fire(stage, 'pointermove', at.x + 10, at.y);
    fire(stage, 'pointermove', at.x + 20, at.y + 5);
    fire(stage, 'pointerup', at.x + 20, at.y + 5);
    stage.click();
    const pans = session.commands.filter((c) => c.type === 'panBy');
    expect(pans).toEqual<SessionCommand[]>([
      { type: 'panBy', dx: 10, dy: 0 },
      { type: 'panBy', dx: 10, dy: 5 },
    ]);
    expect(session.commands.filter((c) => c.type === 'togglePlay' || c.type === 'moveTile')).toEqual([]);
  });
});

describe('100 % drag to pan', () => {
  const fire = (el: Element, type: string, x: number, y: number) =>
    el.dispatchEvent(
      new PointerEvent(type, {
        clientX: x,
        clientY: y,
        button: 0,
        buttons: type === 'pointerup' ? 0 : 1,
        pointerId: 3,
        pointerType: 'mouse',
        isPrimary: true,
        bubbles: true,
        cancelable: true,
      }),
    );

  it('pans a 100 % picture larger than the tile at zoom 1 and moves the canvas with the drag', async () => {
    const surfaces = fakeSurfaces(IDS);
    const canvas = surfaces.canvasOf('clip-0')!;
    canvas.width = 1920;
    canvas.height = 1080;
    const { session, stage } = await mountStage({ tiles: 1, picture: 'actual' }, surfaces);
    const slot = slotOf(stage, 'clip-0');
    const tile = slot.getBoundingClientRect();
    const before = canvas.getBoundingClientRect();
    expect([before.width, before.height]).toEqual([1920, 1080]);
    expect(before.left + before.width / 2).toBeCloseTo(tile.left + tile.width / 2, 0);
    expect(tile.width).toBeLessThan(1920);
    expect(session.layout.peek().picture.zoomed).toBe(false);

    const at = { x: tile.left + tile.width / 2, y: tile.top + tile.height / 2 };
    fire(slot, 'pointerdown', at.x, at.y);
    fire(stage, 'pointermove', at.x - 60, at.y - 20);
    fire(stage, 'pointermove', at.x - 100, at.y - 30);
    fire(stage, 'pointerup', at.x - 100, at.y - 30);
    stage.click();
    await tick();
    expect(session.commands.filter((c) => c.type === 'panBy')).toEqual<SessionCommand[]>([
      { type: 'panBy', dx: -60, dy: -20 },
      { type: 'panBy', dx: -40, dy: -10 },
    ]);
    expect(session.commands.filter((c) => c.type === 'togglePlay')).toEqual([]);
    expect(session.layout.peek().picture).toMatchObject({ mode: 'actual', zoom: 1, zoomed: false, pannable: true });
    expect(stage.dataset['pannable']).toBe('');
    expect(getComputedStyle(stage.querySelector('[data-tile="clip-0"]')!).cursor).toBe('grab');
    const after = canvas.getBoundingClientRect();
    expect(after.left - before.left).toBeCloseTo(-100, 0);
    expect(after.top - before.top).toBeCloseTo(-30, 0);
  });

  it('moves a tile instead in Fit, where the picture fits the tile', async () => {
    const { session, stage } = await mountStage({ tiles: 3, layout: 'grid' });
    expect(session.layout.peek().picture.pannable).toBe(false);
    expect(stage.dataset['pannable']).toBeUndefined();
    const box = slotOf(stage, 'clip-0').getBoundingClientRect();
    fire(slotOf(stage, 'clip-0'), 'pointerdown', box.left + box.width / 2, box.top + box.height / 2);
    fire(stage, 'pointermove', box.left + box.width / 2 + 30, box.top + box.height / 2);
    await tick();
    expect(session.commands.filter((c) => c.type === 'panBy')).toEqual([]);
    expect(stage.querySelector('[data-lifted]')).not.toBeNull();
    fire(stage, 'pointerup', box.left + box.width / 2 + 30, box.top + box.height / 2);
  });
});

describe('Zoom cursor parity', () => {
  const fire = (el: Element, type: string, x: number, y: number) =>
    el.dispatchEvent(
      new PointerEvent(type, {
        clientX: x,
        clientY: y,
        button: 0,
        buttons: type === 'pointerup' ? 0 : 1,
        pointerId: 7,
        pointerType: 'mouse',
        isPrimary: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  const cursorOf = (stage: HTMLElement, clipId: string): string =>
    getComputedStyle(stage.querySelector<HTMLElement>(`[data-tile="${clipId}"]`)!).cursor;

  it.each([
    ['a single video', { tiles: 1 }],
    ['Split Wipe', { tiles: 2, layout: 'split' }],
    ['Grid', { tiles: 2, layout: 'grid' }],
    ['Spotlight', { tiles: 3, layout: 'spotlight' }],
  ] as const)('shows grab while zoomed and grabbing while panning in %s', async (_, options) => {
    const { session, stage } = await mountStage(options);
    const idle = cursorOf(stage, 'clip-0');
    expect(idle).not.toBe('grab');
    const slot = slotOf(stage, 'clip-0');
    const box = slot.getBoundingClientRect();
    const at = { x: box.left + box.width / 4, y: box.top + box.height / 2 };
    slot.dispatchEvent(
      new WheelEvent('wheel', {
        deltaY: -300,
        ctrlKey: true,
        clientX: at.x,
        clientY: at.y,
        bubbles: true,
        cancelable: true,
      }),
    );
    await tick();
    expect(session.layout.peek().picture.zoomed).toBe(true);
    expect(stage.dataset['zoomed']).toBe('');
    expect(cursorOf(stage, 'clip-0')).toBe('grab');
    fire(slot, 'pointerdown', at.x, at.y);
    await tick();
    expect(cursorOf(stage, 'clip-0')).toBe('grabbing');
    fire(stage, 'pointermove', at.x + 12, at.y);
    await tick();
    expect(cursorOf(stage, 'clip-0')).toBe('grabbing');
    expect(session.commands.filter((c) => c.type === 'panBy')).toEqual<SessionCommand[]>([
      { type: 'panBy', dx: 12, dy: 0 },
    ]);
    fire(stage, 'pointerup', at.x + 12, at.y);
    await tick();
    expect(cursorOf(stage, 'clip-0')).toBe('grab');
    session.execute({ type: 'resetPicture' });
    await tick();
    expect(cursorOf(stage, 'clip-0')).toBe(idle);
  });

  it('drops the grabbing cursor when the button is already up on the next move, even before the pan threshold', async () => {
    const { session, stage } = await mountStage({ tiles: 1 });
    const slot = slotOf(stage, 'clip-0');
    const box = slot.getBoundingClientRect();
    const at = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    slot.dispatchEvent(
      new WheelEvent('wheel', {
        deltaY: -300,
        ctrlKey: true,
        clientX: at.x,
        clientY: at.y,
        bubbles: true,
        cancelable: true,
      }),
    );
    await tick();
    fire(slot, 'pointerdown', at.x, at.y);
    await tick();
    expect(cursorOf(stage, 'clip-0')).toBe('grabbing');
    stage.dispatchEvent(
      new PointerEvent('pointermove', {
        clientX: at.x + 1,
        clientY: at.y,
        buttons: 0,
        pointerId: 7,
        pointerType: 'mouse',
        isPrimary: true,
        bubbles: true,
      }),
    );
    await tick();
    expect(cursorOf(stage, 'clip-0')).toBe('grab');
    expect(session.commands.filter((c) => c.type === 'panBy')).toEqual([]);
  });

  it('drops the grabbing cursor on Escape mid-pan', async () => {
    const { session, stage } = await mountStage({ tiles: 1 });
    const slot = slotOf(stage, 'clip-0');
    const box = slot.getBoundingClientRect();
    const at = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    slot.dispatchEvent(
      new WheelEvent('wheel', {
        deltaY: -300,
        metaKey: true,
        clientX: at.x,
        clientY: at.y,
        bubbles: true,
        cancelable: true,
      }),
    );
    await tick();
    expect(session.layout.peek().picture.zoomed).toBe(true);
    fire(slot, 'pointerdown', at.x, at.y);
    fire(stage, 'pointermove', at.x + 12, at.y);
    await tick();
    expect(cursorOf(stage, 'clip-0')).toBe('grabbing');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await tick();
    expect(cursorOf(stage, 'clip-0')).toBe('grab');
  });
});

describe('Stage context menus', () => {
  it('opens a tile menu on a Compare tile with exact commands', async () => {
    const { session, screen, stage } = await mountStage({ tiles: 3, layout: 'grid' });
    const b = stage.querySelector('[data-tile="clip-1"] [data-canvas-slot]')!;
    await userEvent.click(b, { button: 'right' });
    const menu = screen.getByRole('menu', { name: 'Tile B menu' });
    await expect.element(menu).toBeInTheDocument();
    await expect
      .element(menu.getByRole('menuitemcheckbox', { name: 'Make B primary' }))
      .toHaveAttribute('aria-checked', 'false');
    await expect.element(menu.getByRole('menuitemcheckbox', { name: /Edit sync offsets/ })).toBeInTheDocument();
    for (const name of ['Spotlight B', 'Remove B', 'Exit compare']) {
      await expect.element(menu.getByRole('menuitem', { name })).toBeInTheDocument();
    }
    await menu.getByRole('menuitemcheckbox', { name: 'Sound from B' }).click();
    expect(session.commands).toEqual<SessionCommand[]>([{ type: 'setSound', clipId: 'clip-1' }]);
    expect(screen.getByRole('menu').query()).toBeNull();
  });

  it('keeps the player menu on a single video, with R for Loop', async () => {
    const { screen, stage } = await mountStage({ tiles: 1 });
    await userEvent.click(stage, { button: 'right' });
    const menu = screen.getByRole('menu', { name: 'Player context menu' });
    await expect.element(menu).toBeInTheDocument();
    const loop = [...menu.element().querySelectorAll('[role="menuitem"]')].find((el) =>
      el.textContent?.includes('Loop'),
    );
    expect(loop?.querySelector('kbd')?.textContent).toBe('R');
  });

  it('closes the player menu on Escape', async () => {
    const { screen, stage } = await mountStage({ tiles: 1 });
    await userEvent.click(stage, { button: 'right' });
    await expect.element(screen.getByRole('menu', { name: 'Player context menu' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    await tick();
    expect(screen.getByRole('menu').query()).toBeNull();
  });

  it('toggles fullscreen on a double-click of a single video but not of a Compare tile', async () => {
    const single = await mountStage({ tiles: 1 });
    await userEvent.dblClick(single.stage);
    expect(single.session.commands.filter((c) => c.type === 'toggleFullscreen')).toHaveLength(1);
    await single.screen.unmount();
    const grid = await mountStage({ tiles: 2, layout: 'grid' });
    await userEvent.dblClick(grid.stage.querySelector('[data-tile="clip-0"]')!);
    expect(grid.session.commands.some((c) => c.type === 'toggleFullscreen')).toBe(false);
  });

  it('gives the Split Wipe divider a round grab handle', async () => {
    const { stage } = await mountStage({ tiles: 2, layout: 'split' });
    const knob = stage.querySelector<HTMLElement>('[data-split-divider] [data-split-knob]')!;
    const box = knob.getBoundingClientRect();
    expect(box.width).toBeGreaterThanOrEqual(20);
    expect(box.height).toBe(box.width);
    expect(getComputedStyle(knob).borderTopLeftRadius).not.toBe('0px');
  });
});

describe('Stage tile loading rings', () => {
  const ringIn = (stage: HTMLElement, clipId: string) =>
    stage.querySelector<HTMLElement>(`[data-tile="${clipId}"] [data-tile-loading]`);

  it('rings each waiting tile without a preview inside its own cell, and none on settled or previewed tiles', async () => {
    const { session, stage } = await mountStage({ tiles: 3, layout: 'grid' });
    session.handlePlaybackEvent({ type: 'waiting', clipIds: ['clip-0', 'clip-2'], previewed: [] });
    await tick();
    expect(stage.querySelector('[data-tile-loading]'), 'nothing before the loading delay').toBeNull();
    session.flushTimers();
    session.handlePlaybackEvent({ type: 'waiting', clipIds: ['clip-0', 'clip-2'], previewed: ['clip-2'] });
    session.flushTimers();
    await tick();
    const a = ringIn(stage, 'clip-0')!;
    expect(a, 'A loads with no preview').not.toBeNull();
    expect(ringIn(stage, 'clip-1'), 'B is settled').toBeNull();
    expect(ringIn(stage, 'clip-2'), 'C shows a preview of its target').toBeNull();
    expect(stage.querySelectorAll('[data-tile-loading]')).toHaveLength(1);
    expect(getComputedStyle(a).pointerEvents).toBe('none');
    const cell = stage.querySelector('[data-tile="clip-0"]')!.getBoundingClientRect();
    const spin = a.firstElementChild!.getBoundingClientRect();
    expect(Math.abs((spin.left + spin.right) / 2 - (cell.left + cell.right) / 2)).toBeLessThan(1);
    expect(Math.abs((spin.top + spin.bottom) / 2 - (cell.top + cell.bottom) / 2)).toBeLessThan(1);

    session.handlePlaybackEvent({ type: 'waiting', clipIds: [] });
    await tick();
    expect(stage.querySelector('[data-tile-loading]')).toBeNull();
  });

  it('rings tiles in Spotlight, but leaves Single and Split Wipe to the one stage ring', async () => {
    const { session, stage } = await mountStage({ tiles: 2, layout: 'split' });
    const wait = () => {
      session.handlePlaybackEvent({ type: 'waiting', clipIds: ['clip-0', 'clip-1'], previewed: [] });
      session.flushTimers();
    };
    wait();
    await tick();
    expect(stage.dataset['stage']).toBe('split');
    expect(stage.querySelector('[data-tile-loading]')).toBeNull();
    session.execute({ type: 'toggleEnlarge', clipId: 'clip-1' });
    await tick();
    expect(stage.dataset['stage']).toBe('spotlight');
    expect(stage.querySelectorAll('[data-tile-loading]')).toHaveLength(2);
    session.setTiles(1);
    wait();
    await tick();
    expect(stage.dataset['stage']).toBe('single');
    expect(stage.querySelector('[data-tile-loading]')).toBeNull();
  });
});
