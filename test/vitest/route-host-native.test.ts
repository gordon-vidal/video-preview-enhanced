import { describe, expect, it, vi } from 'vitest';
import { NativeRoute, PageRoute } from '../../media/engine/index';
import type { FrameStreamHandle, FrameStreamOptions } from '../../media/engine/frame-stream';
import type { LinkCommand } from '../../media/engine/native-link';
import type { HostReply, NativePicture, NativeVideo } from '../../media/engine/route-host-native';

interface Batch {
  readonly gen: number;
}
interface Note {
  readonly type: string;
}
type Reply = HostReply<Note>;

const GEN = 3;
const FPS = 25;
const VIDEO: NativeVideo = {
  codec: 'hevc',
  pixFmt: 'yuv420p',
  width: 1920,
  height: 1080,
  sourceWidth: 3840,
  sourceHeight: 2160,
  colorTrc: 1,
  colorPrimaries: 1,
};

/** What happened, in order. */
type Step = readonly [what: string, value?: unknown];

function setup({ eligible = true, takesSound = true } = {}) {
  const steps: Step[] = [];
  const pictures: NativePicture[] = [];
  const sounds: { t: number; rate: number; planes: number[][] }[] = [];
  const streams: { readonly options: FrameStreamOptions; readonly close: ReturnType<typeof vi.fn> }[] = [];
  const note =
    (what: string) =>
    (value?: unknown): void =>
      void steps.push(value === undefined ? [what] : [what, value]);
  const shown = { t: 10 };
  const route = new NativeRoute<Batch, Note, NativeVideo>({
    openStream: (options): FrameStreamHandle => {
      const close = vi.fn();
      streams.push({ options, close });
      return { close, recycle: () => undefined };
    },
    post: note('post'),
    gen: () => GEN,
    onMessage: note('message'),
    onResize: note('resize'),
    deliver: note('deliver'),
    onAnswered: note('answered'),
    onPicture: (picture) => {
      note('picture')();
      pictures.push(picture);
    },
    takesSound: () => takesSound,
    onSound: (t, rate, planes) => void sounds.push({ t, rate, planes: planes.map((p) => [...p]) }),
    matrix: () => 709,
    prepare: (w, h) => note('prepare')([w, h]),
    steps: () => ({ shown: shown.t, fps: FPS, budgetBytes: 1e9, frameBytes: 1e6, eligible }),
    wake: note('wake'),
    log: () => undefined,
  });
  return { route, steps, pictures, sounds, streams, shown };
}

/** The route with a host's decoder on its link. */
function connected(options?: Parameters<typeof setup>[0]) {
  const listeners = new Set<(reply: Reply) => void>();
  const posted: LinkCommand[] = [];
  const s = setup(options);
  const worker = s.route.connect({
    onReply: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    post: (command) => void posted.push(command),
  });
  const reply = (r: Reply): void => {
    for (const listener of listeners) listener(r);
  };
  return { ...s, worker, reply, posted, listeners };
}

const frame = (gen = GEN, src: number | null = 1.48) => ({
  gen,
  t: 1.5,
  src,
  w: 4,
  h: 2,
  ys: 8,
  data: new Uint8Array(12),
});

/** Interleaved stereo f32, at `offset` bytes into its buffer. */
function pcm(samples: readonly number[], offset = 0): Uint8Array {
  const bytes = new Uint8Array(samples.length * 4 + offset);
  const view = new DataView(bytes.buffer);
  samples.forEach((sample, i) => {
    view.setFloat32(offset + i * 4, sample, true);
  });
  return bytes.subarray(offset);
}

describe('NativeRoute pictures', () => {
  it('answers the read before it hands a picture on, with the source timestamp and the 4:2:0 planes', () => {
    const { reply, steps, pictures } = connected();
    reply({ type: 'video', frame: frame() });
    expect(steps).toEqual([['wake'], ['answered'], ['picture']]);
    expect(pictures[0]).toMatchObject({ t: 1.5, bytes: 12, srcT: 1.48, nativeTimestamp: false });
    expect(pictures[0]?.yuv).toMatchObject({ width: 4, height: 2, recycle: false });
    expect(pictures[0]?.yuv.layout).toEqual([
      { offset: 0, stride: 4 },
      { offset: 8, stride: 2 },
      { offset: 10, stride: 2 },
    ]);
  });

  it('marks a picture ffmpeg gave no timestamp: its time is only a slot count', () => {
    const { reply, pictures } = connected();
    reply({ type: 'video', frame: frame(GEN, null) });
    expect(pictures[0]).toMatchObject({ srcT: undefined, nativeTimestamp: true });
  });

  it('counts a picture of an older seek on the link but neither shows it nor takes it for an answer', () => {
    const { reply, route, steps } = connected();
    reply({ type: 'video', frame: frame(GEN - 1) });
    expect(steps).toEqual([['wake']]);
    expect(route.link.stats).toEqual({ n: 1, bytes: 12 });
  });

  it('reads deep pictures as 16-bit samples, in the colours of the streams it adopted', () => {
    const { route, reply, pictures } = connected();
    route.adopt({ video: { ...VIDEO, depth: 10, colorTrc: 16, colorPrimaries: 9 } });
    reply({ type: 'video', frame: frame() });
    expect(pictures[0]?.yuv).toMatchObject({ space: 709, trc: 16, prim: 9, depth: 10 });
    expect(pictures[0]?.yuv.layout.map((plane) => plane.stride)).toEqual([8, 4, 4]);
  });

  it('takes pictures from the direct stream, whose buffers go back to it, and the end as a last batch', () => {
    const { route, steps, streams, pictures } = connected();
    route.receive({ type: 'link', mode: 'http', url: 'http://127.0.0.1/f' });
    const { data, ...head } = frame();
    const record = (kind: number) => streams[0]?.options.onRecord({ ...head, kind, len: 12 }, data, true);
    record(1);
    expect(pictures[0]?.yuv.recycle).toBe(true);
    record(2);
    expect(steps.at(-1)).toEqual(['message', { type: 'batch', gen: GEN, eof: true, video: [], audio: [] }]);
  });
});

describe('NativeRoute sound', () => {
  it.each([0, 2])('splits interleaved stereo into planes, %i bytes into its buffer', (offset) => {
    const { reply, steps, sounds } = connected();
    const data = pcm([0.25, -0.25, 0.5, -0.5], offset);
    reply({ type: 'audio', audio: { gen: GEN, t: 2, n: 2, rate: 44_100, data } });
    expect(steps).toEqual([['answered']]);
    expect(sounds).toEqual([
      {
        t: 2,
        rate: 44_100,
        planes: [
          [0.25, 0.5],
          [-0.25, -0.5],
        ],
      },
    ]);
  });

  it('is 48 kHz unless the host says otherwise', () => {
    const { reply, sounds } = connected();
    reply({ type: 'audio', audio: { gen: GEN, t: 2, n: 1, data: pcm([0, 0]) } });
    expect(sounds[0]?.rate).toBe(48_000);
  });

  it('drops sound of an older seek unanswered, and sound the player reads again answered', () => {
    const audio = { gen: GEN, t: 2, n: 1, data: pcm([0, 0]) };
    const old = connected();
    old.reply({ type: 'audio', audio: { ...audio, gen: GEN - 1 } });
    expect([old.steps, old.sounds]).toEqual([[], []]);
    const reread = connected({ takesSound: false });
    reread.reply({ type: 'audio', audio });
    expect([reread.steps, reread.sounds]).toEqual([[['answered']], []]);
  });
});

describe('NativeRoute streams', () => {
  it('asks for the tracks there are, then makes the renderer ready for their size', () => {
    const { route, steps } = setup();
    route.adopt({ video: VIDEO, audio: null });
    expect(steps).toEqual([
      ['post', { type: 'config', video: 'soft', audio: 'none' }],
      ['prepare', [1920, 1080]],
    ]);
  });

  it('prepares nothing for a file without a picture', () => {
    const { route, steps } = setup();
    route.adopt({ video: null, audio: { codec: 'aac' } });
    expect(steps).toEqual([['post', { type: 'config', video: 'none', audio: 'soft' }]]);
    expect(route.colour).toEqual({});
  });

  it.each([
    ['scaled down', {}, 'hevc yuv420p + aac · decoded by native ffmpeg · shown at 1920×1080', true],
    ['whole', { width: 3840, height: 2160 }, 'hevc yuv420p + aac · decoded by native ffmpeg', false],
    [
      'converted',
      { width: 3840, height: 2160, pixFmt: 'yuv444p' },
      'hevc yuv444p + aac · decoded by native ffmpeg',
      true,
    ],
  ])('says what is shown of a picture that arrives %s', (_name, size, label, lossy) => {
    const { route } = setup();
    expect(route.describe({ video: { ...VIDEO, ...size }, audio: { codec: 'aac' } }, '')).toEqual({ label, lossy });
  });

  it('passes the messages of the host and the size changes of the view on', () => {
    const { reply, steps } = connected();
    reply({ type: 'message', message: { type: 'refresh' } });
    reply({ type: 'resize' });
    expect(steps).toEqual([['message', { type: 'refresh' }], ['resize']]);
  });
});

describe('NativeRoute steps back', () => {
  const back = (s: ReturnType<typeof setup>, frames = 1, seek = {}) =>
    s.route.seek({ t: s.shown.t - frames / FPS, playing: false, recover: false, ...seek });

  it('asks for more pictures before the target with each miss in a row', () => {
    const s = setup();
    expect([back(s), back(s, 9), back(s, 25)]).toEqual([{ back: 8 }, { back: 16 }, { back: 32 }]);
  });

  it.each(['play', 'scrub'] as const)('starts the run over after %s', (event) => {
    const s = setup();
    back(s);
    s.route.notify(event);
    expect(back(s, 9)).toEqual({ back: 10 });
  });

  it.each([
    ['while playing', { playing: true }],
    ['when the decoder starts over', { recover: true }],
  ])('asks for none %s, which ends the run', (_name, seek) => {
    const s = setup();
    back(s);
    expect(back(s, 9, seek)).toEqual({});
    expect(back(s, 9)).toEqual({ back: 10 });
  });

  it('asks for none while the player keeps no pictures for steps', () => {
    expect(back(setup({ eligible: false }))).toEqual({});
  });
});

describe('NativeRoute connection', () => {
  it('sends commands to the host but keeps used frame buffers', () => {
    const { worker, posted } = connected();
    worker.postMessage({ type: 'more' });
    worker.postMessage({ type: 'recycle', bufs: [] });
    expect(posted).toEqual([{ type: 'more' }]);
  });

  it('tells the host when the direct stream breaks, and closes it when the host asks for a new start', () => {
    const { route, steps, streams } = connected();
    route.receive({ type: 'link', mode: 'ws', url: 'ws://127.0.0.1/f' });
    streams[0]?.options.onClose(new Error('reset'));
    expect(steps).toEqual([['post', { type: 'transport', failed: 'reset' }]]);
    route.receive({ type: 'link', mode: 'ws', url: 'ws://127.0.0.1/f' });
    route.receive({ type: 'transport' });
    expect(streams[1]?.close).toHaveBeenCalledOnce();
    expect(route.link.current).toBeNull();
  });

  it('hands a batch the host sent as a message straight on', () => {
    const { route, steps } = connected();
    route.receive({ type: 'batch', gen: GEN });
    expect(steps).toEqual([['deliver', { type: 'batch', gen: GEN }]]);
  });

  it('takes nothing from the host once disposed, and closes the stream', () => {
    const { route, listeners, streams } = connected();
    route.receive({ type: 'link', mode: 'http', url: 'http://127.0.0.1/f' });
    route.dispose();
    expect(listeners.size).toBe(0);
    expect(streams[0]?.close).toHaveBeenCalledOnce();
  });
});

describe('PageRoute', () => {
  it('delivers the batches of the decoder in the page and adds nothing to a seek', () => {
    const deliver = vi.fn();
    const route = new PageRoute<Batch>({ deliver });
    route.receive({ type: 'batch', gen: 1 });
    route.receive({ type: 'transport' });
    expect(deliver.mock.calls).toEqual([[{ type: 'batch', gen: 1 }]]);
    expect(route.seek()).toEqual({});
    expect(route.traits).toMatchObject({ rendition: null, hosted: false });
    expect(route.cost()).toBe('decode');
  });
});
