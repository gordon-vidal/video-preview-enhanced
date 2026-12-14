import { computed, signal } from '@preact/signals-core';
import { tick } from 'svelte';
import { describe, expect, it } from 'vitest';
import { render } from 'vitest-browser-svelte';
import type { StepSizeControls, StepSizeValue } from '../src/lib/host';
import type { IPagePlatform, SessionCommand, WheelPolicy } from '../src/lib/session';
import { shownPicture } from '../src/lib/stageLayout';
import { bindTransport } from '../src/lib/transport';
import StageHarness from './fixtures/StageHarness.svelte';
import { clockAt, fakeSession, type FakeOptions } from './fixtures/fakeSession';
import { fakeSurfaces } from './fixtures/fakeSurfaces';

const IDS = ['clip-0', 'clip-1'];

function lentStep(size: StepSizeValue | null): StepSizeControls {
  return {
    state: signal<StepSizeValue | null>(size),
    mode: signal<'frame' | 'jump'>('frame'),
    ctrlJump: signal<'frame' | number>('frame'),
    set: () => {},
  };
}

/** A 480 x 400 stage around a 16:9 picture: in Fit the picture is 480 x 270 with 65 px bars above and below. */
async function mountWith(
  policy: WheelPolicy | undefined,
  options: FakeOptions & { playing?: boolean } = { tiles: 1 },
  size: StepSizeValue | null = null,
) {
  const session = fakeSession(options);
  const platform: Pick<IPagePlatform, 'reportTileSize'> & Partial<Pick<IPagePlatform, 'wheelPolicy'>> = {
    reportTileSize: () => {},
    ...(policy ? { wheelPolicy: policy } : {}),
  };
  const screen = await render(StageHarness, {
    session,
    surfaces: fakeSurfaces(IDS),
    platform,
    jump: { wheel: 'frame', wheelShift: 1 },
    stepSize: lentStep(size),
    width: 480,
    height: 400,
  });
  if (options.playing) {
    session.apply({ type: 'play' });
    await tick();
  }
  const stage = screen.container.querySelector<HTMLElement>('[data-stage]')!;
  const box = stage.getBoundingClientRect();
  const at = {
    picture: { clientX: box.left + 240, clientY: box.top + 200 },
    bar: { clientX: box.left + 240, clientY: box.top + 20 },
  };
  return { session, screen, stage, at };
}

/** Dispatches on the element under the point, as the browser does; returns whether the page claimed it. */
function wheel(point: { clientX: number; clientY: number }, init: WheelEventInit = {}, timeStamp?: number): boolean {
  const target = document.elementFromPoint(point.clientX, point.clientY)!;
  const event = new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true, ...point, ...init });
  if (timeStamp !== undefined) Object.defineProperty(event, 'timeStamp', { value: timeStamp });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

const steps = (frames: number): SessionCommand[] => [{ type: 'step', frames }];

describe('shownPicture', () => {
  const box = { left: 10, top: 20, width: 400, height: 400 };
  it('takes the bars off a fitted picture and leaves the other modes their box', () => {
    expect(shownPicture(box, 'fit', 64, 36)).toEqual({ left: 10, top: 107.5, width: 400, height: 225 });
    expect(shownPicture(box, 'fit', 36, 64)).toEqual({ left: 97.5, top: 20, width: 225, height: 400 });
    for (const mode of ['fill', 'stretch', 'actual'] as const) expect(shownPicture(box, mode, 64, 36)).toEqual(box);
    expect(shownPicture(box, 'fit', 0, 0)).toEqual(box);
  });
});

describe('the editor and browser wheel bindings', () => {
  it('both step through the same command the step buttons and keys send', async () => {
    for (const size of ['frame', 'frames5', 1] as const) {
      const sent: SessionCommand[] = [];
      const t = signal(clockAt(0));
      bindTransport({
        session: { execute: (c) => void sent.push(c) },
        clock: computed(() => t.value),
        stepSize: lentStep(size),
      }).step(1);
      for (const policy of ['editor', 'browser'] as const) {
        const { session, at, screen } = await mountWith(policy, { tiles: 1 }, size);
        expect(wheel(at.picture)).toBe(true);
        expect(session.commands, `${policy} at ${size}`).toEqual(sent);
        screen.unmount();
      }
    }
  });

  it('keeps the editor binding without a host policy: it steps over the bars too, zooms, skips and sets the volume', async () => {
    for (const policy of [undefined, 'editor'] as const) {
      const paused = await mountWith(policy);
      expect(wheel(paused.at.bar)).toBe(true);
      expect(wheel(paused.at.picture, { deltaY: -100, shiftKey: true })).toBe(true);
      expect(wheel(paused.at.picture, { ctrlKey: true })).toBe(true);
      expect(paused.session.commands.map((c) => c.type)).toEqual(['step', 'skip', 'setViewport', 'zoomBy']);
      paused.screen.unmount();
      const playing = await mountWith(policy, { tiles: 1, playing: true });
      expect(wheel(playing.at.picture)).toBe(true);
      expect(playing.session.commands.map((c) => c.type)).toEqual(['setVolume', 'showToast']);
      playing.screen.unmount();
    }
  });

  it('the browser binding steps only on the paused picture and leaves every other wheel to the browser', async () => {
    const { session, at, screen } = await mountWith('browser');
    expect(wheel(at.bar), 'letterbox bar').toBe(false);
    for (const mods of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }] as const) {
      expect(wheel(at.picture, mods), JSON.stringify(mods)).toBe(false);
    }
    expect(session.commands).toEqual([]);
    expect(wheel(at.picture, { deltaY: -100 })).toBe(true);
    expect(session.commands).toEqual(steps(-1));
    screen.unmount();
  });

  it('the browser binding leaves the wheel to the browser while playing and on an empty stage', async () => {
    const playing = await mountWith('browser', { tiles: 1, playing: true });
    expect(wheel(playing.at.picture), 'playing').toBe(false);
    expect(playing.session.commands).toEqual([]);
    playing.screen.unmount();

    const empty = await mountWith('browser', { tiles: 0 });
    expect(wheel(empty.at.picture), 'empty stage').toBe(false);
    expect(empty.session.commands).toEqual([]);
    empty.screen.unmount();
  });

  it('leaves a scrollable panel over the picture to the browser', async () => {
    const { session, stage, at } = await mountWith('browser');
    const panel = document.createElement('div');
    panel.dataset['vpePanel'] = '';
    panel.style.cssText = 'position:absolute;inset:0;z-index:50';
    stage.append(panel);
    expect(wheel(at.picture)).toBe(false);
    expect(session.commands).toEqual([]);
    panel.remove();
  });

  it('ignores a trackpad drift and a sideways swipe, steps once per deliberate notch and never moves focus', async () => {
    const { session, at, screen } = await mountWith('browser');
    const outside = document.createElement('button');
    document.body.append(outside);
    outside.focus();
    const pad = (deltaY: number, deltaX = 0): boolean =>
      wheel(at.picture, { deltaY, deltaX, deltaMode: WheelEvent.DOM_DELTA_PIXEL });
    for (let i = 0; i < 6; i++) pad(3);
    expect(session.commands, 'a resting drift of a few px').toEqual([]);
    for (let i = 0; i < 6; i++) expect(pad(4, 30), 'a sideways swipe').toBe(false);
    expect(session.commands).toEqual([]);
    for (let i = 0; i < 4; i++) pad(12);
    expect(session.commands, 'a deliberate scroll of 48 px').toEqual(steps(1));
    pad(-30);
    pad(30);
    expect(session.commands, 'a reversal starts over').toEqual(steps(1));
    wheel(at.picture, { deltaY: 3, deltaMode: WheelEvent.DOM_DELTA_LINE });
    wheel(at.picture, { deltaY: -3, deltaMode: WheelEvent.DOM_DELTA_LINE });
    expect(session.commands, 'a line-mode notch is one step').toEqual([...steps(1), ...steps(1), ...steps(-1)]);
    expect(document.activeElement).toBe(outside);
    outside.remove();
    screen.unmount();
  });

  it('starts a new gesture after a pause instead of adding to the last one', async () => {
    const { session, at, screen } = await mountWith('browser');
    wheel(at.picture, { deltaY: 30 }, 1000);
    wheel(at.picture, { deltaY: 30 }, 1260);
    expect(session.commands).toEqual([]);
    wheel(at.picture, { deltaY: 30 }, 1280);
    expect(session.commands).toEqual(steps(1));
    screen.unmount();
  });

  it('drops a half-made gesture with the stage: a remount starts from zero and the old stage sends nothing', async () => {
    for (const policy of ['editor', 'browser'] as const) {
      const first = await mountWith(policy);
      wheel(first.at.picture, { deltaY: 30 });
      const sent = first.session.commands.length;
      first.screen.unmount();
      expect(wheel(first.at.picture), policy).toBe(false);
      expect(first.session.commands, policy).toHaveLength(sent);
      const second = await mountWith(policy);
      wheel(second.at.picture, { deltaY: 30 });
      expect(second.session.commands, policy).toEqual(policy === 'editor' ? steps(1) : []);
      second.screen.unmount();
    }
  });
});
