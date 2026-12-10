interface ChunkInit {
  readonly type: 'key' | 'delta';
  readonly timestamp: number;
  readonly data: Uint8Array;
}

class FakeEncodedVideoChunk implements ChunkInit {
  readonly type: ChunkInit['type'];
  readonly timestamp: number;
  readonly data: Uint8Array;

  constructor(init: ChunkInit) {
    this.type = init.type;
    this.timestamp = init.timestamp;
    this.data = new Uint8Array(init.data);
  }
}

class FakeVideoFrame {
  readonly codedWidth = 64;
  readonly codedHeight = 36;
  private closed = false;

  constructor(
    source: number | FakeVideoFrame,
    private readonly live: Set<FakeVideoFrame>,
    readonly displayWidth = 64,
    readonly displayHeight = 36,
    readonly colorSpace = { matrix: 'bt709', fullRange: false },
  ) {
    if (source instanceof FakeVideoFrame) source.checkOpen();
    this.timestamp = typeof source === 'number' ? source : source.timestamp;
    live.add(this);
  }

  readonly timestamp: number;
  get format() {
    return this.closed ? null : 'I420';
  }

  allocationSize() {
    this.checkOpen();
    return (this.codedWidth * this.codedHeight * 3) / 2;
  }

  async copyTo(destination: Uint8Array) {
    const size = this.allocationSize();
    if (destination.byteLength < size) throw new TypeError('VideoFrame destination is too small');
    destination.fill(0, 0, size);
    // Stamps the picture into its luma plane so a test can tell which one reached the renderer.
    new DataView(destination.buffer, destination.byteOffset, 8).setFloat64(0, this.timestamp, true);
    const stride = this.codedWidth;
    const ySize = stride * this.codedHeight;
    return [
      { offset: 0, stride },
      { offset: ySize, stride: stride / 2 },
      { offset: (ySize * 5) / 4, stride: stride / 2 },
    ];
  }

  clone() {
    return new FakeVideoFrame(this, this.live, this.displayWidth, this.displayHeight, this.colorSpace);
  }

  close() {
    this.closed = true;
    this.live.delete(this);
  }

  private checkOpen() {
    if (this.closed) throw invalidState();
  }
}

interface DecoderOptions {
  readonly supported?: boolean;
  readonly latencyMs?: number;
  // Delay between accepting a chunk (decodeQueueSize drops) and its output, as a real codec may have.
  readonly outputDelayMs?: number;
  readonly reorderDepth?: number;
  readonly matrix?: 'bt709' | 'smpte170m';
  readonly failAtChunk?: number;
  readonly shouldFail?: (chunk: FakeEncodedVideoChunk) => boolean;
  readonly beforeFlush?: () => Promise<void> | undefined;
  readonly dispatchOutput?: (frame: FakeVideoFrame, deliver: () => void) => void;
}

interface DecoderCallbacks {
  readonly output: (frame: FakeVideoFrame) => void;
  readonly error: (error: DOMException) => void;
}

interface Flush {
  readonly kind: 'flush';
  readonly resolve: () => void;
  readonly reject: (error: DOMException) => void;
}

type Work = { readonly kind: 'decode'; readonly chunk: FakeEncodedVideoChunk } | Flush;
type DecoderState = 'unconfigured' | 'configured' | 'closed';

interface DecoderConfig {
  readonly codec: string;
}

function checkConfig(config: unknown): asserts config is DecoderConfig {
  const codec = (config as { codec?: unknown } | null)?.codec;
  if (typeof codec !== 'string' || !codec.trim()) throw new TypeError('Invalid VideoDecoderConfig: codec is required');
}

function supports(options: DecoderOptions) {
  return options.supported ?? true;
}

function invalidState() {
  return new DOMException('Invalid codec state', 'InvalidStateError');
}

class FakeVideoDecoder {
  private currentState: DecoderState = 'unconfigured';
  private needKey = true;
  private readonly work: Work[] = [];
  private readonly outputs: number[] = [];
  private readonly flushes = new Set<Flush>();
  private queued = 0;
  private received = 0;
  private emitted = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private draining = false;
  private dequeueScheduled = false;
  private readonly outputTimers = new Set<ReturnType<typeof setTimeout>>();
  ondequeue: (() => void) | null = null;

  constructor(
    private readonly callbacks: DecoderCallbacks,
    private readonly options: DecoderOptions,
    private readonly makeFrame: (timestamp: number) => FakeVideoFrame,
  ) {}

  get state() {
    return this.currentState;
  }
  get decodeQueueSize() {
    return this.queued;
  }
  get pendingFlushes() {
    return this.flushes.size;
  }
  get decoded() {
    return this.emitted;
  }

  configure(config: DecoderConfig) {
    this.checkNotClosed();
    checkConfig(config);
    this.currentState = 'configured';
    this.needKey = true;
    if (supports(this.options)) return;
    queueMicrotask(() => {
      if (this.state === 'closed') return;
      const error = new DOMException('Unsupported configuration', 'NotSupportedError');
      this.stop('closed', error);
      this.callbacks.error(error);
    });
  }

  decode(chunk: FakeEncodedVideoChunk) {
    if (this.state !== 'configured') throw invalidState();
    if (this.needKey && chunk.type !== 'key') throw new DOMException('Key chunk required', 'DataError');
    this.needKey = false;
    this.queued++;
    this.work.push({ kind: 'decode', chunk });
    this.schedule();
  }

  flush(): Promise<void> {
    if (this.state !== 'configured') return Promise.reject(invalidState());
    this.needKey = true;
    return new Promise((resolve, reject) => {
      const flush: Flush = { kind: 'flush', resolve, reject };
      this.flushes.add(flush);
      this.work.push(flush);
      this.schedule();
    });
  }

  reset() {
    this.stop('unconfigured', new DOMException('Decoding aborted', 'AbortError'));
  }

  close() {
    this.stop('closed', new DOMException('Decoding aborted', 'AbortError'));
  }

  private checkNotClosed() {
    if (this.state === 'closed') throw invalidState();
  }

  private stop(state: DecoderState, error: DOMException) {
    this.checkNotClosed();
    this.currentState = state;
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const timer of this.outputTimers) clearTimeout(timer);
    this.outputTimers.clear();
    this.draining = false;
    this.work.length = 0;
    this.outputs.length = 0;
    if (this.queued) this.scheduleDequeue();
    this.queued = 0;
    for (const flush of this.flushes) flush.reject(error);
    this.flushes.clear();
  }

  private scheduleDequeue() {
    if (this.dequeueScheduled) return;
    this.dequeueScheduled = true;
    queueMicrotask(() => {
      this.dequeueScheduled = false;
      this.ondequeue?.();
    });
  }

  private schedule() {
    const next = this.work[0];
    if (this.timer !== undefined || this.draining || !next) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (next.kind === 'flush') void this.drain(next);
      else this.processChunk(next.chunk);
    }, this.options.latencyMs ?? 0);
  }

  private processChunk(chunk: FakeEncodedVideoChunk) {
    this.work.shift();
    this.queued--;
    this.scheduleDequeue();
    if (++this.received === this.options.failAtChunk || this.options.shouldFail?.(chunk)) {
      const error = new DOMException('Decoding error.', 'EncodingError');
      this.stop('closed', error);
      this.callbacks.error(error);
      return;
    }
    this.emitted++;
    this.outputs.push(chunk.timestamp);
    this.outputs.sort((a, b) => a - b);
    if (this.outputs.length > (this.options.reorderDepth ?? 0)) this.emitLater();
    this.schedule();
  }

  private async drain(flush: Flush) {
    this.draining = true;
    if (this.options.beforeFlush) await this.options.beforeFlush();
    while (this.flushes.has(flush) && this.outputs.length) this.emitFrame();
    if (!this.flushes.delete(flush)) return;
    this.draining = false;
    this.work.shift();
    flush.resolve();
    this.schedule();
  }

  private emitLater() {
    const delay = this.options.outputDelayMs;
    if (delay === undefined) {
      this.emitFrame();
      return;
    }
    const timer = setTimeout(() => {
      this.outputTimers.delete(timer);
      this.emitFrame();
    }, delay);
    this.outputTimers.add(timer);
  }

  private emitFrame() {
    const timestamp = this.outputs.shift();
    if (timestamp === undefined) return;
    const frame = this.makeFrame(timestamp);
    if (this.options.dispatchOutput) this.options.dispatchOutput(frame, () => this.callbacks.output(frame));
    else this.callbacks.output(frame);
  }
}

export function createFakeWebCodecs(options: DecoderOptions = {}) {
  const liveFrames = new Set<FakeVideoFrame>();
  const decoders: FakeVideoDecoder[] = [];
  return {
    liveFrames,
    decoders,
    EncodedVideoChunk: FakeEncodedVideoChunk,
    VideoFrame: class extends FakeVideoFrame {
      constructor(source: FakeVideoFrame, init: { displayWidth?: number; displayHeight?: number } = {}) {
        super(
          source,
          liveFrames,
          init.displayWidth ?? source.displayWidth,
          init.displayHeight ?? source.displayHeight,
          source.colorSpace,
        );
      }
    },
    VideoDecoder: class extends FakeVideoDecoder {
      static async isConfigSupported(config: DecoderConfig) {
        checkConfig(config);
        return { supported: supports(options), config: { ...config } };
      }

      constructor(callbacks: DecoderCallbacks) {
        const colorSpace = { matrix: options.matrix ?? 'bt709', fullRange: false };
        super(callbacks, options, (timestamp) => new FakeVideoFrame(timestamp, liveFrames, 64, 36, colorSpace));
        decoders.push(this);
      }
    },
  };
}
