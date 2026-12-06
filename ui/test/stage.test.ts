import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import type { SessionCommand } from '../src/lib/session';
import StageHarness from './fixtures/StageHarness.svelte';
import { fakeSession, type FakeOptions } from './fixtures/fakeSession';
import { fakeSurfaces, type FakeSurfaces } from './fixtures/fakeSurfaces';
import { bindPlayerKeys, type KeyRouting } from './fixtures/keyRouting';

const IDS = ['clip-0', 'clip-1', 'clip-2', 'clip-3'];

async function mountStage(options: FakeOptions, surfaces: FakeSurfaces = fakeSurfaces(IDS)) {
  const session = fakeSession(options);
  const screen = await render(StageHarness, { session, surfaces });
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
    session.transportState.value = { ...session.transportState.value, loading: [] };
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
    session.transportState.value = { ...session.transportState.value, loading: [] };
    await tick();
    expect(slotOf(stage, 'clip-0').firstElementChild).toBe(third);
  });

  it('sizes the canvas by the picture mode', async () => {
    const { session, surfaces } = await mountStage({ tiles: 1 });
    const fit = () => getComputedStyle(surfaces.canvasOf('clip-0')!).objectFit;
    expect(fit()).toBe('contain');
    const modes = [['fill', 'cover'], ['stretch', 'fill'], ['actual', 'none'], ['fit', 'contain']] as const;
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
      session.layoutState.value = { ...session.layoutState.value, dock, heroRatio: 0.7 };
      await tick();
      const hero = box('clip-0');
      const thumb = box('clip-1');
      const total = stage.getBoundingClientRect()[axis];
      expect(hero[axis] / total).toBeCloseTo(0.7, 1);
      if (axis === 'height') expect(first ? hero.top < thumb.top : hero.top > thumb.top).toBe(true);
      else expect(first ? hero.left < thumb.left : hero.left > thumb.left).toBe(true);
    }

    session.layoutState.value = { ...session.layoutState.value, dock: 'left', heroRatio: 0.5 };
    await tick();
    expect(box('clip-0').width / stage.getBoundingClientRect().width).toBeCloseTo(0.5, 1);
    session.layoutState.value = { ...session.layoutState.value, dock: 'top', heroRatio: 5 };
    await tick();
    expect(box('clip-0').height / stage.getBoundingClientRect().height).toBeCloseTo(0.9, 1);
  });

  it('spans the Spotlight hero across all strip thumbnails even with 10 clips', async () => {
    const { session, stage } = await mountStage({ tiles: 10, maxVideos: 16, layout: 'grid' });
    session.execute({ type: 'toggleEnlarge', clipId: 'clip-0' });
    session.layoutState.value = { ...session.layoutState.value, dock: 'top' };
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
    expect(session.commands).toEqual<SessionCommand[]>([{ type: 'step', frames: 1 }, { type: 'step', frames: -1 }]);
  });

  it('does not step on the wheel while playing', async () => {
    const { session, stage } = await mountStage({ tiles: 1 });
    session.transportState.value = { ...session.transportState.value, playing: true };
    await tick();
    wheel(stage, 40);
    wheel(stage, -40);
    expect(session.commands).toEqual([]);
  });

  it('does not step on a pinch or Ctrl / Cmd + wheel while paused', async () => {
    const { session, stage } = await mountStage({ tiles: 1 });
    wheel(stage, 40, { ctrlKey: true });
    wheel(stage, -40, { metaKey: true });
    expect(session.commands).toEqual([]);
  });
});

describe('Split Wipe divider', () => {
  let keys: KeyRouting;
  beforeEach(() => { keys = bindPlayerKeys(); });
  afterEach(() => keys.dispose());

  const pointer = (el: HTMLElement, stage: HTMLElement, type: string, fraction: number, pointerId = 1): void => {
    const box = stage.getBoundingClientRect();
    el.dispatchEvent(new PointerEvent(type, {
      clientX: box.left + box.width * fraction, clientY: box.top + box.height / 2,
      button: 0, pointerId, pointerType: 'mouse', isPrimary: pointerId === 1, bubbles: true, cancelable: true,
    }));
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
    expect(el.getBoundingClientRect().left + el.getBoundingClientRect().width / 2)
      .toBeCloseTo(stage.getBoundingClientRect().left + stage.getBoundingClientRect().width * 0.75, 0);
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
  it('labels each tile with its letter, name, clock and sound', async () => {
    const { screen, stage } = await mountStage({ tiles: 3, layout: 'grid' });
    const pill = stage.querySelector<HTMLElement>('[data-tile-pill="clip-0"]')!;
    expect(pill.textContent).toContain('A');
    expect(pill.textContent).toContain('clip-0.mp4');
    await expect.element(screen.getByRole('img', { name: 'A sets the clock' })).toBeInTheDocument();
    await expect.element(screen.getByRole('img', { name: 'Sound from A' })).toBeInTheDocument();
    expect(stage.querySelector('[data-tile-pill="clip-1"] [role="img"]')).toBeNull();
    const card = getComputedStyle(pill.querySelector('.vpe-card')!);
    expect(card.fontSize).toBe('11px');
    expect(card.boxShadow).not.toBe('none');
  });

  it('sends exact commands from its buttons and never lets their clicks or wheels reach the stage', async () => {
    const { session, screen } = await mountStage({ tiles: 3, layout: 'grid' });
    session.layoutState.value = {
      ...session.layoutState.value,
      tiles: session.layoutState.value.tiles.map((t) => (t.clipId === 'clip-1' ? { ...t, offset: { unit: 'frames', value: -2 } } : t)),
    };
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
