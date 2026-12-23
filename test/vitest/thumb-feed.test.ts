import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ThumbFeed } from '../../media/engine/index';
import type {
  Bitmap,
  NativeThumb,
  ThumbClip,
  ThumbFeedOptions,
  ThumbServiceOptions,
  ThumbServicePort,
} from '../../media/engine/thumb-feed';

const VIDEO = { width: 1280, height: 720, sourceWidth: 1920, sourceHeight: 1080 };
const CLIP: ThumbClip = {
  video: VIDEO,
  vmode: 'webcodecs',
  startT: 10,
  duration: 60,
  size: 1e8,
  fps: 30,
  libav: {},
  vconf: { codec: 'avc1' },
  cap: 30e6,
  cfg: { workerUrl: 'https://x/decoder-worker.js?v=1' },
};

class FakeService implements ThumbServicePort {
  static readonly BOX = { w: 320, h: 240 };
  static made: FakeService[] = [];
  readonly hovers: { rel: number; show: (picture: unknown) => void; scrub: boolean }[] = [];
  readonly offers: { t: number; bitmap: Bitmap }[] = [];
  readonly calls: string[] = [];
  wanted = true;
  constructor(readonly options: ThumbServiceOptions) {
    FakeService.made.push(this);
  }
  hover(rel: number, show: (picture: unknown) => void, scrub: boolean): void {
    this.hovers.push({ rel, show, scrub });
  }
  leave(immediate: boolean): void {
    this.calls.push(`leave ${immediate}`);
  }
  wants(): boolean {
    return this.wanted;
  }
  offer(t: number, bitmap: Bitmap): void {
    this.offers.push({ t, bitmap });
  }
  passArm(): void {
    this.calls.push('passArm');
  }
  post(): void {
    this.calls.push('post');
  }
  stats0(): unknown {
    return {};
  }
  dispose(): void {
    this.calls.push('dispose');
  }
}

beforeEach(() => {
  FakeService.made = [];
});

function setup(clip: Partial<ThumbClip> = {}, overrides: Partial<ThumbFeedOptions> = {}) {
  const player = {
    clip: { ...CLIP, ...clip },
    active: true,
    playing: false,
    behind: false,
    decoding: true,
    ahead: 1,
    readAhead: 0,
    isClock: true,
    gen: 0,
  };
  const copies: { to: { resizeWidth: number; resizeHeight: number }; done: (b: Bitmap) => void; fail: () => void }[] =
    [];
  const feed = new ThumbFeed({
    Service: FakeService,
    clip: () => player.clip,
    native: () => null,
    onRead: () => {},
    onIdle: () => {},
    active: () => player.active,
    playing: () => player.playing,
    behind: () => player.behind,
    decoding: () => player.decoding,
    ahead: () => player.ahead,
    readAhead: () => player.readAhead,
    isClock: () => player.isClock,
    gen: () => player.gen,
    surface: () => ({ width: 1280, height: 720 }),
    snapshot: (_, to) =>
      new Promise((resolve, reject) => {
        copies.push({ to, done: resolve, fail: () => reject(new Error('lost')) });
      }),
    now: () => 0,
    log: () => {},
    ...overrides,
  });
  return { player, feed, copies };
}

/** The service a hover makes. */
function opened(clip: Partial<ThumbClip> = {}, overrides: Partial<ThumbFeedOptions> = {}) {
  const made = setup(clip, overrides);
  made.feed.hover(0, () => {});
  const [service] = FakeService.made;
  if (!service) throw new Error('no preview service');
  return { ...made, service, options: service.options };
}

const bitmap = () => ({ close: vi.fn() });
const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('ThumbFeed service', () => {
  it('is made once, on first use, for the clip as it is then', () => {
    const { feed, options } = opened({ cfg: { workerUrl: 'https://x/decoder-worker.js?v=1', rotation: 90 } });
    feed.hover(1, () => {});
    expect(FakeService.made).toEqual([feed.current]);
    expect(options).toMatchObject({
      workerSrcUrl: 'https://x/thumbs-worker.js?v=1',
      startT: 10,
      rotation: 90,
      hw: CLIP.vconf,
    });
  });

  it.each<[string, Partial<ThumbClip>]>([
    ['no picture', { video: null }],
    ['a decoder not set up', { vmode: undefined }],
    ['a picture not decoded', { vmode: 'none' }],
    ['no duration', { duration: 0 }],
    ['a URL', { cfg: { net: true } }],
    ['no built-in decoder yet', { libav: null }],
  ])('is not made for %s', (_, clip) => {
    const { feed } = setup(clip);
    expect([feed.hover(1, () => {}), feed.current]).toEqual([false, null]);
  });

  it.each<[string, Partial<ThumbClip>, number]>([
    ['native ffmpeg decodes the source', { cfg: { native: true } }, 1920 * 1080 * 1e-6],
    ['the built-in decoder costs more', {}, 1920 * 1080 * 3.5e-6],
    ['a size not known', { video: {} }, 2e6 * 3.5e-6],
  ])('guesses the cost of a picture: %s', (_, clip, ms) => {
    expect(opened(clip).options.frameMs).toBeCloseTo(ms, 9);
  });

  it('is busy while playback is behind or has under half a second decoded ahead', () => {
    const { player, options } = opened();
    const busy = (state: Partial<typeof player>) => {
      Object.assign(player, { playing: true, behind: false, decoding: true, ahead: 0.4 }, state);
      return options.busy();
    };
    expect(busy({})).toBe(true);
    expect(busy({ ahead: 0.5 })).toBe(false);
    expect(busy({ playing: false })).toBe(false);
    expect(busy({ decoding: false })).toBe(false);
    expect(busy({ playing: false, behind: true })).toBe(true);
  });

  it('has the host make the previews of a clip the page decodes, while enough video is read ahead', () => {
    const native = vi.fn(async (): Promise<NativeThumb | null> => null);
    const { player, options } = opened({ cfg: { hostPreviews: true, remote: true } }, { native: () => native });
    expect(options).toMatchObject({ remote: true, hw: null });
    void options.request?.(12, 32, 18, { aborted: false }, 'key');
    expect(native).toHaveBeenCalledOnce();
    Object.assign(player, { playing: true, ahead: 0.2, readAhead: 2 });
    expect(options.busy()).toBe(false);
    player.readAhead = 0.4;
    expect(options.busy()).toBe(true);
  });

  it('reads the debug switches live', () => {
    const { player, feed, options } = opened();
    expect([options.passOn(), options.hwOn()]).toEqual([true, true]);
    feed.passOff = true;
    feed.previewDecoderOff = true;
    expect([options.passOn(), options.hwOn()]).toEqual([false, false]);
    feed.passOff = false;
    player.isClock = false;
    expect(options.passOn()).toBe(false);
  });

  it('asks native ffmpeg in clip seconds and answers in absolute ones', async () => {
    const native = vi.fn(
      async (): Promise<NativeThumb | null> => ({
        rel: 1,
        data: 'a',
        next: { rel: undefined, data: 'b' },
        more: [{ rel: 3, data: 'c' }],
      }),
    );
    const { options } = opened({ cfg: { native: true } }, { native: () => native });
    const signal = { aborted: false };
    const got = await options.request?.(12, 32, 18, signal, 'sweep', { to: 20, step: 2 });
    expect(native).toHaveBeenCalledWith(
      { t: 2, w: 32, h: 18, mode: 'sweep', pass: false, to: 10, step: 2, gpu: false },
      signal,
    );
    expect(got).toMatchObject({ kt: 11, next: undefined, more: [{ kt: 13, data: 'c' }], covered: false });
    native.mockResolvedValueOnce(null);
    expect(await options.request?.(12, 32, 18, signal, 'key')).toBeNull();
  });
});

describe('ThumbFeed hover', () => {
  it('drops a preview that arrives after a seek or once hidden', () => {
    const { player, feed, service } = opened();
    const show = vi.fn();
    feed.hover(2, show, true);
    const hover = service.hovers.at(-1);
    expect(hover).toMatchObject({ rel: 2, scrub: true });
    player.gen = 1;
    hover?.show('late');
    player.gen = 0;
    player.active = false;
    hover?.show('hidden');
    expect(show).not.toHaveBeenCalled();
    player.active = true;
    hover?.show('shown');
    expect(show).toHaveBeenCalledExactlyOnceWith('shown');
  });

  it('before the first picture the newest hover waits for it, unless the pointer left', () => {
    const { player, feed } = setup({ startT: null });
    expect([feed.hover(1, () => {}), feed.hover(3, () => {})]).toEqual([true, true]);
    player.clip = CLIP;
    feed.capture(10);
    feed.capture(10);
    expect(FakeService.made[0]?.hovers.map((h) => h.rel)).toEqual([3]);

    const left = setup({ startT: null });
    left.feed.hover(1, () => {});
    left.feed.leave();
    left.player.clip = CLIP;
    left.feed.capture(10);
    expect(FakeService.made[1]?.hovers).toEqual([]);
  });

  it('is refused while hidden and passes leaving on', () => {
    const { player, feed, service } = opened();
    feed.leave(true);
    expect(service.calls).toEqual(['leave true']);
    player.active = false;
    expect(feed.hover(1, () => {})).toBe(false);
  });
});

describe('ThumbFeed capture', () => {
  it('arms the pass once and copies the shown picture to fit the preview box, one at a time', async () => {
    const { feed, copies } = setup();
    feed.capture(11);
    feed.capture(12);
    expect(copies.map((c) => c.to)).toEqual([{ resizeWidth: 320, resizeHeight: 180, resizeQuality: 'low' }]);
    const picture = bitmap();
    copies[0]?.done(picture);
    await flush();
    feed.capture(13);
    const [service] = FakeService.made;
    expect(service?.calls).toEqual(['passArm']);
    expect(service?.offers).toEqual([{ t: 11, bitmap: picture }]);
    expect(copies).toHaveLength(2);
  });

  it.each([
    ['switched off', (s: ReturnType<typeof setup>) => Object.assign(s.feed, { captureOff: true })],
    ['hidden', (s: ReturnType<typeof setup>) => Object.assign(s.player, { active: false })],
    ['late playback', (s: ReturnType<typeof setup>) => Object.assign(s.player, { behind: true })],
    ['a tile that is not the clock', (s: ReturnType<typeof setup>) => Object.assign(s.player, { isClock: false })],
  ])('copies nothing: %s', (_, change) => {
    const made = setup();
    change(made);
    made.feed.capture(11);
    expect(made.copies).toEqual([]);
  });

  it('goes on after a copy that failed, at once or later', async () => {
    const { feed, copies } = setup();
    feed.capture(11);
    copies[0]?.fail();
    await flush();
    feed.capture(12);
    expect(copies).toHaveLength(2);

    const snapshot = vi.fn(() => {
      throw new Error('no context');
    });
    const broken = setup({}, { snapshot });
    broken.feed.capture(11);
    broken.feed.capture(12);
    expect(snapshot).toHaveBeenCalledTimes(2);
  });

  it('dispose in the middle of a copy closes the bitmap instead of offering it', async () => {
    const { feed, copies } = setup();
    feed.capture(11);
    feed.dispose();
    const picture = bitmap();
    copies[0]?.done(picture);
    await flush();
    const [service] = FakeService.made;
    expect(picture.close).toHaveBeenCalledTimes(1);
    expect([service?.offers, service?.calls, feed.current]).toEqual([[], ['passArm', 'dispose'], null]);
  });

  it('dispose without a service makes none', () => {
    const { feed } = setup();
    feed.dispose();
    expect(FakeService.made).toEqual([]);
  });
});
