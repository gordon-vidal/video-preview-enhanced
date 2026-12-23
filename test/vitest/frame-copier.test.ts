import { describe, expect, it, vi } from 'vitest';
import { FrameCopier } from '../../media/engine/index';
import type { CopyableFrame, PlaneLayout, QueuedPicture } from '../../media/engine/frame-copier';
import { codecUtils } from '../../media/playback/index';

const LAYOUT: readonly PlaneLayout[] = [
  { offset: 0, stride: 4 },
  { offset: 8, stride: 2 },
  { offset: 10, stride: 2 },
];

/** A 4x2 VideoFrame whose copy ends when the test says so. */
class FakeFrame implements CopyableFrame {
  readonly timestamp = 0;
  readonly codedWidth = 4;
  readonly codedHeight = 2;
  readonly displayHeight = 2;
  readonly visibleRect = null;
  readonly colorSpace = { fullRange: true };
  closes = 0;
  copies = 0;
  finish!: (layout?: readonly PlaneLayout[]) => void;
  fail!: (error: Error) => void;
  constructor(
    public format: string | null = 'I420',
    readonly displayWidth = 4,
  ) {}
  allocationSize(): number {
    return 12;
  }
  copyTo(destination: Uint8Array): Promise<readonly PlaneLayout[]> {
    this.copies++;
    for (let i = 0; i < destination.length; i++) destination[i] = i;
    return new Promise((resolve, reject) => {
      this.finish = (layout = LAYOUT) => resolve(layout);
      this.fail = reject;
    });
  }
  clone(): FakeFrame {
    return new FakeFrame(this.format, this.displayWidth);
  }
  close(): void {
    this.closes++;
    this.format = null;
  }
}

type GpuPicture = QueuedPicture & { readonly vf: FakeFrame };
const picture = (t = 0, vf = new FakeFrame()): GpuPicture => ({ t, vf });

function setup(gpuRoom = 0) {
  let settled = () => {};
  /** Resolves with the next end of a copy. */
  const nextSettled = () =>
    new Promise<void>((resolve) => {
      settled = resolve;
    });
  const onSettled = vi.fn(() => settled());
  const onResize = vi.fn();
  const log = vi.fn();
  const copier = new FrameCopier({
    gpuRoom: () => gpuRoom,
    matrix: () => 601,
    toI420: codecUtils.nv12ToI420,
    onResize,
    onSettled,
    log,
  });
  return { copier, onSettled, onResize, log, nextSettled };
}

describe('FrameCopier.toMemory', () => {
  it('replaces the VideoFrame by its planes and closes it once', async () => {
    const { copier, onResize, onSettled, nextSettled } = setup();
    const p = picture();
    const { vf } = p;
    const done = nextSettled();
    copier.toMemory(p);
    copier.toMemory(p);
    expect([p.spilling, vf.copies]).toEqual([true, 1]);
    vf.finish();
    await done;
    expect(p).toMatchObject({ vf: null, bytes: 12, spilling: false });
    expect(p.yuv).toMatchObject({ width: 4, height: 2, layout: LAYOUT, fullRange: true, space: 601 });
    expect(onResize.mock.calls).toEqual([[p, 0]]);
    expect([vf.closes, onSettled.mock.calls.length]).toEqual([1, 1]);
  });

  it('turns NV12 into I420', async () => {
    const { copier, nextSettled } = setup();
    const p = picture(0, new FakeFrame('NV12'));
    const done = nextSettled();
    copier.toMemory(p);
    p.vf.finish([
      { offset: 0, stride: 4 },
      { offset: 8, stride: 4 },
    ]);
    await done;
    expect(p.yuv?.data).toEqual(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 9, 11]));
  });

  it('drops the copy of a frame closed in the middle of it, and still copies later ones', async () => {
    const { copier, onSettled, onResize, nextSettled } = setup();
    const closed = picture();
    copier.toMemory(closed);
    closed.vf.close();
    closed.vf.finish();
    const next = picture(1);
    const done = nextSettled();
    copier.toMemory(next);
    next.vf.finish();
    await done;
    expect([closed.yuv, closed.spilling, closed.vf.closes]).toEqual([undefined, false, 1]);
    expect([onResize.mock.calls.length, onSettled.mock.calls.length, copier.noSpill]).toEqual([1, 1, false]);
  });

  it('a copy that fails because its frame was closed says nothing about the clip', async () => {
    const { copier, log, nextSettled } = setup();
    const p = picture();
    const done = nextSettled();
    copier.toMemory(p);
    p.vf.close();
    p.vf.fail(new Error('closed'));
    await done;
    expect([copier.noSpill, log.mock.calls.length, p.spilling]).toEqual([false, 0, false]);
  });

  it('after a failed copy of an open frame the pictures stay on the GPU', async () => {
    const { copier, log, nextSettled } = setup();
    const p = picture();
    const { vf } = p;
    const done = nextSettled();
    copier.toMemory(p);
    vf.fail(new Error('no memory'));
    await done;
    expect([copier.noSpill, p.vf, vf.closes, p.spilling]).toEqual([true, vf, 0, false]);
    expect(log).toHaveBeenCalledWith('frame copy failed: no memory; paused read-ahead limited');
    const later = picture(1);
    copier.toMemory(later);
    expect([later.vf.copies, later.spilling]).toEqual([0, undefined]);
  });

  it.each([
    ['a format without planes', new FakeFrame('BGRA')],
    ['a picture shown at another size', new FakeFrame('I420', 8)],
  ])('keeps %s on the GPU and says so once', (_, vf) => {
    const { copier, log } = setup();
    copier.toMemory(picture(0, vf));
    copier.toMemory(picture(1, vf));
    expect([copier.noSpill, vf.copies, log.mock.calls.length]).toEqual([true, 0, 1]);
  });
});

describe('FrameCopier.spill', () => {
  it('copies the VideoFrames beyond the room left, not counting those already copying or in memory', () => {
    const { copier } = setup(2);
    const queue = [0, 1, 2, 3, 4].map((t) => picture(t));
    const [first, , , , last] = queue;
    if (!first || !last) throw new Error('empty queue');
    copier.toMemory(first);
    const inMemory: QueuedPicture = { t: 5, vf: null };
    copier.spill([...queue, inMemory]);
    expect(queue.map((p) => p.vf.copies)).toEqual([1, 0, 0, 1, 1]);
    copier.spill(queue);
    expect(last.vf.copies).toBe(1);
  });

  it('copies the whole queue when other holders used up the room', () => {
    const { copier } = setup(-1);
    const queue = [picture(0), picture(1)];
    copier.spill(queue);
    expect(queue.map((p) => p.vf.copies)).toEqual([1, 1]);
  });

  it('leaves a clip whose frames cannot be copied alone', () => {
    const { copier } = setup();
    copier.noSpill = true;
    const p = picture();
    copier.spill([p]);
    expect(p.vf.copies).toBe(0);
  });
});

describe('FrameCopier.copy', () => {
  it('gives the planes and leaves the frame to its owner', async () => {
    const { copier, onSettled } = setup();
    const vf = new FakeFrame();
    const copy = copier.copy(vf);
    vf.finish();
    expect(await copy).toMatchObject({ width: 4, height: 2, space: 601 });
    expect([vf.closes, onSettled.mock.calls.length]).toEqual([0, 0]);
  });

  it('rejects when the frame is closed in the middle, and gives null for one that must stay on the GPU', async () => {
    const { copier } = setup();
    const vf = new FakeFrame();
    const copy = copier.copy(vf);
    vf.close();
    vf.finish();
    await expect(copy).rejects.toThrow('frame closed');
    expect(copier.copy(new FakeFrame('BGRA'))).toBeNull();
  });
});
