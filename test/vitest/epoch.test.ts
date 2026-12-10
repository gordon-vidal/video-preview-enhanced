import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EpochTracker } from '../../media/engine/index';
import type { EpochMark } from '../../media/engine/epoch';
import type { TimerClock } from '../../media/engine/types';

/** The engine clock seam, on the global timers that vi.useFakeTimers() replaces. */
const clock: TimerClock = {
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (id) => {
    clearTimeout(id as ReturnType<typeof setTimeout>);
  },
};

let tracker: EpochTracker;

beforeEach(() => {
  vi.useFakeTimers();
  tracker = new EpochTracker({ clock });
});
afterEach(() => {
  tracker.dispose();
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

describe('EpochTracker', () => {
  it('begins a request in a new presentation and ends the previous one with its timers', () => {
    const late = vi.fn();
    const first = tracker.beginRequest();
    first.lifetime.timeout(late, 100);
    expect([tracker.presentation, first.gen, first.current]).toEqual([1, 1, true]);

    const second = tracker.beginRequest();
    expect(first.lifetime.ended).toBe(true);
    expect(first.current).toBe(false);
    expect(second.id).toBe(first.id + 1);
    vi.advanceTimersByTime(100);
    expect(late).not.toHaveBeenCalled();
  });

  it('keeps the request across a loop wrap but no longer calls it current', () => {
    const request = tracker.beginRequest();
    tracker.nextPresentation();
    expect(tracker.request).toBe(request);
    expect(request.lifetime.ended).toBe(false);
    expect(request.current).toBe(false);
    expect(tracker.isPresentation(request.gen + 1)).toBe(true);
  });

  it('retires a decoder when a newer one of its kind is made or the presentation moves on', () => {
    const video = tracker.nextDecoder('video');
    const audio = tracker.nextDecoder('audio');
    tracker.nextDecoder('video');
    expect(tracker.decoderLive(video)).toBe(false);
    expect(tracker.decoderLive(audio)).toBe(true);
    tracker.nextPresentation();
    expect(tracker.decoderLive(audio)).toBe(false);
  });

  it('lets a mark lapse with the next presentation', () => {
    tracker.mark('landing');
    expect(tracker.marked('landing')).toBe(true);
    expect(tracker.marked('local')).toBe(false);
    tracker.nextPresentation();
    expect(tracker.marked('landing')).toBe(false);
  });

  it('numbers each side channel on its own', () => {
    expect([tracker.sequence('fill'), tracker.sequence('fill'), tracker.sequence('sharp')]).toEqual([1, 2, 1]);
  });

  it('rejects an unknown key', () => {
    expect(() => tracker.mark('remote' as EpochMark)).toThrow(RangeError);
  });

  it('replaces a pending named timer and fires it once', () => {
    const slot = tracker.timer('fill');
    const stale = vi.fn();
    const fresh = vi.fn();
    slot.start(stale, 50);
    slot.start(fresh, 50);
    expect(slot.pending).toBe(true);
    vi.advanceTimersByTime(50);
    expect(stale).not.toHaveBeenCalled();
    expect(fresh).toHaveBeenCalledOnce();
    expect(slot.pending).toBe(false);
    expect(tracker.timer('fill')).toBe(slot);
  });

  it('ends every timer on dispose and moves the presentation on so late replies drop', () => {
    const request = tracker.beginRequest();
    const fired = vi.fn();
    tracker.timeout(fired, 10);
    tracker.timer('sharp').start(fired, 10);
    request.lifetime.timeout(fired, 10);
    expect(vi.getTimerCount()).toBe(3);

    tracker.dispose();
    expect(tracker.disposed).toBe(true);
    expect(tracker.isPresentation(request.gen)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    vi.runAllTimers();
    expect(fired).not.toHaveBeenCalled();
  });
});
