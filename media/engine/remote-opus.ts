import type { Sound } from './packet-cache';
import type { RemoteAudioItem, WorkerEvent } from './worker-protocol';

/** What a batch of the stream holds: Opus to decode, and samples, which come back as they are. */
export type StreamSound = Sound | RemoteAudioItem;

/** The part of a decoder worker the Opus decode talks to. */
export interface OpusWorker {
  postMessage(message: {
    readonly type: 'remoteAudio';
    readonly id: number;
    readonly audio: readonly StreamSound[];
  }): void;
  onmessage: ((event: { readonly data: WorkerEvent }) => void) | null;
  onerror: ((event: { readonly message: string }) => void) | null;
}

/** A decoder start (media/decoder-boot.js bootDecoder): `drop` stops its worker and revokes its blob URLs. */
export interface OpusBoot {
  readonly promise: Promise<{ readonly worker: OpusWorker }>;
  drop(): void;
}

export interface RemoteOpusOptions {
  readonly boot: () => OpusBoot;
  readonly log: (message: string) => void;
}

interface PendingDecode {
  readonly resolve: (audio: readonly unknown[]) => void;
  readonly reject: (error: Error) => void;
}

/** The Opus sound of a Live transcode stream, decoded by a worker of its own that starts with the first packet. */
export class RemoteOpusDecoder {
  private boot: OpusBoot | null = null;
  private ready: Promise<OpusWorker> | null = null;
  private readonly pending = new Map<number, PendingDecode>();
  private lastId = 0;
  private logged = false;
  private disposed = false;

  constructor(private readonly options: RemoteOpusOptions) {}

  /** The items with their Opus packets decoded to samples; none once disposed. */
  async decode(audio: readonly StreamSound[]): Promise<readonly unknown[]> {
    if (this.disposed) return [];
    this.ready ??= this.start();
    const worker = await this.ready;
    if (this.disposed) return [];
    return new Promise((resolve, reject) => {
      const id = ++this.lastId;
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ type: 'remoteAudio', id, audio });
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.boot?.drop();
    for (const { resolve } of this.takePending()) resolve([]);
  }

  private start(): Promise<OpusWorker> {
    this.boot = this.options.boot();
    return this.boot.promise.then(({ worker }) => {
      worker.onmessage = (event) => this.receive(event.data);
      worker.onerror = (event) => {
        for (const { reject } of this.takePending()) reject(new Error(event.message));
      };
      return worker;
    });
  }

  private receive(m: WorkerEvent): void {
    if ((m.type !== 'remoteAudio' && m.type !== 'error') || m.id === undefined) return;
    const pending = this.pending.get(m.id);
    if (!pending) return;
    this.pending.delete(m.id);
    if (m.type === 'error') {
      pending.reject(new Error(m.message));
      return;
    }
    if (!this.logged) this.options.log('remote sound: Opus decoded by the built-in decoder');
    this.logged = true;
    pending.resolve(m.audio);
  }

  private takePending(): PendingDecode[] {
    const taken = [...this.pending.values()];
    this.pending.clear();
    return taken;
  }
}
