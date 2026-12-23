import { describe, expect, it, vi } from 'vitest';
import { EpochTracker, WebCodecsStage } from '../../media/engine/index';
import type {
  DecodedAudio,
  StageAudioConfig,
  StageVideoConfig,
  VideoPacket,
  WebCodecsGlobals,
  WebCodecsStageOptions,
} from '../../media/engine/index';
import type { FrameLike } from '../../media/engine/types';

const VIDEO: StageVideoConfig = { codec: 'vp8', codedWidth: 4, codedHeight: 2 };
const AUDIO: StageAudioConfig = { codec: 'opus', sampleRate: 48_000, numberOfChannels: 2 };
const bytes = new Uint8Array(1);
/** Long enough to judge the speed sound comes out at; then late this long, it is given up. */
const LONG_MS = 500;
const LAG_MS = 400;

interface Chunk {
  readonly type: string;
  readonly timestamp: number;
}
class FakeChunk implements Chunk {
  readonly type: string;
  readonly timestamp: number;
  constructor(init: Chunk) {
    this.type = init.type;
    this.timestamp = init.timestamp;
  }
}

/** A WebCodecs decoder that gives out what the test says. */
class FakeDecoder<Config, Output> {
  state = 'unconfigured';
  decodeQueueSize = 0;
  ondequeue: (() => void) | null = null;
  config: Config | null = null;
  closes = 0;
  flushes = 0;
  readonly chunks: object[] = [];
  constructor(
    readonly callbacks: { readonly output: (data: Output) => void; readonly error: (error: Error) => void },
  ) {}
  configure(config: Config | null): void {
    this.state = 'configured';
    this.config = config;
  }
  decode(chunk: object): void {
    this.chunks.push(chunk);
  }
  async flush(): Promise<void> {
    this.flushes++;
  }
  close(): void {
    if (this.state === 'closed') throw new Error('Cannot call close on a closed codec');
    this.state = 'closed';
    this.closes++;
  }
  /** As Chromium: closed before the callback. */
  fail(error: Error): void {
    this.state = 'closed';
    this.callbacks.error(error);
  }
}

function classOf<Config, Output>(made: FakeDecoder<Config, Output>[], check: (config: Config) => boolean) {
  return class extends FakeDecoder<Config, Output> {
    static async isConfigSupported(config: Config): Promise<{ supported: boolean }> {
      return { supported: check(config) };
    }
    constructor(callbacks: FakeDecoder<Config, Output>['callbacks']) {
      super(callbacks);
      made.push(this);
    }
  };
}

const picture = (timestamp: number) => {
  const vf = {
    timestamp,
    format: 'I420',
    codedWidth: 4,
    codedHeight: 2,
    displayWidth: 4,
    displayHeight: 2,
    clone: (): FrameLike => vf,
    close: vi.fn(),
  };
  return vf;
};
/** A shown picture at `t` seconds, as the stage stamps it. */
const at = (t: number) => picture(t * 2e6);

const sound = (t: number) => {
  const close = vi.fn();
  const data: DecodedAudio = {
    timestamp: t * 1e6,
    sampleRate: 48_000,
    numberOfChannels: 2,
    numberOfFrames: 3,
    copyTo: (plane, { planeIndex }) => void plane.fill(planeIndex + 1),
    close,
  };
  return { data, close };
};

const packet = (t: number | null, more: Partial<VideoPacket> = {}): VideoPacket => ({ t, data: bytes, ...more });
const key = (t: number | null, more: Partial<VideoPacket> = {}) => packet(t, { key: true, ...more });

function setup(options: Partial<WebCodecsStageOptions> = {}, supported = true) {
  const videos: FakeDecoder<StageVideoConfig, FrameLike>[] = [];
  const audios: FakeDecoder<StageAudioConfig, DecodedAudio>[] = [];
  const codecs: WebCodecsGlobals = {
    VideoDecoder: classOf(videos, () => supported),
    AudioDecoder: classOf(audios, () => supported),
    EncodedVideoChunk: FakeChunk,
    EncodedAudioChunk: FakeChunk,
  };
  const clock = { ms: 1000 };
  const epochs = new EpochTracker();
  const calls = {
    onPicture: vi.fn<WebCodecsStageOptions['onPicture']>(),
    onSound: vi.fn<WebCodecsStageOptions['onSound']>(),
    onPacketTime: vi.fn<WebCodecsStageOptions['onPacketTime']>(),
    onVideoOpened: vi.fn<WebCodecsStageOptions['onVideoOpened']>(),
    onVideoRestarted: vi.fn<WebCodecsStageOptions['onVideoRestarted']>(() => null),
    onVideoToSoft: vi.fn<WebCodecsStageOptions['onVideoToSoft']>(),
    onAudioToSoft: vi.fn<WebCodecsStageOptions['onAudioToSoft']>(async () => {}),
    onCodecFailed: vi.fn<WebCodecsStageOptions['onCodecFailed']>(),
    wake: vi.fn<WebCodecsStageOptions['wake']>(),
    log: vi.fn<WebCodecsStageOptions['log']>(),
  };
  const stage = new WebCodecsStage({
    codecs,
    epochs,
    countedTime: (from, count) => from + count / 10,
    audioCodec: () => 'opus',
    hasFailed: () => false,
    now: () => clock.ms,
    ...calls,
    ...options,
  });
  stage.useVideo(VIDEO);
  stage.useAudio(AUDIO);
  const last = <T>(list: readonly T[]): T => {
    const made = list.at(-1);
    if (!made) throw new Error('no decoder was made');
    return made;
  };
  return {
    stage,
    epochs,
    clock,
    videos,
    audios,
    ...calls,
    video: () => last(videos),
    audio: () => last(audios),
    times: () => calls.onPicture.mock.calls.map(([t]) => t),
  };
}

describe('WebCodecsStage: what it takes', () => {
  it('takes a picture config the browser supports', async () => {
    const { stage } = setup();
    expect(await stage.supportsVideo(VIDEO)).toBe(true);
    expect(stage.info).toEqual({ codec: 'vp8' });
  });

  it('says why it does not take one', async () => {
    const refused = setup({}, false).stage;
    expect(await refused.supportsVideo(VIDEO)).toBe(false);
    expect(refused.info).toEqual({ codec: 'vp8', skipped: 'not supported here' });
    const { stage } = setup();
    expect(await stage.supportsVideo(VIDEO, 'HDR')).toBe(false);
    expect(stage.info).toEqual({ codec: 'vp8', skipped: 'HDR' });
  });

  it('takes nothing without WebCodecs', async () => {
    const { stage } = setup({ codecs: {} });
    expect(await stage.supportsVideo(VIDEO)).toBe(false);
    expect((await stage.chooseAudio({ codec: 'opus', sampleRate: 48_000, channels: 2 }, 'opus')).mode).toBe('soft');
  });

  it('logs a check that throws and goes on in software', async () => {
    const throwing = () => {
      throw new TypeError('bad config');
    };
    const codecs: WebCodecsGlobals = { VideoDecoder: classOf([], throwing), AudioDecoder: classOf([], throwing) };
    const { stage, log } = setup({ codecs });
    expect(await stage.supportsVideo(VIDEO)).toBe(false);
    expect((await stage.chooseAudio({ codec: 'aac', sampleRate: 1, channels: 1 }, 'mp4a.40.2')).mode).toBe('soft');
    expect(log.mock.calls).toEqual([
      ['VideoDecoder check failed: TypeError: bad config'],
      ['AudioDecoder check failed: TypeError: bad config'],
    ]);
  });

  it('describes a sound track by its header, except MP3', async () => {
    const { stage } = setup();
    const track = { sampleRate: 44_100, channels: 1, extradata: bytes };
    const conf = { sampleRate: 44_100, numberOfChannels: 1 };
    expect(await stage.chooseAudio({ codec: 'aac', ...track }, 'mp4a.40.2')).toEqual({
      mode: 'webcodecs',
      conf: { codec: 'mp4a.40.2', description: bytes, ...conf },
    });
    expect((await stage.chooseAudio({ codec: 'mp3', ...track }, 'mp3')).conf).toEqual({ codec: 'mp3', ...conf });
  });

  it('does not try a sound codec that failed earlier', async () => {
    const { stage } = setup({ hasFailed: (codec) => codec === 'audio-aac' });
    const track = { sampleRate: 44_100, channels: 1 };
    expect(await stage.chooseAudio({ codec: 'aac', ...track }, 'mp4a.40.2')).toEqual({ mode: 'soft', conf: null });
    expect((await stage.chooseAudio({ codec: 'opus', ...track }, 'opus')).mode).toBe('webcodecs');
  });

  it('keeps decoding the old track with its own config until the new one is applied', async () => {
    const { stage, audio } = setup();
    stage.openAudio();
    await stage.chooseAudio({ codec: 'flac', sampleRate: 96_000, channels: 1 }, 'flac');
    stage.reopen();
    expect(audio().config).toEqual(AUDIO);
  });
});

describe('WebCodecsStage: the picture', () => {
  it('starts at a keyframe and marks packets decoded only for others', () => {
    const { stage, video, onPicture, onPacketTime, onVideoOpened } = setup();
    stage.openVideo();
    expect([video().config, onVideoOpened.mock.calls.length]).toEqual([VIDEO, 1]);
    for (const p of [packet(0.1), key(0.2), packet(0.3, { discard: true }), packet(0.4)]) stage.decodeVideo(p);
    expect(video().chunks).toEqual([
      { type: 'key', timestamp: 400_000 },
      { type: 'delta', timestamp: 600_001 },
      { type: 'delta', timestamp: 800_000 },
    ]);
    expect(onPacketTime.mock.calls).toEqual([[0.2], [0.3], [0.4]]);
    const [shown, unseen] = [picture(400_000), picture(600_001)];
    video().callbacks.output(shown);
    video().callbacks.output(unseen);
    expect(onPicture.mock.calls).toEqual([[0.2, shown]]);
    expect([shown.close.mock.calls.length, unseen.close.mock.calls.length]).toEqual([0, 1]);
  });

  it('refuses to start at an open-GOP keyframe, but reads on over one', () => {
    const { stage, video } = setup();
    stage.openVideo();
    expect(stage.decodeVideo(key(1, { idr: false }))).toBe('open-gop');
    expect(video().chunks).toEqual([]);
    stage.decodeVideo(key(2, { idr: true }));
    expect(stage.decodeVideo(key(3, { idr: false }))).toBeUndefined();
    expect(video().chunks).toHaveLength(2);
  });

  it('decodes nothing without an open decoder', () => {
    const { stage, videos, onPacketTime } = setup();
    expect(stage.decodeVideo(key(0))).toBeUndefined();
    expect([videos.length, onPacketTime.mock.calls.length, stage.videoQueue, stage.videoReady]).toEqual([
      0,
      0,
      0,
      false,
    ]);
  });

  it('closes the pictures of a replaced decoder and of an older presentation', () => {
    const { stage, videos, epochs, video, times } = setup();
    stage.openVideo();
    stage.reopen();
    const [replaced, older] = [at(1), at(2)];
    videos[0]?.callbacks.output(replaced);
    epochs.beginRequest();
    video().callbacks.output(older);
    expect(times()).toEqual([]);
    expect([replaced.close.mock.calls.length, older.close.mock.calls.length]).toEqual([1, 1]);
  });

  it('counts pictures without times from the first packet, and anew after a seek', () => {
    const { stage, video, times } = setup();
    stage.openVideo();
    const play = (dts: number) => {
      stage.decodeVideo(key(null, { dts }));
      stage.decodeVideo(packet(null, { dts: dts + 5 }));
      for (let i = 0; i < 2; i++) video().callbacks.output(picture(0));
    };
    play(3);
    stage.restart();
    play(7);
    expect(times()).toEqual([3, 3.1, 7, 7.1]);
  });

  it('counts on over a skip, which keeps its place', () => {
    const { stage, video, times } = setup();
    stage.openVideo();
    stage.decodeVideo(key(null, { dts: 3 }));
    video().callbacks.output(picture(0));
    stage.reopen();
    stage.decodeVideo(key(null, { dts: 9 }));
    video().callbacks.output(picture(0));
    expect(times()).toEqual([3, 3.1]);
  });

  it('logs a packet the decoder refuses and goes on', () => {
    const { stage, video, log } = setup();
    stage.openVideo();
    vi.spyOn(video(), 'decode').mockImplementationOnce(() => {
      throw new Error('queue is full');
    });
    stage.decodeVideo(key(0));
    stage.decodeVideo(packet(1));
    expect(log.mock.calls).toEqual([['decode: queue is full']]);
    expect(video().chunks).toHaveLength(1);
  });
});

describe('WebCodecsStage: a failing picture decoder', () => {
  it('reads on from the last picture that came out', () => {
    const { stage, videos, video, onVideoRestarted, onPacketTime } = setup({
      onVideoRestarted: (from) => (from === 1 ? { readTo: 2.5 } : null),
    });
    stage.openVideo();
    for (const p of [key(0), packet(1), key(2), packet(2.5)]) stage.decodeVideo(p);
    for (const t of [0, 1]) video().callbacks.output(at(t));
    onPacketTime.mockClear();
    video().fail(new Error('damaged packet'));
    expect([videos.length, onVideoRestarted.mock.calls.length]).toEqual([2, 0]);
    for (const p of [key(0), key(1), key(2), packet(2.5), packet(3)]) stage.decodeVideo(p);
    expect(video().chunks).toEqual([2, 2.5, 3].map((t, i) => ({ type: i ? 'delta' : 'key', timestamp: t * 2e6 })));
    expect(onPacketTime.mock.calls).toEqual([[3]]);
  });

  it('reads on from the keyframe it was given when nothing came out', () => {
    const { stage, video, onVideoRestarted } = setup();
    stage.openVideo();
    stage.decodeVideo(key(4));
    video().fail(new Error('damaged packet'));
    expect(onVideoRestarted.mock.calls).toEqual([[4]]);
  });

  it('knows no place without times: any keyframe will do', () => {
    const { stage, video, onVideoRestarted } = setup();
    stage.openVideo();
    stage.decodeVideo(key(null, { dts: 4 }));
    video().callbacks.output(picture(0));
    video().fail(new Error('damaged packet'));
    expect(onVideoRestarted.mock.calls).toEqual([[null]]);
    stage.decodeVideo(key(null, { dts: 1 }));
    expect(video().chunks).toHaveLength(1);
  });

  it('forgets the failure at the next seek', () => {
    const { stage, video } = setup({ onVideoRestarted: () => ({ readTo: 9 }) });
    stage.openVideo();
    stage.decodeVideo(key(4));
    video().fail(new Error('damaged packet'));
    stage.restart();
    stage.decodeVideo(key(1));
    expect(video().chunks).toHaveLength(1);
  });

  it('goes to software at the third error; errors of replaced decoders do not count', () => {
    const { stage, videos, video, onVideoToSoft } = setup();
    stage.openVideo();
    stage.reopen();
    videos[0]?.callbacks.error(new Error('late'));
    video().fail(new Error('one'));
    video().fail(new Error('two'));
    expect([videos.length, onVideoToSoft.mock.calls.length]).toEqual([4, 0]);
    video().fail(new Error('three'));
    expect([videos.length, onVideoToSoft.mock.calls.length, stage.video]).toEqual([4, 1, null]);
    expect(stage.info).toEqual({ failed: '3 decode errors' });
    stage.restart();
    expect(videos).toHaveLength(4);
  });

  it('gives up the picture when told to, keeping what it was', async () => {
    const { stage, video, videos } = setup();
    await stage.supportsVideo(VIDEO);
    stage.openVideo();
    stage.giveUpVideo('open GOP');
    expect([video().state, stage.video, stage.info]).toEqual(['closed', null, { codec: 'vp8', failed: 'open GOP' }]);
    video().callbacks.error(new Error('late'));
    expect(videos).toHaveLength(1);
  });
});

describe('WebCodecsStage: the sound', () => {
  it('hands on the planes and closes the data', () => {
    const { stage, audios, audio, onSound } = setup();
    stage.openAudio();
    const [heard, late] = [sound(1.5), sound(2)];
    audio().callbacks.output(heard.data);
    stage.reopenAudio();
    audios[0]?.callbacks.output(late.data);
    expect(onSound.mock.calls).toEqual([[1.5, 48_000, [Float32Array.of(1, 1, 1), Float32Array.of(2, 2, 2)]]]);
    expect([heard.close.mock.calls.length, late.close.mock.calls.length]).toEqual([1, 1]);
  });

  it('measures its backlog from the latest packet and forgets it with the decoder', () => {
    const { stage, audio } = setup();
    expect(stage.audioBacklog(0)).toBe(0);
    stage.openAudio();
    for (const t of [5, 4, null]) stage.decodeAudio({ t, data: bytes });
    expect(audio().chunks).toEqual([5e6, 4e6].map((timestamp) => ({ type: 'key', timestamp })));
    expect(stage.audioBacklog(2)).toBe(3);
    stage.reopenAudio();
    expect(stage.audioBacklog(2)).toBe(0);
  });

  it.each([
    ['EncodingError', []],
    ['NotSupportedError', [['audio-opus', 'AudioDecoder error: no']]],
  ])('goes to software once on %s', (name, reported) => {
    const { stage, audios, audio, onAudioToSoft, onCodecFailed } = setup();
    stage.openAudio();
    stage.reopenAudio();
    audios[0]?.callbacks.error(new Error('late'));
    expect(onAudioToSoft).not.toHaveBeenCalled();
    for (let i = 0; i < 2; i++) audio().callbacks.error(Object.assign(new Error('no'), { name }));
    expect(onAudioToSoft).toHaveBeenCalledTimes(1);
    expect(onCodecFailed.mock.calls).toEqual(reported);
  });

  /** Plays at `rate` for `ms`, the sound coming out at `outRate`, with `queued` seconds in the decoder at the start. */
  const play = (s: ReturnType<typeof setup>, { rate = 2, outRate = 1, queued = 60, ms = 2000 }) => {
    if (!s.audios.length) s.stage.openAudio();
    s.stage.decodeAudio({ t: queued, data: bytes });
    const start = s.clock.ms;
    for (; s.clock.ms <= start + ms; s.clock.ms += 100) {
      const elapsed = (s.clock.ms - start) / 1000;
      s.stage.checkAudioLag({ now: elapsed * rate, end: 5 + elapsed * outRate, rate });
      if (s.onAudioToSoft.mock.calls.length) return s.clock.ms - start;
    }
    return null;
  };

  it('goes to software when the sound comes out slower than it plays', () => {
    const s = setup();
    expect(play(s, {})).toBe(900); // measured for 500 ms, then late for 400
    expect(s.onCodecFailed.mock.calls[0]?.[0]).toBe('audio-opus');
    expect(s.log.mock.calls[0]?.[0]).toContain('WebCodecs opus sound lags at 2x (out at 1.00x');
  });

  it.each([
    ['it keeps up', { outRate: 2 }],
    ['nothing more waits in the decoder', { queued: 5 }],
    ['it plays at normal speed with sound to spare', { rate: 1 }],
  ])('stays while %s', (_name, how) => {
    expect(play(setup(), how)).toBeNull();
  });

  it('goes to software after 400 ms dry at normal speed, a pause starting them again', () => {
    const s = setup();
    s.stage.openAudio();
    s.stage.decodeAudio({ t: 60, data: bytes });
    const dryFor = (ms: number) => {
      s.stage.checkAudioLag({ now: 1, end: undefined, rate: 1 });
      s.clock.ms += ms;
      s.stage.checkAudioLag({ now: 1, end: undefined, rate: 1 });
      return s.onAudioToSoft.mock.calls.length;
    };
    expect(dryFor(399)).toBe(0);
    s.stage.checkAudioLag(null);
    expect(dryFor(399)).toBe(0);
    expect(dryFor(1)).toBe(1);
  });

  it('does not judge a new speed by how the sound came out at the old one', () => {
    const s = setup();
    s.stage.openAudio();
    s.stage.decodeAudio({ t: 60, data: bytes });
    s.stage.checkAudioLag({ now: 0, end: 5, rate: 1 });
    s.clock.ms += LONG_MS;
    s.stage.checkAudioLag({ now: 0, end: 5, rate: 3 });
    s.clock.ms += LAG_MS;
    s.stage.checkAudioLag({ now: 0, end: 5, rate: 3 });
    expect(s.onAudioToSoft).not.toHaveBeenCalled();
  });

  it('measures afresh after a pause or a seek', () => {
    const s = setup();
    expect(play(s, { ms: 800 })).toBeNull();
    s.stage.checkAudioLag(null);
    expect(play(s, { ms: 800 })).toBeNull();
  });
});

describe('WebCodecsStage: its decoders', () => {
  it('reopens only what is open', () => {
    const { stage, videos, audios } = setup();
    stage.restart();
    expect([videos.length, audios.length]).toEqual([0, 0]);
    stage.openVideo();
    stage.openAudio();
    stage.closeAudio();
    stage.reopen();
    expect([videos.length, audios.length]).toEqual([2, 1]);
    expect([videos[0]?.closes, audios[0]?.closes]).toEqual([1, 1]);
  });

  it('flushes the configured ones', async () => {
    const { stage, video, audio } = setup();
    expect(stage.flush()).toEqual([]);
    stage.openVideo();
    stage.openAudio();
    await Promise.all(stage.flush());
    stage.flushVideo();
    expect([video().flushes, audio().flushes]).toEqual([2, 1]);
    audio().fail(new Error('gone'));
    expect(stage.flush()).toHaveLength(1);
  });

  it('wakes the page when room comes free', () => {
    const { stage, video, audio, wake } = setup();
    stage.openVideo();
    stage.openAudio();
    video().ondequeue?.();
    audio().ondequeue?.();
    expect(wake).toHaveBeenCalledTimes(2);
  });

  it('dispose closes both once and opens none again', () => {
    const s = setup();
    s.stage.openVideo();
    s.stage.openAudio();
    s.audio().fail(Object.assign(new Error('gone'), { name: 'EncodingError' }));
    s.stage.dispose();
    s.stage.dispose();
    expect([s.video().closes, s.audio().closes]).toEqual([1, 0]);
    s.stage.restart();
    s.stage.openVideo();
    s.stage.openAudio();
    expect([s.videos.length, s.audios.length]).toEqual([1, 1]);
    expect(s.stage.audioToSoft('late')).toBeUndefined();
  });

  it('drops what comes out after the player ended', () => {
    const { stage, epochs, video, videos, onPicture, onVideoToSoft } = setup();
    stage.openVideo();
    epochs.dispose();
    stage.dispose();
    const late = at(1);
    video().callbacks.output(late);
    video().callbacks.error(new Error('late'));
    expect([late.close.mock.calls.length, videos.length]).toEqual([1, 1]);
    for (const call of [onPicture, onVideoToSoft]) expect(call).not.toHaveBeenCalled();
  });
});
