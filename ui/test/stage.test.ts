import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import type { IPagePlatform, SessionCommand, TileSizeReport } from '../src/lib/session';
import StageHarness from './fixtures/StageHarness.svelte';
import { fakeSession, type FakeOptions } from './fixtures/fakeSession';
import { fakeSurfaces, type FakeSurfaces } from './fixtures/fakeSurfaces';
import { bindPlayerKeys, type KeyRouting } from './fixtures/keyRouting';

const IDS = ['clip-0', 'clip-1', 'clip-2', 'clip-3'];

async function mountStage(
  options: FakeOptions, surfaces: FakeSurfaces = fakeSurfaces(IDS), platform?: Pick<IPagePlatform, 'reportTileSize'>,
) {
  const session = fakeSession(options);
  const screen = await render(StageHarness, { session, surfaces, ...(platform ? { platform } : {}) });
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
    await press('Confirm remove clip-2.mp4 from Compare');
    expect(session.commands).toEqual<SessionCommand[]>([
      { type: 'nudgeOffset', clipId: 'clip-1', direction: -1 },
      { type: 'nudgeOffset', clipId: 'clip-1', direction: 1 },
      { type: 'resetOffset', clipId: 'clip-1' },
      { type: 'toggleEnlarge', clipId: 'clip-1' },
      { type: 'setRemoveConfirm', clipId: 'clip-2' },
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
  beforeEach(() => { keys = bindPlayerKeys(); });
  afterEach(() => keys.dispose());

  async function spotlight(dock: 'top' | 'bottom' | 'left' | 'right') {
    const mounted = await mountStage({ tiles: 3, layout: 'grid' });
    mounted.session.execute({ type: 'toggleEnlarge', clipId: 'clip-0' });
    mounted.session.layoutState.value = { ...mounted.session.layoutState.value, dock, heroRatio: 0.7 };
    mounted.session.commands.length = 0;
    await tick();
    const divider = mounted.screen.getByRole('separator', { name: 'Spotlight size' });
    return { ...mounted, divider, el: divider.element() as HTMLElement };
  }

  const at = (el: HTMLElement, stage: HTMLElement, type: string, fx: number, fy: number, pointerId = 1): void => {
    const box = stage.getBoundingClientRect();
    el.dispatchEvent(new PointerEvent(type, {
      clientX: box.left + box.width * fx, clientY: box.top + box.height * fy,
      button: 0, pointerId, pointerType: 'mouse', isPrimary: pointerId === 1, bubbles: true, cancelable: true,
    }));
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

    session.layoutState.value = { ...session.layoutState.value, dock: 'right' };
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
  ] as const)('moves on the %s dock from the keyboard and keeps the keys from the player', async (dock, typed, expected) => {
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
  });

  it('steps from the session ratio and clamps to 10–90 %', async () => {
    const { session, el } = await spotlight('top');
    el.focus();
    await userEvent.keyboard('{ArrowDown}{ArrowDown}');
    expect(heroRatios(session.commands)).toEqual([71, 72]);
    session.layoutState.value = { ...session.layoutState.value, heroRatio: 0.9 };
    await tick();
    await userEvent.keyboard('{Shift>}{ArrowDown}{/Shift}');
    expect(heroRatios(session.commands).at(-1)).toBe(90);
  });
});

describe('Compare tile double-click and remove confirmation', () => {
  const dbl = (el: Element) => userEvent.dblClick(el);
  const slot = (stage: HTMLElement, id: string) => stage.querySelector<HTMLElement>(`[data-tile="${id}"] [data-canvas-slot]`)!;

  it('double-clicking a Grid tile only spotlights it: the clicks never play or pause', async () => {
    const { session, stage } = await mountStage({ tiles: 3, layout: 'grid' });
    await dbl(slot(stage, 'clip-1'));
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(session.commands).toEqual<SessionCommand[]>([{ type: 'toggleEnlarge', clipId: 'clip-1' }]);
    await tick();
    expect(stage.dataset['stage']).toBe('spotlight');
  });

  it('a slower 330 ms Grid double-click still only spotlights without toggling play', async () => {
    const { session, stage } = await mountStage({ tiles: 3, layout: 'grid' });
    const target = slot(stage, 'clip-1');
    target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
    await new Promise((resolve) => setTimeout(resolve, 330));
    target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 2 }));
    target.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, detail: 2 }));
    await new Promise((resolve) => setTimeout(resolve, 550));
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
      { type: 'closePanel' }, { type: 'toggleEnlarge', clipId: 'clip-2' },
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
    await dbl(stage.querySelector<HTMLElement>('[data-tile-pill="clip-0"]')!);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(session.commands).toEqual([]);
  });

  it('disarms the confirmation when the pointer leaves the armed tile', async () => {
    const { session, stage } = await mountStage({ tiles: 3, layout: 'grid' });
    session.execute({ type: 'setRemoveConfirm', clipId: 'clip-1' });
    session.commands.length = 0;
    await tick();
    const leave = (id: string) => stage.querySelector(`[data-tile="${id}"]`)!
      .dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse' }));
    leave('clip-2');
    expect(session.commands).toEqual([]);
    leave('clip-1');
    expect(session.commands).toEqual<SessionCommand[]>([{ type: 'setRemoveConfirm', clipId: null }]);
    await tick();
    expect(stage.querySelector('[data-remove-confirm]')).toBeNull();
  });

  it('asks once before removing with more than two tiles, and the confirmation removes', async () => {
    const { session, screen } = await mountStage({ tiles: 3, layout: 'grid' });
    await screen.getByRole('button', { name: 'Remove B from compare' }).click();
    expect(session.commands).toEqual<SessionCommand[]>([{ type: 'setRemoveConfirm', clipId: 'clip-1' }]);
    const confirm = screen.getByRole('button', { name: 'Confirm remove clip-1.mp4 from Compare' });
    await expect.element(confirm).toBeVisible();
    await expect.element(confirm).toHaveTextContent('Remove?');
    await expect.element(confirm).toHaveAttribute('title', 'Click again to remove');
    expect(screen.getByRole('button', { name: 'Remove A from compare' }).query()).not.toBeNull();
    await confirm.click();
    expect(session.commands.at(-1)).toEqual({ type: 'removeClip', clipId: 'clip-1' });
  });

  it('shows the confirmation whenever the session arms it, and removes at once with two tiles', async () => {
    const armed = await mountStage({ tiles: 3, layout: 'grid' });
    armed.session.execute({ type: 'setRemoveConfirm', clipId: 'clip-2' });
    await tick();
    await expect.element(armed.screen.getByRole('button', { name: 'Confirm remove clip-2.mp4 from Compare' })).toBeVisible();
    armed.screen.unmount();

    const { session, screen } = await mountStage({ tiles: 2, layout: 'grid' });
    await screen.getByRole('button', { name: 'Remove B from compare' }).click();
    expect(session.commands).toEqual<SessionCommand[]>([{ type: 'removeClip', clipId: 'clip-1' }]);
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
    return { platform, reports, stop: () => { if (timer !== null) clearTimeout(timer); } };
  }

  it('settles a resize while playback keeps ticking the clock', async () => {
    const fake = debouncedPlatform();
    const { session, screen } = await mountStage({ tiles: 2, layout: 'grid' }, fakeSurfaces(IDS), fake.platform);
    try {
      await vi.waitFor(() => expect(fake.reports.length).toBeGreaterThan(0));
      fake.reports.length = 0;
      session.transportState.value = { ...session.transportState.value, playing: true };
      (screen.getByTestId('stage-box').element() as HTMLElement).style.width = '400px';
      const started = performance.now();
      while (performance.now() - started < 700 && !fake.reports.length) {
        const t = session.transportState.value;
        session.transportState.value = { ...t, frame: t.frame + 1, time: t.time + 1 / 24 };
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      expect(session.transportState.value.playing).toBe(true);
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
    const { session } = await mountStage({ tiles: 1 }, surfaces, { reportTileSize: (read) => { calls.push(read); } });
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
