import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EpochTracker, PacketCache, RemoteRoute } from '../../media/engine/index';
import type { Sound } from '../../media/engine/packet-cache';
import type { OpusWorker } from '../../media/engine/remote-opus';
import type {
  RemoteBatch,
  RemoteCommand,
  RemoteDelivery,
  RemoteHooks,
  RemotePlayer,
  RemoteStream,
} from '../../media/engine/route-host-remote';

const FPS = 25;
const STREAM: RemoteStream = {
  fps: FPS,
  sourceCodec: 'hevc',
  sourcePixFmt: 'yuv420p10le',
  sourceWidth: 3840,
  sourceHeight: 2160,
};
const PAUSED: RemotePlayer = {
  gen: 1,
  playing: false,
  hidden: false,
  rate: 1,
  fps: FPS,
  startT: 0,
  shownT: 3,
  shownCount: 1,
  seekTarget: null,
  settled: true,
  aboutToPlay: false,
  sinceSeekMs: null,
  queuedTo: null,
  videoEnd: false,
  hasSound: true,
  takesPackets: true,
  videoConfig: { codec: 'avc1.64001f' },
  lossy: true,
};

const packet = (t: number, key = false, size = 4) => ({ kind: 'packet' as const, t, key, data: new Uint8Array(size) });
const pcm = (t: number, samples = 960): Sound => ({
  kind: 's16',
  t,
  sampleRate: 48_000,
  data: new Uint8Array(samples * 4),
});
const opus = (t: number): Sound => ({
  kind: 'opus',
  t,
  sampleRate: 48_000,
  head: new Uint8Array(1),
  packets: [new Uint8Array(3)],
  skip: 0,
  samples: 960,
});

/** One GOP of ten pictures from 2 s, of encode 7. */
function heldGop(...sound: Sound[]): PacketCache {
  const cache = new PacketCache({ order: 'monotonic' });
  for (let i = 0; i < 10; i++) cache.add('read', { ...packet(2 + i / FPS, i === 0), enc: 7 });
  for (const it of sound) cache.addSound(it);
  return cache;
}

/** Runs what was started and only waits for promises already settled. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

class OpusThread implements OpusWorker {
  onmessage: OpusWorker['onmessage'] = null;
  onerror: OpusWorker['onerror'] = null;
  readonly asked: Parameters<OpusWorker['postMessage']>[0][] = [];
  postMessage(message: Parameters<OpusWorker['postMessage']>[0]): void {
    this.asked.push(message);
  }
  answer(index: number, audio: readonly unknown[]): void {
    this.onmessage?.({ data: { type: 'remoteAudio', id: this.asked[index]?.id ?? 0, audio } });
  }
  fail(index: number, message: string): void {
    this.onmessage?.({ data: { type: 'error', where: 'remoteAudio', id: this.asked[index]?.id ?? 0, message } });
  }
}

const trackers: EpochTracker[] = [];

function setup(initial: Partial<RemotePlayer> = {}, stream: Partial<RemoteStream> = {}) {
  const state = { ...PAUSED, ...initial };
  const hooks: { -readonly [K in keyof RemoteHooks]: RemoteHooks[K] } = {};
  const clock = { ms: 0 };
  const epochs = new EpochTracker();
  trackers.push(epochs);
  epochs.presentation = state.gen;
  const posted: RemoteCommand[] = [];
  const delivered: RemoteDelivery[] = [];
  const calls: string[] = [];
  const stage = { videoReady: true, flushVideo: () => void calls.push('flush') };
  const thread = new OpusThread();
  const dropOpus = vi.fn();
  const keepSoundUntil = vi.fn();
  const boot = vi.fn(() => ({ promise: Promise.resolve({ worker: thread }), drop: dropOpus }));
  const route = new RemoteRoute({
    epochs,
    player: () => state,
    stream: () => ({ ...STREAM, ...stream }),
    stage: () => stage,
    codecs: {},
    bootOpus: boot,
    hooks: () => hooks,
    tile: () => ({ clock: true, priority: false }),
    pace: () => ({ fps: FPS, decodeFps: 12, late: true }),
    post: (command) => void posted.push(command),
    deliver: (delivery) => {
      calls.push('deliver');
      delivered.push(delivery);
    },
    onAnswered: () => void calls.push('answered'),
    pump: () => void calls.push('pump'),
    landOn: (t) => void calls.push(`land ${t}`),
    keepSoundUntil,
    frameAt: (t) => Math.round(t * FPS),
    present: () => undefined,
    onSharpShown: () => undefined,
    onPicture: () => undefined,
    thumbnail: () => null,
    wake: () => undefined,
    now: () => clock.ms,
    rel: (t) => t,
    log: () => undefined,
  });
  const batch = (m: Partial<RemoteBatch>) =>
    route.receive({ type: 'batch', gen: state.gen, video: [], audio: [], ...m });
  return {
    route,
    state,
    hooks,
    clock,
    epochs,
    posted,
    delivered,
    calls,
    stage,
    thread,
    boot,
    dropOpus,
    keepSoundUntil,
    batch,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  for (const epochs of trackers.splice(0)) epochs.dispose();
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

describe('RemoteRoute batches', () => {
  it('hands packets and samples on, and keeps the sound for the next play', async () => {
    const { route, batch, delivered, boot } = setup();
    route.cache = new PacketCache();
    batch({ video: [packet(2, true)], audio: [pcm(2)], videoEnd: true });
    await settle();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ gen: 1, video: [{ t: 2 }], audio: [{ kind: 's16', t: 2 }], videoEnd: true });
    expect(delivered[0]?.local).toBeUndefined();
    expect(route.cache.stats().sound).toBe(1);
    expect(boot).not.toHaveBeenCalled();
  });

  it('puts a picture that comes in pieces together before the decoder gets it, reading on after each piece', async () => {
    const { batch, calls, delivered } = setup();
    const piece = (offset: number, ...data: number[]) =>
      batch({ video: [{ ...packet(4, true), data: Uint8Array.from(data) }], fragment: { offset, total: 4 } });
    piece(0, 1, 2);
    expect(calls).toEqual(['answered', 'pump']);
    piece(2, 3, 4);
    await settle();
    expect(delivered).toHaveLength(1);
    expect([...(delivered[0]?.video[0]?.data ?? [])]).toEqual([1, 2, 3, 4]);
  });

  it('forgets the pieces of a picture a seek overtook', async () => {
    const { route, state, batch, delivered } = setup();
    batch({ video: [packet(4, true, 2)], fragment: { offset: 0, total: 4 } });
    route.seek({ t: 5, playing: false, recover: false });
    state.gen = 2;
    batch({ gen: 1, video: [packet(4, true, 2)], fragment: { offset: 2, total: 4 } });
    batch({ video: [packet(5, true, 4)] });
    await settle();
    expect(delivered.map((d) => d.video.map((p) => p.t))).toEqual([[5]]);
  });

  it('waits for the link the probe simulates', async () => {
    const { hooks, batch, delivered } = setup();
    hooks.bytesPerSecond = 1000;
    batch({ video: [packet(2, true, 500)] });
    await vi.advanceTimersByTimeAsync(499);
    expect(delivered).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(delivered).toHaveLength(1);
  });

  it('decodes Opus first, and drops the batch when a seek overtakes the decode', async () => {
    const { state, batch, delivered, thread } = setup();
    batch({ audio: [opus(2)] });
    await settle();
    thread.answer(0, ['samples']);
    await settle();
    expect(delivered.map((d) => d.audio)).toEqual([['samples']]);
    batch({ audio: [opus(3)] });
    await settle();
    state.gen = 2;
    thread.answer(1, ['late']);
    await settle();
    expect(delivered).toHaveLength(1);
  });

  it('tells the host when the sound cannot be decoded', async () => {
    const { batch, posted, thread } = setup();
    batch({ audio: [opus(2)] });
    await settle();
    thread.fail(0, 'bad head');
    await settle();
    expect(posted).toEqual([{ type: 'remoteAudioFailed', message: 'bad head' }]);
  });
});

describe('RemoteRoute seeks', () => {
  const paused = { t: 2.13, playing: false, recover: false };
  const playing = { t: 2.13, playing: true, recover: false };

  it('serves a paused seek from the packets it holds, without the host', async () => {
    const { route, epochs, calls, delivered } = setup();
    route.cache = heldGop();
    expect(route.seek(paused)).toBeNull();
    expect(epochs.marked('local')).toBe(true);
    expect(calls).toEqual(['answered', 'land 2.12']);
    await settle();
    expect(calls.slice(2)).toEqual(['deliver', 'flush']);
    expect(delivered[0]).toMatchObject({ gen: 1, local: true, audio: [] });
    expect(delivered[0]?.video).toHaveLength(10);
  });

  it('feeds nothing when another seek follows at once', async () => {
    const { route, epochs, delivered } = setup();
    route.cache = heldGop();
    route.seek(paused);
    epochs.beginRequest();
    await settle();
    expect(delivered).toEqual([]);
  });

  it.each([
    ['nothing is held there', { ...paused, t: 9 }, {}, true],
    ['the producer starts over', { ...paused, recover: true }, {}, true],
    ['the built-in decoder has the picture', paused, { takesPackets: false }, true],
    ['no decoder is open', paused, {}, false],
  ])('asks the host when %s', (_name, seek, state, videoReady) => {
    const { route, stage } = setup(state);
    route.cache = heldGop();
    stage.videoReady = videoReady;
    expect(route.seek(seek)).toEqual({ playing: false, clock: true, priority: false, warm: true });
  });

  it('offers a play seek the packets and the sound it holds', () => {
    const { route } = setup();
    route.cache = heldGop(pcm(2.12), pcm(2.14));
    const offer = route.seek(playing);
    expect(offer).toMatchObject({ playing: true, have: { keyT: 2, enc: 7 } });
    expect(offer).toHaveProperty('have.lastT', 2 + 9 / FPS);
    expect(offer).toHaveProperty('have.audioUntil', expect.closeTo(2.16, 6));
  });

  it.each([
    ['the probe keeps the sound cache off', {}, { soundCacheOff: true }],
    ['the stream has no sound', { hasSound: false }, {}],
  ])('offers only packets when %s', (_name, state, hooked) => {
    const { route, hooks } = setup(state);
    Object.assign(hooks, hooked);
    route.cache = heldGop(pcm(2.12), pcm(2.14));
    expect(route.seek(playing)).not.toHaveProperty('have.audioUntil');
  });

  it("passes the probe's switches on only when they are set", () => {
    const { route, hooks } = setup();
    Object.assign(hooks, { warm: false, fastFirst: true, quick: false });
    expect(route.seek(paused)).toEqual({
      playing: false,
      clock: true,
      priority: false,
      warm: false,
      fastFirst: true,
      quick: false,
    });
  });

  it('decodes what it offered once the host takes it, and has the host cut the sound after it', () => {
    const { route, state, calls, delivered, keepSoundUntil } = setup({ seekTarget: 2.13 });
    route.cache = heldGop(pcm(2.12), pcm(2.14));
    route.seek(playing);
    route.seeked({ gen: state.gen, t: 2.12, have: true });
    expect(calls).toEqual(['land 2.12', 'deliver']);
    expect(delivered[0]).toMatchObject({ local: true });
    expect(delivered[0]?.audio).toHaveLength(2);
    expect(keepSoundUntil).toHaveBeenCalledWith(expect.closeTo(2.16, 6));
  });

  it('drops the offer when the host refuses it, and never uses it for a later answer', () => {
    const { route, state, delivered } = setup();
    route.cache = heldGop();
    route.seek(playing);
    route.seeked({ gen: state.gen, t: 2.12 });
    route.seeked({ gen: state.gen, t: 2.12, have: true });
    expect(delivered).toEqual([]);
  });

  it('plays held Opus before the sound the host sends next', async () => {
    const { route, state, batch, delivered, thread, keepSoundUntil } = setup();
    route.cache = heldGop(opus(2.12), opus(2.14));
    route.seek(playing);
    route.seeked({ gen: state.gen, t: 2.12, have: true });
    batch({ audio: [pcm(2.16)] });
    await settle();
    expect(delivered.map((d) => d.audio.length)).toEqual([0]);
    expect(keepSoundUntil).not.toHaveBeenCalled();
    thread.answer(0, ['held']);
    await settle();
    expect(delivered.slice(1).map((d) => [d.local, d.audio])).toEqual([
      [true, ['held']],
      [undefined, [expect.objectContaining({ t: 2.16 })]],
    ]);
    expect(keepSoundUntil).toHaveBeenCalledOnce();
  });

  it('says which pictures need no seek of the host', () => {
    const { route } = setup();
    route.cache = heldGop();
    expect([route.cost(2.2), route.cost(9)]).toEqual(['packets', 'decode']);
  });
});

describe('RemoteRoute transport', () => {
  it('tells the host about play and pause, and stops what it prepared for the pause', () => {
    const { route, state, posted } = setup();
    route.cache = new PacketCache();
    route.notify('landed');
    route.notify('shown');
    vi.advanceTimersByTime(250);
    expect(posted.map((m) => m.type)).toEqual(['fill']);
    route.notify('play');
    state.playing = true;
    route.notify('shown');
    route.notify('pause');
    vi.advanceTimersByTime(1000);
    expect(posted.map((m) => (m.type === 'playback' ? m.playing : m.type))).toEqual(['fill', 'fillStop', true, false]);
  });
});

describe('RemoteRoute stream', () => {
  it('describes the source and keeps packets, unless the setting turns that off', () => {
    const { route } = setup();
    expect(route.adopt({ remoteStream: STREAM, transcode: { lossy: true } }, undefined)).toEqual({
      label: 'hevc yuv420p10le 3840×2160 · streamed from the remote host as H.264, decoded by WebCodecs',
      lossy: true,
    });
    expect(route.cache?.cap).toBe(64e6);
    const none = setup({ playing: true });
    expect(none.route.adopt({ remoteStream: STREAM, transcode: { lossy: false } }, 0).lossy).toBe(false);
    expect(none.route.cache).toBeNull();
    expect(none.posted).toEqual([{ type: 'playback', playing: true }]);
  });

  it('trusts an open GOP only while the host encodes without B-frames', () => {
    const { route } = setup();
    route.adopt({ remoteStream: STREAM, transcode: { lossy: false } }, 8);
    route.cache?.add('a', packet(1, true));
    expect(route.cost(1)).toBe('decode');
    route.receive({ type: 'transcodeInfo', transcode: { lossy: true } });
    route.cache?.add('b', packet(5, true));
    expect(route.cost(5)).toBe('packets');
  });

  it('reads further ahead only over a link the host adapts to', () => {
    expect(setup().route.traits.playAheadS).toBe(1);
    expect(setup({}, { linkAdaptive: true }).route.traits).toMatchObject({ playAheadS: 3.25, rebuffers: true });
  });

  it('stops everything it runs when disposed', async () => {
    const { route, batch, delivered, dropOpus } = setup();
    batch({ audio: [opus(2)] });
    await settle();
    route.dispose();
    await settle();
    expect(dropOpus).toHaveBeenCalledOnce();
    expect(delivered).toEqual([]);
  });
});

describe('RemoteRoute link reports', () => {
  /** Plays for `ms`, with a read of 50 pictures asked for at 100 ms that arrives at 600 ms. */
  function play(s: ReturnType<typeof setup>, ms: number): void {
    for (let at = 0; at <= ms; at += 100) {
      s.clock.ms = at;
      if (at === 100) s.route.notify('read');
      if (at === 600) {
        s.batch({ video: Array.from({ length: 50 }, (_, i) => packet(i / FPS, i === 0, 1000)), hostWaitMs: 100 });
      }
      s.route.tick(at, 0);
    }
  }

  it('reports each two seconds of steady playback to the host', () => {
    const s = setup({ playing: true, queuedTo: 0.1 });
    play(s, 2000);
    expect(s.posted).toEqual([
      {
        type: 'remoteLink',
        gen: 1,
        debugRate: false,
        kbps: 1000,
        readMs: 500,
        hostWaitMs: 100,
        videoKbps: 200,
        mediaRate: 1,
        buffer: expect.closeTo(0.1, 9),
        starved: true,
        behind: true,
      },
    ]);
  });

  it.each([
    ['paused', { playing: false }],
    ['at another speed', { rate: 2 }],
    ['hidden', { hidden: true }],
    ['while a seek is on its way', { seekTarget: 4 }],
    ['after the last picture', { videoEnd: true }],
  ])('reports nothing %s', (_name, state) => {
    const s = setup({ playing: true, queuedTo: 1, ...state });
    play(s, 4000);
    expect(s.posted).toEqual([]);
  });

  it('starts a new window after a seek', () => {
    const s = setup({ playing: true, queuedTo: 1 });
    play(s, 1900);
    s.route.seek({ t: 9, playing: true, recover: false });
    s.clock.ms = 2000;
    s.route.tick(2000, 0);
    expect(s.posted).toEqual([]);
  });
});
