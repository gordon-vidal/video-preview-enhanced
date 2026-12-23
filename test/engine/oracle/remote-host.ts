/** A command the engine posts to the host's decoder: media/engine/worker-protocol.ts plus the host routes' own. */
export interface HostCommand {
  readonly type: string;
  readonly gen?: number;
  readonly t?: number;
  readonly id?: number;
  readonly from?: number;
  readonly to?: number;
  readonly videoUntil?: number;
  readonly back?: number;
  readonly recoverTransport?: boolean;
  readonly w?: number;
  readonly h?: number;
}

const FPS = 30;
const FRAMES = 240;
const BATCH = 8;
/** The encoder's own keyframes; a seek also starts a new encode, on a keyframe at its target. */
const GOP = 15;

/**
 * The host end of a remote stream (docs/remote.md) as its protocol answers: constant-rate packets from the frame a seek
 * names, and the packets behind a paused picture in pieces the page pulls. The packets carry no pictures; the
 * WebCodecs stand-in (test/engine/fake-webcodecs.ts) names each by its time.
 */
export class RemoteHost {
  private next = 0;
  private encode = 1;
  private start = 0;
  private fill: { readonly id: number; readonly from: number; next: number; readonly to: number } | null = null;

  answer(m: HostCommand): object | null {
    switch (m.type) {
      case 'open':
        return { type: 'streams', info: RemoteHost.info() };
      case 'config':
        return { type: 'configured', video: 'webcodecs', audio: 'none' };
      case 'seek':
        this.start = this.next = Math.max(0, Math.min(FRAMES - 1, Math.floor((m.t ?? 0) * FPS + 1e-6)));
        this.encode++;
        return { type: 'seeked', gen: m.gen, t: this.next / FPS };
      case 'more':
        return this.more(m);
      case 'fill':
        return this.startFill(m.id ?? 0, Math.round((m.from ?? 0) * FPS), Math.round((m.to ?? 0) * FPS));
      case 'fillMore':
        return this.fillPiece();
      case 'fillStop':
        this.fill = null;
        return null;
      default:
        return null;
    }
  }

  private static info(): object {
    return {
      duration: FRAMES / FPS,
      audio: null,
      video: { codec: 'vp8', width: 64, height: 36, fps: FPS },
      remoteStream: { sourceCodec: 'hevc', sourcePixFmt: 'yuv420p', sourceWidth: 64, sourceHeight: 36 },
      transcode: { lossy: false },
    };
  }

  private packet(k: number, start: number, enc: number): object {
    const key = (k - start) % GOP === 0;
    return { kind: 'packet', t: k / FPS, key, idr: key, data: Uint8Array.of(k), enc };
  }

  private more(m: HostCommand): object {
    const until = m.videoUntil === undefined ? FRAMES : Math.min(FRAMES, Math.ceil(m.videoUntil * FPS));
    const video: object[] = [];
    while (video.length < BATCH && this.next < until) video.push(this.packet(this.next++, this.start, this.encode));
    return { type: 'batch', gen: m.gen, eof: this.next >= FRAMES, video, audio: [] };
  }

  private startFill(id: number, from: number, to: number): object | null {
    this.fill = { id, from, next: from, to };
    return this.fillPiece();
  }

  private fillPiece(): object | null {
    const { fill } = this;
    if (!fill) return null;
    const video: object[] = [];
    while (video.length < GOP && fill.next < fill.to) video.push(this.packet(fill.next++, fill.from, 0));
    const done = fill.next >= fill.to;
    if (done) this.fill = null;
    return { type: 'fillBatch', id: fill.id, video, done };
  }
}
