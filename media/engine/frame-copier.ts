import { frameBytes } from './frame-bytes';
import type { FrameLike } from './types';
import type { YuvFrame } from './video-sink';

export interface PlaneLayout {
  readonly offset: number;
  readonly stride: number;
}

/** The part of a WebCodecs `VideoFrame` a copy to memory reads. */
export interface CopyableFrame extends FrameLike {
  readonly visibleRect: { readonly width: number; readonly height: number } | null;
  readonly colorSpace?: { readonly fullRange?: boolean | null } | null;
  allocationSize(): number;
  copyTo(destination: Uint8Array): Promise<readonly PlaneLayout[]>;
}

export interface CopiedPlanes extends YuvFrame {
  readonly data: Uint8Array;
  readonly layout: readonly PlaneLayout[];
  readonly fullRange: boolean;
  /** The colour matrix the renderer converts with. */
  readonly space: number;
}

/** A decoded picture of the player's queue; its copy to memory replaces `vf` by `yuv`. */
export interface QueuedPicture {
  readonly t: number;
  vf?: CopyableFrame | null;
  yuv?: YuvFrame | null;
  bytes?: number;
  /** Its copy is in flight. */
  spilling?: boolean;
}

export interface FrameCopierOptions {
  /** How many more VideoFrames the queue may hold: hardware decoders stop when all their output surfaces are held. */
  readonly gpuRoom: () => number;
  readonly matrix: (vf: CopyableFrame) => number;
  /** media/playback/codec-utils.ts nv12ToI420. */
  readonly toI420: (
    src: Uint8Array,
    layout: readonly PlaneLayout[],
    width: number,
    height: number,
  ) => Pick<CopiedPlanes, 'data' | 'layout'>;
  /** Called just before `picture` moves to memory. */
  readonly onResize: (picture: QueuedPicture, deltaBytes: number) => void;
  /** A copy ended, well or not: the decoder may have room again. */
  readonly onSettled: () => void;
  readonly log: (message: string) => void;
}

function visibleSize(vf: CopyableFrame): { readonly width: number; readonly height: number } {
  return vf.visibleRect ?? { width: vf.codedWidth, height: vf.codedHeight };
}

/** Copies decoded VideoFrames to memory, so that keeping them does not hold the decoder's output surfaces. */
export class FrameCopier {
  /** This clip's frames cannot be copied: they stay on the GPU. */
  noSpill = false;

  constructor(private readonly options: FrameCopierOptions) {}

  /** The frame's planes in memory; null when they must stay on the GPU. The caller still owns `vf`. */
  copy(vf: CopyableFrame): Promise<CopiedPlanes> | null {
    if (!this.copyable(vf)) return null;
    return this.planes(vf).then((yuv) => {
      if (!yuv) throw new Error('frame closed');
      return yuv;
    });
  }

  /** Copies the queued VideoFrames the decoder has no surface to spare for; `room`: how many may stay. */
  spill(queue: readonly QueuedPicture[], room = this.options.gpuRoom()): void {
    if (this.noSpill) return;
    for (const picture of queue) if (picture.vf && !picture.spilling && room-- <= 0) this.toMemory(picture);
  }

  /** Moves a picture to memory and closes its VideoFrame; one already moving or in memory is left alone. */
  toMemory(picture: QueuedPicture): void {
    const { vf } = picture;
    if (!vf || picture.spilling || !this.copyable(vf)) return;
    picture.spilling = true;
    void this.move(picture, vf);
  }

  private async move(picture: QueuedPicture, vf: CopyableFrame): Promise<void> {
    const { log, onResize, onSettled } = this.options;
    try {
      const yuv = await this.planes(vf);
      if (picture.vf !== vf || !yuv) return;
      onResize(picture, yuv.data.byteLength - frameBytes(picture));
      picture.yuv = yuv;
      picture.bytes = yuv.data.byteLength;
      picture.vf = null;
      vf.close();
    } catch (error) {
      if (vf.format !== null) {
        this.noSpill = true;
        log(`frame copy failed: ${error instanceof Error ? error.message : String(error)}; paused read-ahead limited`);
      }
    } finally {
      picture.spilling = false;
    }
    onSettled();
  }

  private copyable(vf: CopyableFrame): boolean {
    if (this.noSpill) return false;
    const { format, displayWidth, displayHeight } = vf;
    const { width, height } = visibleSize(vf);
    if ((format === 'I420' || format === 'NV12') && width === displayWidth && height === displayHeight) return true;
    this.noSpill = true;
    this.options.log(
      `frames stay on the GPU (${format}, ${width}x${height} shown ${displayWidth}x${displayHeight}); paused read-ahead limited`,
    );
    return false;
  }

  /** null when the frame was closed during the copy. */
  private async planes(vf: CopyableFrame): Promise<CopiedPlanes | null> {
    const { format } = vf;
    const { width, height } = visibleSize(vf);
    const src = new Uint8Array(vf.allocationSize());
    const layout = await vf.copyTo(src);
    if (vf.format === null) return null;
    const planar = format === 'NV12' ? this.options.toI420(src, layout, width, height) : { data: src, layout };
    return { width, height, ...planar, fullRange: !!vf.colorSpace?.fullRange, space: this.options.matrix(vf) };
  }
}
