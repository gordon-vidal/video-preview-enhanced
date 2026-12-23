import { describe, expect, it, vi } from 'vitest';
import { NativeLink } from '../../media/engine/index';
import type { FrameRecordHead, FrameStreamHandle, FrameStreamOptions } from '../../media/engine/frame-stream';
import type { LinkCommand } from '../../media/engine/native-link';

class FakeStream implements FrameStreamHandle {
  readonly recycled: unknown[] = [];
  closes = 0;
  constructor(readonly options: FrameStreamOptions) {}
  close(): void {
    this.closes++;
  }
  recycle(buf: ArrayBuffer | null | undefined): void {
    this.recycled.push(buf);
  }
}

const head = (kind: number, gen = 3): FrameRecordHead => ({ kind, gen, w: 4, h: 2, ys: 8, t: 1.5, len: 12, src: 1.48 });
const data = new Uint8Array(12);

function setup() {
  const streams: FakeStream[] = [];
  const calls = { onFrame: vi.fn(), onEnd: vi.fn(), onFailed: vi.fn(), log: vi.fn() };
  const link = new NativeLink({
    openStream: (options) => {
      const stream = new FakeStream(options);
      streams.push(stream);
      return stream;
    },
    ...calls,
  });
  const open = (mode: 'http' | 'ws' = 'http') => {
    link.open({ mode, url: 'http://127.0.0.1/f' });
    const stream = streams.at(-1);
    if (!stream) throw new Error('no stream opened');
    return stream;
  };
  return { link, open, ...calls };
}

/** The host's native decoder, with the listeners it still has. */
function host() {
  const listeners = new Set<(reply: string) => void>();
  const posted: LinkCommand[] = [];
  const native = {
    onReply: (listener: (reply: string) => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    post: (command: LinkCommand) => void posted.push(command),
  };
  return { native, listeners, posted };
}

describe('NativeLink frames', () => {
  it('hands on the frames of its stream and the end of a generation', () => {
    const { link, open, onFrame, onEnd, log } = setup();
    expect(link.current).toBeNull();
    const stream = open('ws');
    expect(link.current).toBe(stream);
    stream.options.onOpen();
    stream.options.onRecord(head(1), data, true);
    stream.options.onRecord(head(2, 4), new Uint8Array(0), true);
    stream.options.onRecord(head(9), data, true);
    expect(onFrame.mock.calls).toEqual([[{ gen: 3, t: 1.5, src: 1.48, w: 4, h: 2, ys: 8, data }, true]]);
    expect(onEnd.mock.calls).toEqual([[4]]);
    expect(log).toHaveBeenCalledWith('engine: native frames over ws');
  });

  it('a new stream closes the old one, whose late callbacks reach nothing', () => {
    const { link, open, onFrame, onEnd, onFailed, log } = setup();
    const old = open();
    const now = open();
    old.options.onOpen();
    old.options.onRecord(head(1), data, true);
    old.options.onRecord(head(2), data, true);
    old.options.onClose(new Error('late'));
    expect([old.closes, now.closes, link.current]).toEqual([1, 0, now]);
    for (const call of [onFrame, onEnd, onFailed, log]) expect(call).not.toHaveBeenCalled();
  });

  it('asks for frames by message once when the stream breaks', () => {
    const { link, open, onFailed, log } = setup();
    const stream = open();
    stream.options.onClose(new Error('frame stream ended'));
    stream.options.onClose(new Error('again'));
    expect(link.current).toBeNull();
    expect(onFailed.mock.calls).toEqual([['frame stream ended']]);
    expect(log).toHaveBeenCalledWith('engine: frame stream failed (frame stream ended); frames by message');
  });

  it('asks for frames by message when no stream can be opened', () => {
    const onFailed = vi.fn();
    const link = new NativeLink({
      openStream: () => {
        throw new Error('fetch is not available');
      },
      onFrame: vi.fn(),
      onEnd: vi.fn(),
      onFailed,
      log: vi.fn(),
    });
    link.open({ mode: 'http', url: 'x' });
    expect([link.current, onFailed.mock.calls]).toEqual([null, [['fetch is not available']]]);
  });

  it('counts frames from the first one on, and from zero after a reset', () => {
    const { link } = setup();
    expect(link.stats).toBeNull();
    link.count(10);
    link.count(5);
    expect(link.stats).toEqual({ n: 2, bytes: 15 });
    link.stats = { n: 0, bytes: 0 };
    link.count(7);
    expect(link.stats).toEqual({ n: 1, bytes: 7 });
  });
});

describe('NativeLink commands', () => {
  it('sends commands to the host but keeps frame buffers for the open stream', () => {
    const { link, open } = setup();
    const { native, posted } = host();
    const worker = link.connect(native, vi.fn());
    const buf = new ArrayBuffer(4);
    worker.postMessage({ type: 'recycle', bufs: [buf] });
    const stream = open();
    worker.postMessage({ type: 'recycle', bufs: [buf] });
    worker.postMessage({ type: 'more' });
    expect(posted).toEqual([{ type: 'more' }]);
    expect(stream.recycled).toEqual([buf]);
  });

  it('terminating the worker closes the stream', () => {
    const { link, open, onFailed } = setup();
    const worker = link.connect(host().native, vi.fn());
    const stream = open();
    worker.terminate();
    stream.options.onClose(new Error('late'));
    expect([stream.closes, link.current]).toEqual([1, null]);
    expect(onFailed).not.toHaveBeenCalled();
  });

  it('dispose in the middle of a stream closes it, stops listening and drops what still arrives', () => {
    const { link, open, onFrame, onFailed } = setup();
    const { native, listeners } = host();
    const onReply = vi.fn();
    link.connect(native, onReply);
    const stream = open();
    for (const listener of listeners) listener('a');
    link.dispose();
    link.dispose();
    stream.options.onRecord(head(1), data, true);
    stream.options.onClose(new Error('late'));
    expect([stream.closes, listeners.size]).toEqual([1, 0]);
    expect(onReply.mock.calls).toEqual([['a']]);
    expect(onFrame).not.toHaveBeenCalled();
    expect(onFailed).not.toHaveBeenCalled();
  });

  it('connecting again leaves one listener', () => {
    const { link } = setup();
    const { native, listeners } = host();
    link.connect(native, vi.fn());
    link.connect(native, vi.fn());
    expect(listeners.size).toBe(1);
  });
});
