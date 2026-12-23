import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EpochTracker, PausedStills } from '../../media/engine/index';
import type {
  SharpFrame,
  StillChunk,
  StillDecoderCallbacks,
  StillDecoderConfig,
} from '../../media/engine/paused-stills';
import type { FrameLike, TimerClock } from '../../media/engine/types';

const FPS = 25;
const WAIT_MS = 150;
const clock: TimerClock = {
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (id) => {
    clearTimeout(id as ReturnType<typeof setTimeout>);
  },
};

class FakeFrame implements FrameLike {
  readonly timestamp: number;
  readonly format = 'I420';
  readonly codedWidth = 160;
  readonly codedHeight = 90;
  closes = 0;
  constructor(
    t: number,
    readonly displayWidth = 160,
    readonly displayHeight = 90,
  ) {
    this.timestamp = Math.round(t * 1e6);
  }
  clone(): FakeFrame {
    return new FakeFrame(this.timestamp / 1e6);
  }
  close(): void {
    this.closes++;
  }
}

class FakeDecoder {
  state = 'unconfigured';
  config: StillDecoderConfig | null = null;
  readonly chunks: object[] = [];
  decodeError: Error | null = null;
  constructor(readonly callbacks: StillDecoderCallbacks) {}
  configure(config: StillDecoderConfig): void {
    this.config = config;
    this.state = 'configured';
  }
  decode(chunk: object): void {
    if (this.decodeError) throw this.decodeError;
    this.chunks.push(chunk);
  }
  async flush(): Promise<void> {}
  close(): void {
    this.state = 'closed';
  }
  /** The picture at `t` comes out. */
  output(t: number): FakeFrame {
    const vf = new FakeFrame(t);
    this.callbacks.output(vf);
    return vf;
  }
}

let epochs: EpochTracker;

beforeEach(() => {
  vi.useFakeTimers();
  epochs = new EpochTracker({ clock });
});
afterEach(() => {
  epochs.dispose();
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

/** Paused on the lossy picture at 2 s of a 640x360 Live transcode. */
function setup() {
  const player = {
    streaming: true,
    lossy: true,
    settled: true,
    aboutToPlay: false,
    shown: { t: 2, gen: 1, count: 5 },
    gen: 1,
    target: null as number | null,
    linkRate: 0,
    presentError: null as Error | null,
    noDecoder: false,
    debug: false,
  };
  const config: StillDecoderConfig = { codec: 'avc1.640028', codedWidth: 640, codedHeight: 360 };
  const decoders: FakeDecoder[] = [];
  const events: string[] = [];
  const present = vi.fn((_vf: FrameLike, picture: { quality: string }) => {
    if (player.presentError) throw player.presentError;
    events.push(`present ${picture.quality}`);
  });
  const post = vi.fn();
  const log = vi.fn();
  const resized = vi.fn((vf: FrameLike, w: number, h: number) => new FakeFrame(vf.timestamp / 1e6, w, h));
  const stills = new PausedStills({
    epochs,
    stream: () => (player.streaming ? { config, lossy: player.lossy } : null),
    shown: () => player.shown,
    settled: () => player.settled,
    aboutToPlay: () => player.aboutToPlay,
    gen: () => player.gen,
    seekTarget: () => player.target,
    sinceSeekMs: () => 40,
    fps: () => FPS,
    frameAt: (t) => Math.round(t * FPS),
    createDecoder: (callbacks) => {
      if (player.noDecoder) throw new Error('no H.264');
      const decoder = new FakeDecoder(callbacks);
      decoders.push(decoder);
      return decoder;
    },
    createChunk: (init: StillChunk) => init,
    resized,
    present,
    onSharpShown: (t) => events.push(`thumbnail ${t}`),
    onPicture: ({ quality }) => events.push(`picture ${quality}`),
    thumbnail: (_vf, t) => (player.debug ? { t, luma: 'AA' } : null),
    post,
    linkRate: () => player.linkRate,
    wake: vi.fn(),
    now: () => Date.now(),
    rel: (t) => t,
    log,
  });
  const decoder = (): FakeDecoder => {
    const made = decoders.at(-1);
    if (!made) throw new Error('no decoder made');
    return made;
  };
  /** The sharp still of the picture on screen is asked for; its id. */
  const ask = (): number => {
    stills.schedule();
    vi.advanceTimersByTime(WAIT_MS);
    const { pending } = stills;
    if (!pending) throw new Error('nothing asked for');
    return pending.id;
  };
  const piece = (id: number, more: Partial<Extract<SharpFrame, { data: Uint8Array }>> = {}): void =>
    stills.onSharpFrame({ id, data: new Uint8Array([1, 2]), done: true, ...more });
  const quick = (t: number, gen = player.gen): void =>
    stills.onQuickFrame({ gen, t, w: 640, h: 360, data: new Uint8Array(4) });
  const seek = (t: number): void => {
    player.gen++;
    Object.assign(player, { target: t, settled: false });
  };
  return { player, stills, decoders, decoder, events, present, resized, post, log, ask, piece, quick, seek };
}

describe('PausedStills: the sharp still', () => {
  it('is asked for once the picture has rested, and only for the last one of a run', () => {
    const { player, stills, post } = setup();
    stills.schedule();
    vi.advanceTimersByTime(WAIT_MS - 1);
    player.shown = { t: 2.04, gen: 1, count: 6 };
    stills.schedule();
    vi.advanceTimersByTime(WAIT_MS - 1);
    expect([post.mock.calls.length, stills.sharpStats]).toEqual([0, undefined]);
    vi.advanceTimersByTime(1);
    expect(post.mock.calls).toEqual([[{ type: 'sharp', id: 1, t: 2.04 }]]);
    expect(stills.sharpStats).toMatchObject({ asked: 1 });
  });

  it.each([
    ['playing, hidden or no Live transcode', { streaming: false }],
    ['a stream that is already exact', { lossy: false }],
  ])('is not waited for: %s', (_, state) => {
    const { player, stills } = setup();
    Object.assign(player, state);
    stills.schedule();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is not asked for while the Compare is about to start by itself; staying paused, it is', () => {
    const { player, stills, post } = setup();
    player.aboutToPlay = true;
    stills.schedule();
    vi.advanceTimersByTime(4 * WAIT_MS);
    expect(post).not.toHaveBeenCalled();
    player.aboutToPlay = false;
    vi.advanceTimersByTime(WAIT_MS);
    expect(post).toHaveBeenCalledTimes(1);
    stills.dispose();
  });

  it('is not asked for when a seek began during the wait', () => {
    const { stills, post, seek } = setup();
    stills.schedule();
    seek(3);
    vi.advanceTimersByTime(WAIT_MS);
    expect([post.mock.calls.length, stills.pending]).toEqual([0, null]);
  });

  it('is put together from its parts and drawn over the picture it replaces', () => {
    const { stills, decoder, present, post, events, ask, piece } = setup();
    const id = ask();
    piece(id, { done: false });
    expect(post).toHaveBeenLastCalledWith({ type: 'sharpMore', id });
    piece(id);
    expect(decoder().chunks).toEqual([{ type: 'key', timestamp: 2e6, data: new Uint8Array([1, 2, 1, 2]) }]);
    const vf = decoder().output(2);
    const picture = { pts: 2, frame: 50, gen: 1, quality: 'sharp', replaces: 2, width: 160, height: 90 };
    expect(present.mock.calls).toEqual([[vf, picture]]);
    expect(events).toEqual(['present sharp', 'thumbnail 2', 'picture sharp']);
    expect([vf.closes, stills.pending]).toEqual([1, null]);
    expect(stills.sharpStats).toMatchObject({
      shown: 1,
      dropped: 0,
      last: { t: 2, frame: 50, bytes: 4, req: id, gen: 1 },
    });
  });

  it('an older result leaves the current request alone', () => {
    const { stills, decoder, present, ask, piece } = setup();
    piece(ask());
    const id = ask();
    piece(id - 1);
    expect(decoder().chunks).toHaveLength(1);
    piece(id);
    const older = decoder().output(2);
    expect([older.closes, stills.pending?.id, present.mock.calls.length]).toEqual([1, id, 0]);
    decoder().output(2);
    expect([stills.pending, present.mock.calls.length]).toEqual([null, 1]);
  });

  it('is dropped and its host told when the picture changes before it arrived', () => {
    const { player, stills, decoders, post, ask, piece } = setup();
    const id = ask();
    player.shown = { ...player.shown, count: 6 };
    piece(id);
    expect(post).toHaveBeenLastCalledWith({ type: 'sharpStop' });
    expect([decoders.length, stills.pending]).toEqual([0, null]);
    expect(stills.sharpStats).toMatchObject({ dropped: 1 });
  });

  it('leaves a thumbnail tagged with its request for the debug probe, and only for it', () => {
    const { player, stills, decoder, ask, piece } = setup();
    piece(ask());
    decoder().output(2);
    expect(stills.sharpThumb).toBeNull();
    player.debug = true;
    const id = ask();
    piece(id);
    decoder().output(2);
    expect(stills.sharpThumb).toEqual({ t: 2, luma: 'AA', req: id, gen: 1 });
  });

  it('is closed undrawn when a step began during its decode', () => {
    const { player, stills, decoder, present, ask, piece } = setup();
    piece(ask());
    player.settled = false;
    const vf = decoder().output(2);
    expect([vf.closes, present.mock.calls.length, stills.pending]).toEqual([1, 0, null]);
    expect(stills.sharpStats).toMatchObject({ shown: 0, dropped: 1 });
  });

  it('cancel stops the wait silently and tells the host only about a request', () => {
    const { stills, post, ask } = setup();
    stills.schedule();
    stills.cancel();
    expect([vi.getTimerCount(), post.mock.calls.length]).toEqual([0, 0]);
    ask();
    stills.cancel();
    stills.cancel();
    expect(post.mock.calls.map(([m]) => m.type)).toEqual(['sharp', 'sharpStop']);
  });

  it('counts a still the host could not make', () => {
    const { stills, log, ask } = setup();
    stills.onSharpFrame({ id: ask(), error: 'busy' });
    expect([stills.pending, stills.sharpStats?.failed]).toEqual([null, 1]);
    expect(log).toHaveBeenLastCalledWith('sharp frame: none (busy)');
  });

  it('the switch turns sharp stills off, quick ones stay', () => {
    const { stills, decoders, seek, quick } = setup();
    stills.sharpOff = true;
    stills.schedule();
    expect(vi.getTimerCount()).toBe(0);
    seek(4);
    quick(4);
    expect(decoders).toHaveLength(1);
  });
});

describe('PausedStills: the quick still', () => {
  it('is drawn at the size of the stream while its seek is on its way', () => {
    const { stills, decoder, present, resized, events, seek, quick } = setup();
    seek(4);
    quick(4);
    const vf = decoder().output(4);
    const big = resized.mock.results[0]?.value;
    const picture = { pts: 4, frame: 100, gen: 2, quality: 'quick', width: 640, height: 360 };
    expect(present.mock.calls).toEqual([[big, picture]]);
    expect([vf.closes, big?.closes]).toEqual([1, 1]);
    expect(events).toEqual(['present quick', 'picture quick']);
    expect(stills.quickStats).toMatchObject({
      got: 1,
      shown: 1,
      last: { t: 4, gen: 2, shownCount: 5, size: [160, 90] },
    });
  });

  it('is not even counted for an older seek, and dropped for another frame than the target', () => {
    const { stills, decoders, seek, quick } = setup();
    seek(4);
    quick(4, 1);
    expect(stills.quickStats).toBeUndefined();
    quick(1.5);
    expect(stills.quickStats).toMatchObject({ got: 1, dropped: 1 });
    expect(decoders).toHaveLength(0);
  });

  it('is closed undrawn when the seek landed or another began during its decode', () => {
    const { player, stills, decoder, present, seek, quick } = setup();
    seek(4);
    quick(4);
    player.target = null;
    const landed = decoder().output(4);
    seek(5);
    quick(5);
    seek(5);
    const overtaken = decoder().output(5);
    expect([landed.closes, overtaken.closes, present.mock.calls.length]).toEqual([1, 1, 0]);
    expect(stills.quickStats).toMatchObject({ got: 2, shown: 0, dropped: 2 });
  });

  it('a failed draw closes both frames and is counted', () => {
    const { player, stills, decoder, resized, seek, quick } = setup();
    seek(4);
    quick(4);
    player.presentError = new Error('context lost');
    const vf = decoder().output(4);
    expect([vf.closes, resized.mock.results[0]?.value.closes]).toEqual([1, 1]);
    expect(stills.quickStats).toMatchObject({ shown: 0, failed: 1 });
  });
});

describe('PausedStills: its decoder', () => {
  it('is raised to the level of a still larger than the playing picture, and kept for smaller ones', () => {
    const { decoders, ask, piece } = setup();
    piece(ask(), { w: 3840, h: 2160, level: 0x33 });
    piece(ask(), { w: 1920, h: 1080, level: 0x28 });
    expect(decoders.map((d) => d.config)).toEqual([{ codec: 'avc1.640033', codedWidth: 3840, codedHeight: 2160 }]);
    piece(ask(), { w: 7680, h: 4320, level: 0x3d });
    expect(decoders.map((d) => [d.state, d.config?.codec])).toEqual([
      ['closed', 'avc1.640033'],
      ['configured', 'avc1.64003d'],
    ]);
  });

  it('is made again after an error', () => {
    const { decoders, decoder, log, ask, piece } = setup();
    piece(ask());
    decoder().callbacks.error(new Error('bad data'));
    expect(log).toHaveBeenLastCalledWith('sharp frame decoder: bad data');
    piece(ask());
    expect(decoders).toHaveLength(2);
  });

  it('without one the still fails and no further sharp one is asked for', () => {
    const { player, stills, ask, piece } = setup();
    player.noDecoder = true;
    piece(ask());
    expect([stills.pending, stills.sharpOff, stills.sharpStats?.failed]).toEqual([null, true, 1]);
    stills.schedule();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a chunk it refuses fails that still only', () => {
    const { stills, decoder, present, ask, piece } = setup();
    piece(ask());
    decoder().output(2);
    decoder().decodeError = new Error('refused');
    piece(ask());
    decoder().decodeError = null;
    piece(ask());
    decoder().output(2);
    expect([present.mock.calls.length, stills.sharpStats?.failed]).toEqual([2, 1]);
  });
});

describe('PausedStills: dispose', () => {
  it('in the middle of a decode closes the decoder, and its late picture is closed undrawn', () => {
    const { stills, decoder, present, post, ask, piece } = setup();
    piece(ask());
    stills.dispose();
    const late = decoder().output(2);
    expect([decoder().state, late.closes, stills.pending]).toEqual(['closed', 1, null]);
    expect([present.mock.calls.length, post.mock.calls.length]).toEqual([0, 1]);
  });

  it('a still held back by a slow link never arrives after the player ended', () => {
    const { player, stills, decoders, ask, piece } = setup();
    const id = ask();
    player.linkRate = 1000;
    piece(id);
    expect(vi.getTimerCount()).toBe(1);
    epochs.dispose();
    stills.dispose();
    vi.runAllTimers();
    expect(decoders).toHaveLength(0);
  });

  it('a slow link delays a still by its size', () => {
    const { player, decoders, ask, piece } = setup();
    const id = ask();
    player.linkRate = 1000;
    piece(id);
    vi.advanceTimersByTime(1);
    expect(decoders).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(decoders).toHaveLength(1);
  });
});
