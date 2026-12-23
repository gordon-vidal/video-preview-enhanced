import type { HostCommand } from './remote-host';

const FPS = 30;
const FRAMES = 240;
const RATE = 48_000;
const SAMPLES = RATE / FPS;
/** From a seek to its first picture, and from each picture to the next: ffmpeg starting, then decoding. */
const START_MS = 40;
const PICTURE_MS = 4;
/** Pictures one 'more' allows, and the most allowed at once (src/ts/decode/native/native-decoder.ts nativeCredits). */
const BATCH = 8;
const CREDIT_CAP = 16;
const SOURCE = { width: 128, height: 72 };
const HEIGHTS = [36, 72];
/** The frame stream's record: media/engine/frame-stream.ts reads it. */
const HEADER = 40;
const MAGIC = 0x46455056;
const FRAME = 1;
const END = 2;

interface Size {
  readonly width: number;
  readonly height: number;
}

/** One ffmpeg: pictures from the frame it started at. */
interface Run {
  readonly gen: number;
  next: number;
  /** A back lead's pictures come without sound. */
  readonly soundFrom: number;
  credits: number;
  ended: boolean;
}

/** Whole milliseconds, as Matroska stamps its pictures: not the slot's own time. */
const sourceTime = (t: number): number => Math.round(t * 1000) / 1000;

/** I420 whose luma names the frame, at any size. */
function pixels(frame: number, { width, height }: Size): Uint8Array {
  const data = new Uint8Array((width * height * 3) / 2).fill(128);
  for (let y = 0; y < height; y++) data.fill((frame + Math.floor((y * 8) / height)) % 256, y * width, (y + 1) * width);
  return data;
}

/** Interleaved stereo float32. */
function sound(frame: number): Uint8Array {
  const samples = new Float32Array(SAMPLES * 2);
  for (let i = 0; i < SAMPLES; i++) {
    const at = (frame * SAMPLES + i) / RATE;
    samples[i * 2] = 0.25 * Math.sin(2 * Math.PI * 220 * at);
    samples[i * 2 + 1] = 0.25 * Math.sin(2 * Math.PI * 330 * at);
  }
  return new Uint8Array(samples.buffer);
}

function record(
  kind: number,
  gen: number,
  t: number,
  { width, height }: Size,
  payload: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(HEADER + payload.byteLength);
  const head = new DataView(bytes.buffer);
  [MAGIC, kind, gen, width, height, width * height].forEach((word, i) => head.setUint32(i * 4, word, true));
  head.setFloat64(24, t, true);
  head.setUint32(32, payload.byteLength, true);
  head.setInt32(36, Math.round((sourceTime(t) - t) * 1e6), true);
  bytes.set(payload, HEADER);
  return bytes;
}

/**
 * The host's native ffmpeg decoder as its protocol answers (src/ts/decode/native/native-decoder.ts): a constant-rate
 * clip whose pictures take the page's frame stream, by credit and in virtual time, and whose sound comes by message.
 * Once the page reports the stream broken, pictures come by message too.
 */
export class NativeHost {
  private stream: ReadableByteStreamController | null = null;
  private byMessage = false;
  /** The stream broke: nothing is sent until the page's recovery seek. */
  private recovering = false;
  private size: Size = SOURCE;
  private view: Size = SOURCE;
  private run: Run | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    readonly url: string,
    private readonly send: (reply: object) => void,
  ) {}

  /** Whether the page still holds the frame stream. */
  get connected(): boolean {
    return this.stream !== null;
  }

  receive(m: HostCommand): void {
    switch (m.type) {
      case 'open':
        return this.message({ type: 'link', mode: 'http', url: this.url });
      case 'config':
        return this.message({ type: 'configured', video: 'soft', audio: 'soft' });
      case 'more':
        return this.more(m.gen ?? 0);
      case 'seek':
        return this.seek(m);
      case 'view':
        return this.setView(m.w ?? 0, m.h ?? 0);
      case 'transport':
        return this.toMessages();
    }
  }

  /** The page's fetch of the frame stream: the clip opens once it is connected. */
  connect(signal: AbortSignal | null | undefined): Response {
    const body = new ReadableStream({
      type: 'bytes',
      start: (controller) => {
        this.stream = controller;
      },
    });
    signal?.addEventListener('abort', () => this.dropStream(new Error('aborted')));
    this.start(0, 0, 0);
    this.message({ type: 'streams', info: this.info() });
    return new Response(body);
  }

  /** The connection drops under the page. */
  breakStream(): void {
    this.dropStream(new Error('connection lost'));
  }

  private dropStream(error: Error): void {
    const { stream } = this;
    this.stream = null;
    this.stop();
    stream?.error(error);
  }

  private message(m: object): void {
    this.send({ type: 'nd', m });
  }

  private info(): object {
    const colour = { colorSpace: 1, colorTrc: 0, colorPrimaries: 1 };
    const source = { sourceWidth: SOURCE.width, sourceHeight: SOURCE.height, pixFmt: 'yuv420p' };
    return {
      duration: FRAMES / FPS,
      native: true,
      video: { codec: 'h264', ...this.size, ...source, ...colour, format: 0, fps: FPS, bitRate: 0 },
      audio: { codec: 'aac', sampleRate: RATE, channels: 2, sourceRate: RATE, sourceChannels: 2, bitRate: 0 },
    };
  }

  private seek(m: HostCommand): void {
    if (this.recovering !== !!m.recoverTransport) return;
    this.recovering = false;
    const size = this.sizeForView();
    if (size.height !== this.size.height) {
      this.size = size;
      this.message({ type: 'size', ...size });
    }
    const target = Math.min(FRAMES, Math.max(0, Math.floor((m.t ?? 0) * FPS + 1e-6)));
    this.start(m.gen ?? 0, Math.max(0, target - (m.back ?? 0)), target);
    this.message({ type: 'seeked', gen: m.gen });
  }

  /** Larger pictures are due at once, smaller ones at the next seek. */
  private setView(width: number, height: number): void {
    this.view = { width, height };
    if (this.sizeForView().height > this.size.height && !this.recovering) this.message({ type: 'refresh' });
  }

  private sizeForView(): Size {
    const height = HEIGHTS.find((h) => h >= this.view.height) ?? SOURCE.height;
    return { width: (SOURCE.width * height) / SOURCE.height, height };
  }

  private toMessages(): void {
    this.byMessage = this.recovering = true;
    this.stop();
    this.message({ type: 'transport', ...this.size });
  }

  private start(gen: number, next: number, soundFrom: number): void {
    this.stop();
    this.run = { gen, next, soundFrom, credits: 0, ended: false };
    this.produce(START_MS);
  }

  private stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.run = null;
  }

  private more(gen: number): void {
    if (this.recovering || this.run?.gen !== gen) return;
    this.run.credits = Math.min(CREDIT_CAP, this.run.credits + BATCH);
    this.produce(PICTURE_MS);
  }

  private produce(ms: number): void {
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.run?.credits || this.run.ended) return;
      this.next(this.run);
      this.produce(PICTURE_MS);
    }, ms);
  }

  private next(run: Run): void {
    const { gen, next: frame } = run;
    if (frame === FRAMES) {
      run.ended = true;
      if (this.byMessage) this.message({ type: 'batch', gen, eof: true, video: [], audio: [] });
      else this.stream?.enqueue(record(END, gen, 0, { width: 0, height: 0 }, new Uint8Array(0)));
      return;
    }
    run.next++;
    run.credits--;
    const t = frame / FPS;
    if (frame >= run.soundFrom) this.send({ type: 'nda', gen, t, rate: RATE, n: SAMPLES, data: sound(frame) });
    const data = pixels(frame, this.size);
    const { width: w, height: h } = this.size;
    if (this.byMessage) this.send({ type: 'ndv', gen, t, src: sourceTime(t), w, h, ys: w * h, data });
    else this.stream?.enqueue(record(FRAME, gen, t, this.size, data));
  }
}
