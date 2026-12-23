import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BURST_WINDOW_MS, createBurst, leftoverTabs } from '../../src/ts/burst';
import type { Burst, BurstPanel, BurstTab, LeftoverTab } from '../../src/ts/burst';

interface Uri {
  n: string;
}
type Panel = BurstPanel & { id?: string };
type Tab = BurstTab & { id?: string };
type B = Burst<Uri, Panel, Tab>;

const WINDOW = 400;

function setup(onBurst: (b: B) => Promise<boolean> | boolean | void = () => undefined, max = 4) {
  const bursts: B[] = [];
  let limit = max;
  const burst = createBurst<Uri, Panel, Tab>({
    windowMs: WINDOW,
    max: () => limit,
    onBurst: (b) => {
      bursts.push(b);
      return onBurst(b);
    },
  });
  const add = (n: string, source?: { panel?: Panel; tab?: Tab; changed?: boolean }) =>
    burst.add(`file:///v/${n}.mp4`, { n }, source);
  const names = (b: B | undefined) => b?.items.map((i) => i.uri.n);
  return {
    burst,
    bursts,
    add,
    names,
    setMax: (n: number) => {
      limit = n;
    },
  };
}

const col = (viewColumn: number): Tab => ({ group: { viewColumn } });

describe('createBurst', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the measured default window', () => {
    expect(BURST_WINDOW_MS).toBe(120);
  });

  it('uses the default window and real timers when none are given', async () => {
    const onBurst = vi.fn();
    const b = createBurst({ max: () => 4, onBurst });
    b.add('a', 'a');
    b.add('b', 'b');
    await vi.advanceTimersByTimeAsync(BURST_WINDOW_MS - 1);
    expect(onBurst).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onBurst).toHaveBeenCalledTimes(1);
  });

  it('arms and clears the timer it is given', () => {
    const armed: Array<[number, () => void]> = [];
    const cleared: unknown[] = [];
    const onBurst = vi.fn();
    const b = createBurst({
      max: () => 4,
      onBurst,
      setTimer: (fn, ms) => armed.push([ms, fn]) as unknown as ReturnType<typeof setTimeout>,
      clearTimer: (handle) => cleared.push(handle),
    });
    b.add('a', 'a');
    b.add('b', 'b');
    expect(armed.map(([ms]) => ms)).toEqual([BURST_WINDOW_MS, BURST_WINDOW_MS]);
    expect(cleared).toEqual([1]);
    armed[1]?.[1]();
    expect(onBurst).toHaveBeenCalledTimes(1);
  });

  it('ignores one video alone and videos further apart than the window', async () => {
    const { add, bursts } = setup();
    add('a');
    await vi.advanceTimersByTimeAsync(1000);
    add('a');
    await vi.advanceTimersByTimeAsync(1000);
    add('b');
    await vi.advanceTimersByTimeAsync(1000);
    expect(bursts).toHaveLength(0);
  });

  it('collects opens within the window of the one before into one burst', async () => {
    const { add, bursts, names } = setup();
    add('a');
    await vi.advanceTimersByTimeAsync(100);
    add('b');
    await vi.advanceTimersByTimeAsync(WINDOW - 1);
    expect(bursts).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(names(bursts[0])).toEqual(['a', 'b']);

    for (const n of ['a', 'b', 'c', 'd']) {
      add(n);
      await vi.advanceTimersByTimeAsync(300);
    }
    await vi.advanceTimersByTimeAsync(100);
    expect(names(bursts[1])).toEqual(['a', 'b', 'c', 'd']);
  });

  it('merges repeat reports of one file and keeps its panels and tabs', async () => {
    const { add, bursts } = setup();
    const p1: Panel = { id: 'p' };
    const t1: Tab = { id: 't' };
    add('a', { panel: p1 });
    await vi.advanceTimersByTimeAsync(300);
    add('a', { tab: t1 });
    add('a', { tab: t1, panel: p1 });
    add('b');
    await vi.advanceTimersByTimeAsync(WINDOW);
    expect(bursts[0]?.items).toHaveLength(2);
    expect([bursts[0]?.items[0]?.panels, bursts[0]?.items[0]?.tabs]).toEqual([[p1], [t1]]);
  });

  it('does not extend the window for a repeat report', async () => {
    const { add, bursts } = setup();
    add('a');
    add('b');
    await vi.advanceTimersByTimeAsync(300);
    add('a');
    await vi.advanceTimersByTimeAsync(100);
    expect(bursts).toHaveLength(1);
  });

  it('treats the same file twice as one video', async () => {
    const { add, bursts } = setup();
    add('a');
    add('a');
    await vi.advanceTimersByTimeAsync(WINDOW);
    expect(bursts).toHaveLength(0);
  });

  it('opens at most max() videos, at least two, and leaves the rest', async () => {
    const { add, bursts, setMax } = setup();
    setMax(3);
    for (const n of ['a', 'b', 'c', 'd', 'e']) add(n);
    await vi.advanceTimersByTimeAsync(WINDOW);
    expect(bursts[0]?.items).toHaveLength(3);
    expect(bursts[0]?.extra.map((i) => i.uri.n)).toEqual(['d', 'e']);
    setMax(0);
    for (const n of ['a', 'b', 'c']) add(n);
    await vi.advanceTimersByTimeAsync(WINDOW);
    expect(bursts[1]?.items).toHaveLength(2);
  });

  it('cancel drops the pending burst and releases waiters', async () => {
    const { add, bursts, burst } = setup();
    add('a');
    add('b');
    expect(burst.waiting).toBe(2);
    const held = burst.wait('file:///v/a.mp4');
    burst.cancel();
    expect(burst.waiting).toBe(0);
    await expect(held).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(WINDOW);
    expect(bursts).toHaveLength(0);
    burst.cancel();
  });

  it('holds a player only while another video is pending or its burst is opening', async () => {
    let release: (taken: boolean) => void = () => undefined;
    const { add, burst } = setup(
      () =>
        new Promise<boolean>((done) => {
          release = done;
        }),
    );
    add('a');
    expect(burst.wait('file:///v/a.mp4')).toBe(false);
    add('b');
    const a = burst.wait('file:///v/a.mp4');
    expect(a).toBeInstanceOf(Promise);
    expect(burst.wait('file:///v/z.mp4')).toBe(false);
    await vi.advanceTimersByTimeAsync(WINDOW);
    const b = burst.wait('file:///v/b.mp4');
    expect(b).toBeInstanceOf(Promise);
    release(true);
    await expect(a).resolves.toBe(true);
    await expect(b).resolves.toBe(true);
    expect(burst.wait('file:///v/a.mp4')).toBe(false);
  });

  it('tells waiters the burst was not taken when onBurst declines or throws', async () => {
    for (const result of [
      () => false,
      () => undefined,
      () => {
        throw new Error('boom');
      },
      () => Promise.reject(new Error('x')),
    ]) {
      const { add, burst } = setup(result);
      add('a');
      add('b');
      const held = burst.wait('file:///v/a.mp4');
      await vi.advanceTimersByTimeAsync(WINDOW);
      await expect(held).resolves.toBe(false);
    }
  });

  it('releases videos past the maximum as not taken', async () => {
    const { add, burst, setMax } = setup(() => true);
    setMax(2);
    for (const n of ['a', 'b', 'c']) add(n);
    const c = burst.wait('file:///v/c.mp4');
    const a = burst.wait('file:///v/a.mp4');
    await vi.advanceTimersByTimeAsync(WINDOW);
    await expect(c).resolves.toBe(false);
    await expect(a).resolves.toBe(true);
  });

  it('releases a video past the maximum while the burst is still opening', async () => {
    const { add, burst, setMax } = setup(() => new Promise<boolean>(() => {}));
    setMax(2);
    for (const n of ['a', 'b', 'c']) add(n);
    const c = burst.wait('file:///v/c.mp4');
    await vi.advanceTimersByTimeAsync(WINDOW);
    await expect(c).resolves.toBe(false);
    expect(burst.wait('file:///v/a.mp4')).toBeInstanceOf(Promise);
    burst.cancel();
  });

  it.each([
    [1, true],
    [1, false],
    [5, true],
    [5, false],
  ])('keeps report order: %i opened, preview change first %s', async (count, changedFirst) => {
    const { add, bursts, names } = setup(undefined, 6);
    const opened = Array.from({ length: count }, (_, i) => `new-${i}`);
    if (changedFirst) {
      add('preview', { changed: true, tab: col(1) });
      await vi.advanceTimersByTimeAsync(WINDOW - 1);
    }
    for (const n of opened) add(n, { tab: col(1) });
    if (!changedFirst) {
      await vi.advanceTimersByTimeAsync(WINDOW - 1);
      add('preview', { changed: true, tab: col(1) });
    }
    await vi.advanceTimersByTimeAsync(WINDOW);
    expect(names(bursts[0])).toEqual(changedFirst ? ['preview', ...opened] : [...opened, 'preview']);
  });

  it('counts a preview change of the same group toward max, and none of another group', async () => {
    const { add, bursts, names } = setup(undefined, 2);
    add('preview', { changed: true, tab: col(1) });
    add('a', { tab: col(1) });
    add('b', { tab: col(1) });
    await vi.advanceTimersByTimeAsync(WINDOW);
    expect(names(bursts[0])).toEqual(['preview', 'a']);
    expect(bursts[0]?.extra.map((i) => i.uri.n)).toEqual(['b']);
    add('elsewhere', { changed: true, tab: col(2) });
    add('a', { tab: col(1) });
    add('b', { tab: col(1) });
    await vi.advanceTimersByTimeAsync(WINDOW);
    expect(names(bursts[1])).toEqual(['a', 'b']);
    expect(bursts[1]?.extra).toEqual([]);
  });

  it('never opens Compare from preview changes alone', async () => {
    const { add, bursts, burst } = setup();
    add('a', { changed: true, tab: col(1) });
    add('b', { changed: true, tab: col(1) });
    const held = burst.wait('file:///v/a.mp4');
    await vi.advanceTimersByTimeAsync(WINDOW);
    expect(bursts).toHaveLength(0);
    await expect(held).resolves.toBe(false);
  });

  it('joins preview changes in the opened video’s group and drops those in other groups', async () => {
    const { add, bursts, burst, names } = setup();
    add('a', { tab: col(1) });
    add('b', { changed: true, tab: col(1) });
    add('c', { changed: true, panel: { viewColumn: 2 } });
    add('d', { changed: true });
    const c = burst.wait('file:///v/c.mp4');
    await vi.advanceTimersByTimeAsync(WINDOW);
    expect(names(bursts[0])).toEqual(['a', 'b', 'd']);
    expect(bursts[0]?.viewColumn).toBe(1);
    await expect(c).resolves.toBe(false);
  });

  it('takes the column from the first item when the opened video has none', async () => {
    const { add, bursts } = setup();
    add('a');
    add('b', { tab: col(3) });
    await vi.advanceTimersByTimeAsync(WINDOW);
    expect(bursts[0]?.viewColumn).toBeUndefined();
    const second = setup();
    second.add('a', { changed: true, tab: col(2) });
    second.add('b');
    await vi.advanceTimersByTimeAsync(WINDOW);
    expect(second.bursts[0]?.viewColumn).toBe(2);
  });

  it('turns a preview change into an open when the file is reported opened too', async () => {
    const { add, bursts, names } = setup();
    const t1 = col(1);
    add('a', { changed: true, tab: t1 });
    add('a', { tab: col(1) });
    add('b', { changed: true, tab: col(1) });
    await vi.advanceTimersByTimeAsync(WINDOW);
    expect(names(bursts[0])).toEqual(['a', 'b']);
    expect(bursts[0]?.items[0]?.changed).toBe(false);
  });

  it('leaves a reused tab in its own group when the same file opens in another group', async () => {
    const { add, bursts } = setup();
    const t1 = col(1);
    const t2 = col(2);
    add('a', { changed: true, tab: t1 });
    add('a', { tab: t2 });
    add('b', { tab: col(2) });
    await vi.advanceTimersByTimeAsync(WINDOW);
    expect(bursts[0]?.items[0]?.tabs).toEqual([t2]);
    expect(bursts[0]?.items[0]?.changed).toBe(false);

    const again = setup();
    const opened = col(1);
    again.add('a', { tab: opened });
    again.add('a', { changed: true, tab: col(2) });
    again.add('b', { tab: col(1) });
    await vi.advanceTimersByTimeAsync(WINDOW);
    expect(again.bursts[0]?.items[0]?.tabs).toEqual([opened]);
    expect(again.bursts[0]?.items[0]?.changed).toBe(false);
  });

  it('adds a report for a file whose burst is opening to that entry', async () => {
    let release: (taken: boolean) => void = () => undefined;
    const { add, bursts, burst } = setup(
      () =>
        new Promise<boolean>((done) => {
          release = done;
        }),
    );
    add('a');
    add('b');
    await vi.advanceTimersByTimeAsync(WINDOW);
    const late: Tab = { id: 'late' };
    add('a', { tab: late });
    expect(burst.waiting).toBe(0);
    expect(bursts[0]?.items[0]?.tabs).toEqual([late]);
    release(true);
    await vi.advanceTimersByTimeAsync(WINDOW);
    expect(bursts).toHaveLength(1);
  });
});

describe('leftoverTabs', () => {
  const T = (uri: string, viewType: unknown = 'videoPreviewEnhanced.player'): LeftoverTab => ({
    input: { uri: { toString: () => uri }, viewType },
  });
  const a = T('file:///v/a.mp4');
  const b = T('file:///v/b.mp4');
  const z = T('file:///v/z.mp4');
  const txt = T('file:///v/a.mp4', 'default');
  const num = T('file:///v/a.mp4', 7);
  const other = T('file:///v/a.mp4');
  const groups = [
    { viewColumn: 1, tabs: [a, z, txt, num, { input: {} }, { input: null }, {}] },
    { viewColumn: 2, tabs: [other, b] },
    { tabs: null },
  ];

  it('finds players still showing the compared videos', () => {
    expect(leftoverTabs(groups, ['file:///v/a.mp4', 'file:///v/b.mp4'], undefined)).toEqual([a, other, b]);
  });

  it('limits the search to one editor group', () => {
    expect(leftoverTabs(groups, ['file:///v/a.mp4', 'file:///v/b.mp4'], 1)).toEqual([a]);
    expect(leftoverTabs([{ tabs: [a] }], ['file:///v/a.mp4'], 1)).toEqual([a]);
  });

  it('leaves other tabs and copes with no groups', () => {
    expect(leftoverTabs(groups, ['file:///v/q.mp4'], undefined)).toEqual([]);
    expect(leftoverTabs(undefined, ['x'], undefined)).toEqual([]);
    expect(leftoverTabs(null, [], 1)).toEqual([]);
  });
});
