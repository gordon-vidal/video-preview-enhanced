import { signal } from '@preact/signals-core';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { DesktopInputAdapter } from '../../media/ui/DesktopInputAdapter';
import type { PlaybackClockSnapshot } from '../src/lib/clock';
import { unpreviewed } from '../src/lib/stageKind';
import { clockAt, fakeSession, type FakeOptions } from './fixtures/fakeSession';
import SeekBarHarness from './fixtures/SeekBarHarness.svelte';
import { bindPlayerKeys } from './fixtures/keyRouting';

async function mount(snapshot: PlaybackClockSnapshot = clockAt(2.5), options: FakeOptions = {}) {
  const session = fakeSession(options);
  const clock = signal(snapshot);
  const screen = await render(SeekBarHarness, { session, clock });
  const seek = screen.getByRole('slider', { name: 'Seek' }).element() as HTMLElement;
  const box = seek.getBoundingClientRect();
  const pointer = (type: string, fraction: number, pointerId = 1): void => {
    seek.dispatchEvent(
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
  return { session, clock, screen, seek, pointer };
}

const seconds = (command: unknown): number =>
  command && typeof command === 'object' && 'seconds' in command ? Number(command.seconds) : Number.NaN;

describe('SeekBar bounds', () => {
  it('previews the frame the session will land on (rounded, like TransportCoordinator)', async () => {
    const { session, seek, pointer } = await mount();
    pointer('pointerdown', 0.503);
    await tick();
    const asked = seconds(session.commands.at(-1));
    expect(Number(seek.getAttribute('aria-valuenow'))).toBe(Math.round(asked * 24));
  });

  it('falls back to a seconds range when the frame count is unknown', async () => {
    const { session, seek, pointer } = await mount(clockAt(2.5, { frames: 0, frame: 0 }));
    expect(seek.getAttribute('aria-disabled')).toBeNull();
    expect(seek.getAttribute('aria-valuemax')).toBe('10');
    expect(seek.getAttribute('aria-valuenow')).toBe('2.5');
    pointer('pointerdown', 0.5);
    expect(seconds(session.commands.at(-1))).toBeCloseTo(5, 3);
  });

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['0', 0],
  ])('cannot be sought when duration and frames are %s', async (_, value) => {
    const { session, seek, pointer } = await mount(
      clockAt(Number.NaN, { duration: value, frames: value, frame: Number.NaN }),
    );
    expect(seek.getAttribute('aria-disabled')).toBe('true');
    expect(seek.getAttribute('aria-valuenow')).toBe('0');
    expect(seek.getAttribute('aria-valuemax')).toBe('0');
    expect(seek.getAttribute('aria-valuetext')).toBe('0:00.00 of 0:00.00');
    pointer('pointerdown', 0.5);
    seek.focus();
    await userEvent.keyboard('{ArrowRight}{End}');
    expect(session.commands).toEqual([]);
  });

  it('derives the duration from frames and fps when the duration is not finite', async () => {
    const { session, pointer } = await mount(clockAt(1, { duration: Number.POSITIVE_INFINITY }));
    pointer('pointerdown', 0.5);
    expect(seconds(session.commands.at(-1))).toBeCloseTo(5, 3);
  });
});

describe('SeekBar pointers', () => {
  it('ignores a second pointer while the first one scrubs', async () => {
    const { session, seek, pointer } = await mount();
    pointer('pointerdown', 0.5, 1);
    pointer('pointerdown', 0.9, 2);
    pointer('pointermove', 0.9, 2);
    pointer('pointerup', 0.9, 2);
    pointer('pointercancel', 0.9, 2);
    pointer('lostpointercapture', 0.9, 2);
    await tick();
    expect(seek.hasAttribute('data-scrubbing')).toBe(true);
    expect(session.commands.filter((c) => c.type === 'seekTime')).toHaveLength(1);
    expect(seek.getAttribute('aria-valuenow')).toBe('120');
    pointer('pointerup', 0.5, 1);
    await tick();
    expect(seek.hasAttribute('data-scrubbing')).toBe(false);
  });

  it('clamps an off-track move and ends the scrub on an off-track release', async () => {
    const { session, seek, pointer } = await mount();
    pointer('pointerdown', 0.5);
    pointer('pointermove', 1.5);
    pointer('pointerup', 1.5);
    expect(seconds(session.commands.at(-1))).toBeCloseTo(10, 3);
    await tick();
    expect(seek.hasAttribute('data-scrubbing')).toBe(false);
    expect(seek.getAttribute('aria-valuenow')).toBe('60');
  });
});

describe('SeekBar scrub: one seek per animation frame', () => {
  const asked = (session: { readonly commands: readonly unknown[] }): number[] =>
    session.commands.map((c) => Math.round(seconds(c) * 1000) / 1000);

  async function mountFramed(snapshot = clockAt(2.5), options: FakeOptions = {}) {
    const mounted = await mount(snapshot, options);
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    return mounted;
  }

  afterEach(() => {
    const left = vi.isFakeTimers() ? vi.getTimerCount() : 0;
    vi.useRealTimers();
    expect(left, 'an animation frame outlived the test').toBe(0);
  });

  it('seeks at once on the press, then only to the latest place of each frame', async () => {
    const { session, pointer } = await mountFramed();
    pointer('pointerdown', 0.1);
    expect(asked(session)).toEqual([1]);
    for (const f of [0.2, 0.3, 0.4]) pointer('pointermove', f);
    expect(asked(session), 'the moves wait for the frame').toEqual([1]);
    vi.advanceTimersToNextFrame();
    expect(asked(session)).toEqual([1, 4]);
    for (const f of [0.5, 0.6]) pointer('pointermove', f);
    vi.advanceTimersToNextFrame();
    expect(asked(session)).toEqual([1, 4, 6]);
    pointer('pointerup', 0.6);
    expect(asked(session), 'the release repeats no seek already made').toEqual([1, 4, 6]);
  });

  it('moves the thumb on every move, before the frame that seeks', async () => {
    const { screen, seek, pointer } = await mountFramed();
    const thumb = screen.container.querySelector('[data-seek-thumb]')!;
    pointer('pointerdown', 0.1);
    for (const [f, frame] of [
      [0.25, '60'],
      [0.5, '120'],
      [0.75, '180'],
    ] as const) {
      pointer('pointermove', f);
      await tick();
      expect([thumb.getAttribute('cx'), seek.getAttribute('aria-valuenow')]).toEqual([`${f * 100}%`, frame]);
    }
    pointer('pointerup', 0.75);
  });

  it.each([
    ['at the last move', 0.8, 8],
    ['past the last move', 0.9, 9],
  ])('seeks to the release place before its frame, released %s', async (_, up, want) => {
    const { session, seek, pointer } = await mountFramed();
    pointer('pointerdown', 0.1);
    pointer('pointermove', 0.8);
    pointer('pointerup', up);
    expect(asked(session)).toEqual([1, want]);
    expect(vi.getTimerCount(), 'the pending frame is cancelled').toBe(0);
    await tick();
    expect(seek.hasAttribute('data-scrubbing')).toBe(false);
  });

  it('keeps the last place when the capture is lost without a release', async () => {
    const { session, pointer } = await mountFramed();
    pointer('pointerdown', 0.1);
    pointer('pointermove', 0.8);
    pointer('lostpointercapture', 0);
    expect(asked(session)).toEqual([1, 8]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('drops the seek still waiting for its frame on pointercancel', async () => {
    const { session, seek, pointer } = await mountFramed();
    pointer('pointerdown', 0.1);
    pointer('pointermove', 0.8);
    expect(vi.getTimerCount()).toBe(1);
    pointer('pointercancel', 0);
    expect(vi.getTimerCount()).toBe(0);
    await tick();
    expect(seek.hasAttribute('data-scrubbing')).toBe(false);
    expect(asked(session)).toEqual([1]);
  });

  it('cancels the pending frame when the bar unmounts mid-scrub', async () => {
    const { session, screen, pointer } = await mountFramed();
    pointer('pointerdown', 0.1);
    pointer('pointermove', 0.8);
    expect(vi.getTimerCount()).toBe(1);
    await screen.unmount();
    expect(vi.getTimerCount()).toBe(0);
    pointer('pointermove', 0.9);
    pointer('pointerup', 0.9);
    expect(asked(session)).toEqual([1]);
  });

  it('measures the track once per hover, press, move and release', async () => {
    const { seek, pointer } = await mountFramed();
    const measure = vi.spyOn(seek, 'getBoundingClientRect');
    const reads = (type: string, fraction: number): number => {
      measure.mockClear();
      pointer(type, fraction);
      return measure.mock.calls.length;
    };
    expect({
      hover: reads('pointermove', 0.2),
      press: reads('pointerdown', 0.3),
      move: reads('pointermove', 0.4),
      release: reads('pointerup', 0.5),
    }).toEqual({ hover: 1, press: 1, move: 1, release: 1 });
  });

  it('measures the track once per event of an A–B pin drag', async () => {
    const mark = (time: number) => ({ frame: time * 24, time });
    const { session, screen, seek } = await mountFramed(clockAt(5), {
      ab: { a: mark(2.5), b: mark(7.5), isRange: true, endTarget: 180 },
    });
    const pin = screen.container.querySelector<HTMLElement>('[data-seek-pin="a"]')!;
    const box = seek.getBoundingClientRect();
    const measure = vi.spyOn(seek, 'getBoundingClientRect');
    const reads = ['pointerdown', 'pointermove', 'pointerup'].map((type) => {
      measure.mockClear();
      const at = { clientX: box.left + box.width * 0.4, button: 0, pointerId: 7, bubbles: true, cancelable: true };
      pin.dispatchEvent(new PointerEvent(type, at));
      return measure.mock.calls.length;
    });
    expect(reads).toEqual([1, 1, 1]);
    expect(session.commands).toEqual([{ type: 'setAbMark', end: 'a', frame: 96 }]);
  });
});

describe('SeekBar loading cue', () => {
  const cue = (seek: HTMLElement) => seek.querySelector('[data-seek-activity]');
  const wait = (session: ReturnType<typeof fakeSession>, clipIds: string[], previewed: string[] = []): void => {
    session.handlePlaybackEvent({ type: 'waiting', clipIds, previewed });
    session.flushTimers();
  };

  it('shows while a seek loads and clears when it lands', async () => {
    const { session, seek } = await mount();
    expect([seek.hasAttribute('data-seek-loading'), cue(seek)]).toEqual([false, null]);
    wait(session, ['clip-0']);
    await tick();
    expect(seek.hasAttribute('data-seek-loading')).toBe(true);
    expect(cue(seek)?.getAttribute('cx'), 'the cue sits on the thumb').toBe('25%');
    wait(session, []);
    await tick();
    expect([seek.hasAttribute('data-seek-loading'), cue(seek)]).toEqual([false, null]);
  });

  it('stays while a quick preview hides the central ring', async () => {
    const { session, seek } = await mount();
    wait(session, ['clip-0'], ['clip-0']);
    await tick();
    expect(unpreviewed(session.transport.peek()), 'no central ring').toEqual([]);
    expect(seek.hasAttribute('data-seek-loading')).toBe(true);
    expect(cue(seek)).not.toBeNull();
    wait(session, []);
    await tick();
    expect(seek.hasAttribute('data-seek-loading')).toBe(false);
  });

  it('leaves the bar usable: it takes no pointer and moves with the scrub', async () => {
    const { session, seek, pointer } = await mount(clockAt(2.5), { loading: true });
    expect(getComputedStyle(cue(seek)!).pointerEvents).toBe('none');
    pointer('pointerdown', 0.5);
    await tick();
    expect(cue(seek)!.getAttribute('cx')).toBe('50%');
    expect(seconds(session.commands.at(-1))).toBeCloseTo(5, 3);
    pointer('pointerup', 0.5);
  });

  it('pulses, and stands still with reduced motion', async () => {
    const { seek } = await mount(clockAt(2.5), { loading: true });
    expect(getComputedStyle(cue(seek)!).animationName).toBe('pulse');
    const reduce = (value: string) =>
      cdp().send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] });
    await reduce('reduce');
    try {
      expect(getComputedStyle(cue(seek)!).animationName).toBe('none');
      expect(Number(getComputedStyle(cue(seek)!).opacity), 'still visible').toBeGreaterThan(0);
    } finally {
      await reduce('');
    }
  });
});

describe('SeekBar A–B marks', () => {
  const mark = (time: number) => ({ frame: Math.round(time * 24), time });
  const xOf = (el: Element | null): string | null => el?.getAttribute('x') ?? null;

  it('draws an A-only pin', async () => {
    const { screen } = await mount(clockAt(2.5), { ab: { a: mark(2.5), b: null, isRange: false, endTarget: null } });
    expect(xOf(screen.container.querySelector('[data-seek-a]'))).toBe('25%');
    expect(screen.container.querySelector('[data-seek-b]')).toBeNull();
    expect(screen.container.querySelector('[data-seek-ab]')).toBeNull();
  });

  it('draws a B-only pin', async () => {
    const { screen } = await mount(clockAt(2.5), { ab: { a: null, b: mark(7.5), isRange: false, endTarget: null } });
    expect(screen.container.querySelector('[data-seek-a]')).toBeNull();
    expect(xOf(screen.container.querySelector('[data-seek-b]'))).toBe('75%');
  });

  it('draws both pins on the same spot when A equals B', async () => {
    const { screen } = await mount(clockAt(2.5), { ab: { a: mark(5), b: mark(5), isRange: false, endTarget: null } });
    expect(xOf(screen.container.querySelector('[data-seek-a]'))).toBe('50%');
    expect(xOf(screen.container.querySelector('[data-seek-b]'))).toBe('50%');
  });

  it('shades the range between A and B', async () => {
    const { screen } = await mount(clockAt(2.5), { ab: { a: mark(2.5), b: mark(5), isRange: true, endTarget: null } });
    const range = screen.container.querySelector('[data-seek-ab]');
    expect([range?.getAttribute('x'), range?.getAttribute('width')]).toEqual(['25%', '25%']);
  });
});

describe('SeekBar draggable A–B pins', () => {
  const mark = (time: number) => ({ frame: Math.round(time * 24), time });
  const ab = { a: mark(2.5), b: mark(7.5), isRange: true, endTarget: 180 };

  function pinEvent(pin: HTMLElement, seek: HTMLElement, type: string, fraction: number): void {
    const box = seek.getBoundingClientRect();
    pin.dispatchEvent(
      new PointerEvent(type, {
        clientX: box.left + box.width * fraction,
        clientY: box.top,
        button: 0,
        pointerId: 7,
        pointerType: 'mouse',
        isPrimary: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  }

  it('drags the A pin without seeking and commits the frame under the pointer on release', async () => {
    const { session, screen, seek } = await mount(clockAt(5), { ab });
    const pin = screen.container.querySelector<HTMLElement>('[data-seek-pin="a"]')!;
    expect(pin.textContent?.trim()).toBe('A');
    pinEvent(pin, seek, 'pointerdown', 0.25);
    pinEvent(pin, seek, 'pointermove', 0.4);
    await tick();
    expect(pin.hasAttribute('data-dragging')).toBe(true);
    expect(pin.style.left).toBe('40%');
    expect(screen.container.querySelector('[data-seek-a]')?.getAttribute('x')).toBe('40%');
    expect(session.commands).toEqual([]);
    pinEvent(pin, seek, 'pointerup', 0.4);
    await tick();
    expect(session.commands).toEqual([{ type: 'setAbMark', end: 'a', frame: 96 }]);
    expect(seek.hasAttribute('data-scrubbing')).toBe(false);
  });

  it('puts the pin back on Escape or pointercancel without committing', async () => {
    const { session, screen, seek } = await mount(clockAt(5), { ab });
    const pin = screen.container.querySelector<HTMLElement>('[data-seek-pin="b"]')!;
    pinEvent(pin, seek, 'pointerdown', 0.75);
    pinEvent(pin, seek, 'pointermove', 0.9);
    await tick();
    expect(pin.style.left).toBe('90%');
    pin.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await tick();
    expect(pin.style.left).toBe('75%');
    pinEvent(pin, seek, 'pointerdown', 0.75);
    pinEvent(pin, seek, 'pointermove', 0.6);
    pinEvent(pin, seek, 'pointercancel', 0.6);
    await tick();
    expect(pin.style.left).toBe('75%');
    pinEvent(pin, seek, 'pointerup', 0.6);
    expect(session.commands).toEqual([]);
  });

  it('ends a pin drag cleanly when the bar unmounts mid-drag', async () => {
    const { session, screen, seek } = await mount(clockAt(5), { ab });
    const pin = screen.container.querySelector<HTMLElement>('[data-seek-pin="a"]')!;
    pinEvent(pin, seek, 'pointerdown', 0.25);
    pinEvent(pin, seek, 'pointermove', 0.3);
    await screen.unmount();
    pinEvent(pin, seek, 'pointerup', 0.3);
    expect(session.commands).toEqual([]);
  });

  it('has no pins without marks', async () => {
    const { screen } = await mount();
    expect(screen.container.querySelector('[data-seek-pin]')).toBeNull();
  });
});

describe('SeekBar buffered bar and preview', () => {
  it('draws the buffered range visibly apart from the empty track', async () => {
    const { screen } = await mount(clockAt(2.5, { bufferedEnd: 5 }));
    const [track, buffered] = [...screen.container.querySelectorAll('svg rect')];
    expect(buffered?.getAttribute('width')).toBe('50%');
    const a = getComputedStyle(track!);
    const b = getComputedStyle(buffered!);
    expect(`${b.fill} ${b.opacity}`).not.toBe(`${a.fill} ${a.opacity}`);
  });

  it('paints a real canvas thumbnail at the hovered time and hides it while scrubbing', async () => {
    const session = fakeSession();
    const clock = signal(clockAt(2.5));
    const painted: number[] = [];
    const preview = (canvas: HTMLCanvasElement, at: number, shown: (frame: number) => void): boolean => {
      painted.push(at);
      shown(Math.round(at * 24));
      return canvas.getContext('2d') !== null;
    };
    const screen = await render(SeekBarHarness, { session, clock, preview, above: 300 });
    const seek = screen.getByRole('slider', { name: 'Seek' }).element() as HTMLElement;
    const box = seek.getBoundingClientRect();
    const send = (type: string, fraction: number): void => {
      seek.dispatchEvent(
        new PointerEvent(type, {
          clientX: box.left + box.width * fraction,
          clientY: box.top + 8,
          button: 0,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    };
    send('pointermove', 0.5);
    await tick();
    const canvas = screen.container.querySelector<HTMLCanvasElement>('[data-seek-thumbnail]')!;
    expect(canvas).not.toBeNull();
    expect(canvas.hasAttribute('data-painted')).toBe(true);
    expect(canvas.dataset['frame'], 'the frame the painted picture is').toBe('120');
    expect(painted.at(-1)).toBeCloseTo(5, 3);
    expect(getComputedStyle(canvas).objectFit, 'a non-16:9 picture keeps its shape in the card').toBe('contain');
    send('pointermove', 0.75);
    await tick();
    expect(painted.at(-1)).toBeCloseTo(7.5, 3);
    send('pointerdown', 0.75);
    await tick();
    expect(screen.container.querySelector('[data-seek-thumbnail]')).toBeNull();
    send('pointerup', 0.75);
  });
  it('lets an engine paint later into the same canvas, and ends the preview once on pointer-out, a scrub and unmount', async () => {
    const session = fakeSession();
    const clock = signal(clockAt(2.5));
    const asked: [HTMLCanvasElement, number, (frame: number) => void][] = [];
    const left: boolean[] = [];
    // Like ClipSurfaces over the engine: it accepts now and paints once the frame is decoded.
    const preview = (canvas: HTMLCanvasElement, at: number, shown: (frame: number) => void): boolean => {
      asked.push([canvas, at, shown]);
      return true;
    };
    const leavePreview = (immediate: boolean): void => {
      left.push(immediate);
    };
    const screen = await render(SeekBarHarness, { session, clock, preview, leavePreview, above: 300 });
    const seek = screen.getByRole('slider', { name: 'Seek' }).element() as HTMLElement;
    const box = seek.getBoundingClientRect();
    const send = (type: string, fraction: number): void => {
      seek.dispatchEvent(
        new PointerEvent(type, {
          clientX: box.left + box.width * fraction,
          clientY: box.top + 8,
          button: 0,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    };
    send('pointermove', 0.2);
    await tick();
    send('pointermove', 0.4);
    await tick();
    expect(asked).toHaveLength(2);
    expect(asked[0]![0]).toBe(asked[1]![0]);
    expect(left, 'a hover move keeps the preview').toEqual([]);
    const canvas = asked[1]![0];
    // The engine's own fallback sizes the canvas inline; the card's size wins.
    canvas.style.width = '160px';
    canvas.style.height = '90px';
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = 'rgb(255, 0, 0)';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const card = screen.container.querySelector<HTMLElement>('[data-seek-thumb-card]')!.getBoundingClientRect();
    expect(canvas.getBoundingClientRect().width).toBeCloseTo(card.width - 2, 0);
    expect([...ctx.getImageData(10, 10, 1, 1).data]).toEqual([255, 0, 0, 255]);

    seek.dispatchEvent(new PointerEvent('pointerleave', { pointerId: 1, pointerType: 'mouse' }));
    await tick();
    expect(screen.container.querySelector('[data-seek-thumbnail]')).toBeNull();
    expect(left).toEqual([false]);

    send('pointermove', 0.5);
    await tick();
    send('pointerdown', 0.5);
    await tick();
    expect(left, 'a scrub hides the preview').toEqual([false, false]);
    send('pointerup', 0.5);
    send('pointermove', 0.6);
    await tick();
    screen.unmount();
    expect(left, 'unmount ends the open preview').toEqual([false, false, false]);
  });
});

describe('SeekBar hover preview: pending until a picture of the latest place is painted', () => {
  it("stays pending (dimmed) until the latest ask's picture lands; an earlier ask's picture never counts", async () => {
    const session = fakeSession();
    const clock = signal(clockAt(2.5));
    const asked: ((frame: number) => void)[] = [];
    const preview = (_canvas: HTMLCanvasElement, _at: number, shown: (frame: number) => void): boolean => {
      asked.push(shown);
      return true;
    };
    const left: boolean[] = [];
    const leavePreview = (immediate: boolean): void => {
      left.push(immediate);
    };
    const screen = await render(SeekBarHarness, { session, clock, preview, leavePreview, above: 300 });
    const seek = screen.getByRole('slider', { name: 'Seek' }).element() as HTMLElement;
    const box = seek.getBoundingClientRect();
    for (const f of [0.2, 0.4]) {
      const at = { clientX: box.left + box.width * f, clientY: box.top + 8, pointerId: 1, pointerType: 'mouse' };
      seek.dispatchEvent(new PointerEvent('pointermove', { ...at, bubbles: true }));
      await tick();
    }
    const canvas = screen.container.querySelector<HTMLCanvasElement>('[data-seek-thumbnail]')!;
    expect(canvas.hasAttribute('data-pending'), 'asked, nothing painted yet').toBe(true);
    expect(getComputedStyle(canvas).opacity, 'a pending preview is dimmed').not.toBe('1');
    asked[0]!(48);
    await tick();
    expect(canvas.hasAttribute('data-painted'), "the earlier hover's picture never counts as this one").toBe(false);
    asked[1]!(96);
    await tick();
    expect(canvas.hasAttribute('data-painted')).toBe(true);
    expect(canvas.dataset['frame']).toBe('96');
    asked.length = 0;
    seek.dispatchEvent(
      new PointerEvent('pointermove', {
        clientX: box.left + box.width * 0.6,
        clientY: box.top + 8,
        pointerId: 1,
        pointerType: 'mouse',
        bubbles: true,
      }),
    );
    await tick();
    screen.unmount();
    asked[0]!(144);
    expect(left, 'unmounted mid-ask: the preview ends once, and its late picture lands nowhere').toEqual([false]);
  });
});

describe('SeekBar hover preview across a clip replacement', () => {
  it('gives the new clip a blank canvas of its own; a late picture of the old one never shows or counts', async () => {
    const session = fakeSession();
    const clock = signal(clockAt(2.5));
    const asks: { clip: string; canvas: HTMLCanvasElement; shown: (frame: number) => void }[] = [];
    const events: string[] = [];
    const painterOf = (clip: string) => (canvas: HTMLCanvasElement, _at: number, shown: (frame: number) => void) => {
      asks.push({ clip, canvas, shown });
      events.push(`ask ${clip}`);
      return true;
    };
    const red = (canvas: HTMLCanvasElement): void => {
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = 'rgb(255, 0, 0)';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    };
    const leavePreview = (): void => {
      events.push('leave');
    };
    const screen = await render(SeekBarHarness, { session, clock, preview: painterOf('A'), leavePreview, above: 300 });
    const seek = screen.getByRole('slider', { name: 'Seek' }).element() as HTMLElement;
    const box = seek.getBoundingClientRect();
    seek.dispatchEvent(
      new PointerEvent('pointermove', {
        clientX: box.left + box.width * 0.75,
        clientY: box.top + 8,
        pointerId: 1,
        pointerType: 'mouse',
        bubbles: true,
      }),
    );
    await tick();
    red(asks[0]!.canvas);
    asks[0]!.shown(180);
    await tick();
    expect(asks[0]!.canvas.dataset['frame']).toBe('180');

    await screen.rerender({ preview: painterOf('B') });
    await tick();
    expect(events, 'the old preview ends before the new clip is asked').toEqual(['ask A', 'leave', 'ask B']);
    const canvas = screen.container.querySelector<HTMLCanvasElement>('[data-seek-thumbnail]')!;
    expect(canvas, 'a canvas of its own for the new clip').toBe(asks[1]!.canvas);
    expect(asks[0]!.canvas.isConnected, "the old clip's canvas is gone").toBe(false);
    red(asks[0]!.canvas);
    asks[0]!.shown(180);
    await tick();
    expect([...canvas.getContext('2d')!.getImageData(10, 10, 1, 1).data], 'a late picture of A never shows').toEqual([
      0, 0, 0, 0,
    ]);
    expect(canvas.hasAttribute('data-pending')).toBe(true);
    expect(canvas.hasAttribute('data-painted'), "nor counts as B's").toBe(false);
    asks[1]!.shown(180);
    await tick();
    expect(canvas.hasAttribute('data-painted')).toBe(true);
  });
});

describe('SeekBar hover preview size and label', () => {
  beforeEach(async () => {
    await page.viewport(1400, 700);
  });
  afterEach(async () => {
    await page.viewport(1024, 768);
  });

  const frames = async (): Promise<void> => {
    for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(r));
    await tick();
  };

  /** Paints like the engine's adapter: a 320 x 180 red picture fitted into the canvas as it is, never resizing it. */
  async function redPainter() {
    const src = new OffscreenCanvas(320, 180);
    const sctx = src.getContext('2d')!;
    sctx.fillStyle = 'rgb(255, 0, 0)';
    sctx.fillRect(0, 0, 320, 180);
    const bmp = await createImageBitmap(src);
    return (canvas: HTMLCanvasElement): boolean => {
      const ctx = canvas.getContext('2d');
      if (!ctx) return false;
      const k = Math.min(canvas.width / 320, canvas.height / 180);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bmp, (canvas.width - 320 * k) / 2, (canvas.height - 180 * k) / 2, 320 * k, 180 * k);
      return true;
    };
  }

  async function hoverAt(
    props: { width?: number; above?: number; chapters?: { start: number; title?: string }[] },
    fraction = 0.5,
  ) {
    const session = fakeSession();
    const clock = signal(clockAt(2.5));
    const preview = await redPainter();
    const screen = await render(SeekBarHarness, { session, clock, preview, ...props });
    const seek = screen.getByRole('slider', { name: 'Seek' }).element() as HTMLElement;
    const box = seek.getBoundingClientRect();
    seek.dispatchEvent(
      new PointerEvent('pointermove', {
        clientX: box.left + box.width * fraction,
        clientY: box.top + 8,
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
        bubbles: true,
      }),
    );
    await frames();
    const q = (sel: string) => screen.container.querySelector<HTMLElement>(sel);
    return { screen, seek, q, preview: q('[data-seek-preview]')!, label: q('[data-seek-preview-label]')! };
  }

  function expectInside(inner: DOMRect, outer: { left: number; right: number; top?: number }): void {
    expect(inner.left).toBeGreaterThanOrEqual(outer.left - 0.5);
    expect(inner.right).toBeLessThanOrEqual(outer.right + 0.5);
    if (outer.top !== undefined) expect(inner.top).toBeGreaterThanOrEqual(outer.top - 0.5);
  }

  it('names the hovered frame once, beside the time, and never over the picture', async () => {
    const { q, preview, label } = await hoverAt({ above: 300 });
    expect(label.textContent?.trim()).toBe('0:05.00 · f120');
    expect(q('[data-seek-thumb-card]')!.textContent?.trim(), 'nothing drawn over the thumbnail').toBe('');
    expect(preview.textContent?.match(/120/g), 'the frame number appears once').toHaveLength(1);
  });

  it('shows a 228 x 128 picture on a 456 x 256 canvas that keeps its size and pixels after painting, a move and a resize', async () => {
    const { q, seek, screen } = await hoverAt({ width: 600, above: 300 });
    const canvas = q('[data-seek-thumbnail]') as HTMLCanvasElement;
    const r = canvas.getBoundingClientRect();
    expect([r.width, r.height]).toEqual([228, 128]);
    const ctx = canvas.getContext('2d')!;
    const after = (why: string): void => {
      expect(q('[data-seek-thumbnail]'), `${why}: the same canvas`).toBe(canvas);
      expect([canvas.width, canvas.height], `${why}: 2 device px per CSS px`).toEqual([456, 256]);
      expect([...ctx.getImageData(228, 128, 1, 1).data], `${why}: the painted picture`).toEqual([255, 0, 0, 255]);
    };
    after('painted');
    const box = seek.getBoundingClientRect();
    seek.dispatchEvent(
      new PointerEvent('pointermove', {
        clientX: box.left + box.width * 0.6,
        clientY: box.top + 8,
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
        bubbles: true,
      }),
    );
    await frames();
    after('moved');
    screen.container.querySelector<HTMLElement>('.vpe-theme-vscode-dark')!.style.width = '500px';
    await frames();
    after('resized');
  });

  it.each([0, 0.5, 1])('stays inside a 160 px pane, 16:9, at %s of the bar', async (fraction) => {
    const { q, seek, preview } = await hoverAt({ width: 160, above: 300 }, fraction);
    const track = seek.getBoundingClientRect();
    const r = q('[data-seek-thumb-card]')!.getBoundingClientRect();
    expect(r.width).toBeLessThan(track.width);
    expect(r.width / r.height).toBeCloseTo(228 / 128, 1);
    expectInside(preview.getBoundingClientRect(), { left: track.left, right: track.right });
  });

  it('shrinks in a short pane instead of leaving the top edge', async () => {
    const { q, preview } = await hoverAt({ width: 600, above: 130 });
    expect(q('[data-seek-thumb-card]')!.getBoundingClientRect().height).toBeLessThan(128);
    expect(preview.getBoundingClientRect().top).toBeGreaterThanOrEqual(0);
  });

  it('keeps only the time and frame in a 160 x 100 pane, fully on screen', async () => {
    await page.viewport(160, 100);
    const { q, preview, label } = await hoverAt({ width: 160, above: 60 }, 0.9);
    expect(q('[data-seek-thumb-card]'), 'no room for a picture').toBeNull();
    expect(label.textContent).toMatch(/· f\d+/);
    expectInside(preview.getBoundingClientRect(), { left: 0, right: 160, top: 0 });
  });

  it.each([40, 60, 80, 100, 130, 200])(
    'never leaves the top edge with %s px above the bar, with or without a chapter line',
    async (above) => {
      for (const chapters of [[], [{ start: 0, title: 'Opening titles' }]]) {
        const { preview, screen } = await hoverAt({ width: 600, above, chapters });
        expect(preview.getBoundingClientRect().top, `${chapters.length} chapter(s)`).toBeGreaterThanOrEqual(0);
        await screen.unmount();
      }
    },
  );

  it('refits an open preview and updates its hovered frame when the pane narrows under a still pointer', async () => {
    const { q, seek, preview, label, screen } = await hoverAt({ width: 1280, above: 300 }, 0.02);
    expect(q('[data-seek-thumb-card]')!.getBoundingClientRect().width).toBe(230);
    expect(label.textContent?.trim()).toBe('0:00.20 · f5');
    const pane = screen.container.querySelector<HTMLElement>('.vpe-theme-vscode-dark')!;
    pane.style.width = '160px';
    await frames();
    const track = seek.getBoundingClientRect();
    expect(track.width).toBe(120);
    expect(q('[data-seek-thumb-card]')!.getBoundingClientRect().width).toBeLessThan(track.width);
    expectInside(preview.getBoundingClientRect(), { left: track.left, right: track.right });
    expect(label.textContent?.trim()).toBe('0:02.06 · f50');
    seek.dispatchEvent(new PointerEvent('pointerleave', { pointerId: 1, pointerType: 'mouse' }));
    await tick();
    pane.style.width = '1280px';
    await frames();
    expect(q('[data-seek-preview]'), 'a resize after close does not reopen it').toBeNull();
  });

  it('removes its window resize listener when the preview hides on context menu open', async () => {
    const added: EventListenerOrEventListenerObject[] = [];
    const removed: EventListenerOrEventListenerObject[] = [];
    const origAdd = window.addEventListener.bind(window);
    const origRemove = window.removeEventListener.bind(window);
    const addSpy = vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, options) => {
      if (type === 'resize' && listener) added.push(listener);
      return origAdd(type, listener, options);
    });
    const removeSpy = vi.spyOn(window, 'removeEventListener').mockImplementation((type, listener, options) => {
      if (type === 'resize' && listener) removed.push(listener);
      return origRemove(type, listener, options);
    });
    try {
      await hoverAt({ width: 600, above: 300 }, 0.5);
      expect(added.length).toBe(1);
      const previewResizeListener = added[0]!;
      await page
        .getByRole('slider', { name: 'Seek' })
        .click({ button: 'right', position: { x: 300, y: 8 }, force: true });
      await expect.element(page.getByRole('menu', { name: 'Seek bar menu' })).toBeVisible();
      expect(removed).toContain(previewResizeListener);
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });
});

describe('SeekBar keyboard inside the player', () => {
  let adapter: DesktopInputAdapter;
  let dispatched: string[];
  let reachedDocument: string[];
  const onDocumentKey = (event: KeyboardEvent): void => {
    reachedDocument.push(event.key);
  };

  beforeEach(() => {
    dispatched = [];
    reachedDocument = [];
    document.addEventListener('keydown', onDocumentKey);
    adapter = new DesktopInputAdapter();
    adapter.bindKeyboard(document, {
      ownsKey: () => false,
      handleToolKey: () => false,
      dispatch: (command) => {
        dispatched.push(command.action);
        return true;
      },
      onUnhandledEscape: () => {},
    });
  });

  afterEach(() => {
    adapter.dispose();
    document.removeEventListener('keydown', onDocumentKey);
  });

  it('keeps Space and Enter on the focused slider but lets Shift+Arrow and Ctrl+Arrow reach global hotkeys', async () => {
    const { session, seek } = await mount();
    seek.focus();
    await userEvent.keyboard('{Space}{Enter}');
    expect(dispatched).toEqual([]);
    expect(reachedDocument).toEqual([]);
    expect(session.commands).toEqual([]);

    await userEvent.keyboard('{Shift>}{ArrowRight}{/Shift}');
    expect(dispatched).toContain('jump');
    expect(session.commands).toEqual([]);
  });
});

describe('SeekBar context menu', () => {
  const mark = (time: number) => ({ frame: Math.round(time * 24), time });
  const rightClick = async (fraction = 0.5): Promise<void> => {
    await expect.poll(() => getComputedStyle(document.body).pointerEvents).not.toBe('none');
    const seek = page.getByRole('slider', { name: 'Seek' });
    const width = seek.element().getBoundingClientRect().width;
    await seek.click({ button: 'right', position: { x: width * fraction, y: 8 }, force: true });
  };

  it('opens on a right-click, shows the current timestamp, and sets A and B at the current playback time', async () => {
    const { session } = await mount();
    await rightClick(0.5);
    const menu = page.getByRole('menu', { name: 'Seek bar menu' });
    await expect.element(menu).toBeVisible();
    await expect.element(menu.getByRole('menuitem', { name: 'Set A mark (0:02.50)' })).toBeVisible();
    await menu.getByRole('menuitem', { name: 'Set A mark (0:02.50)' }).click();
    expect(session.commands).toEqual([{ type: 'setAbMark', end: 'a' }]);
    await expect.element(menu).not.toBeInTheDocument();
    await rightClick(0.25);
    await page.getByRole('menuitem', { name: 'Set B mark (0:02.50)' }).click();
    expect(session.commands.at(-1)).toEqual({ type: 'setAbMark', end: 'b' });
  });

  it('offers Clear only while a mark exists', async () => {
    const { session } = await mount();
    await rightClick();
    await expect.element(page.getByRole('menuitem', { name: 'Clear A–B range' })).not.toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    session.apply({ type: 'setAbMark', end: 'a', frame: 48 });
    await tick();
    await rightClick();
    await page.getByRole('menuitem', { name: 'Clear A–B range' }).click();
    expect(session.commands).toEqual([{ type: 'clearAb' }]);
  });

  it('hides the hover preview while open, closes on Escape without the player hearing it', async () => {
    const keys = bindPlayerKeys();
    try {
      const { screen } = await mount(clockAt(2.5), { ab: { a: mark(2), b: null, isRange: false, endTarget: null } });
      await rightClick();
      await expect.element(page.getByRole('menu', { name: 'Seek bar menu' })).toBeVisible();
      expect(screen.container.querySelector('[data-seek-preview]')).toBeNull();
      await userEvent.keyboard('{ArrowDown}');
      await expect.element(page.getByRole('menuitem', { name: 'Set A mark (0:02.50)' })).toHaveFocus();
      await userEvent.keyboard('{Escape}');
      await expect.element(page.getByRole('menu', { name: 'Seek bar menu' })).not.toBeInTheDocument();
      expect(keys.dispatched).toEqual([]);
    } finally {
      keys.dispose();
    }
  });

  it('does nothing without a duration', async () => {
    await mount(clockAt(Number.NaN, { duration: 0, frames: 0, frame: Number.NaN }));
    await rightClick();
    await expect.element(page.getByRole('menu', { name: 'Seek bar menu' })).not.toBeInTheDocument();
  });

  it('keeps the right-click from the stage underneath', async () => {
    await mount();
    const outside = vi.fn();
    document.body.addEventListener('contextmenu', outside);
    try {
      await rightClick();
      expect(outside).not.toHaveBeenCalled();
    } finally {
      document.body.removeEventListener('contextmenu', outside);
    }
  });
});
