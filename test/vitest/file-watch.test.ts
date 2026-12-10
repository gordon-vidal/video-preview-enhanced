import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { watchFile } from '../../src/ts/file-watch';
import type { DirWatcher, WatchIo } from '../../src/ts/file-watch';

const dir = path.resolve('output');
const file = path.join(dir, 'Clip.mp4');

class FakeWatcher extends EventEmitter implements DirWatcher {
  closes = 0;

  close(): void {
    this.closes++;
  }
}

interface Rig {
  readonly watcher: FakeWatcher;
  readonly fire: (event: string, name: string | null) => void;
  readonly changes: () => number;
  readonly errors: unknown[];
  readonly stats: string[];
  readonly watched: string[];
  readonly sub: { close(): void };
}

const rig = (stat: () => { isDirectory(): boolean } | undefined = () => ({ isDirectory: () => true })): Rig => {
  const watcher = new FakeWatcher();
  let listener: ((event: string, name: string | null) => void) | undefined;
  let changes = 0;
  const errors: unknown[] = [];
  const stats: string[] = [];
  const watched: string[] = [];
  const io: WatchIo = {
    watch(folder, onEvent) {
      watched.push(folder);
      listener = onEvent;
      return watcher;
    },
    statSync(folder, options) {
      expect(options).toEqual({ throwIfNoEntry: false });
      stats.push(folder);
      return stat();
    },
  };
  const sub = watchFile(
    file,
    () => {
      changes++;
    },
    (e) => errors.push(e),
    io,
  );
  return {
    watcher,
    fire: (event, name) => listener?.(event, name),
    changes: () => changes,
    errors,
    stats,
    watched,
    sub,
  };
};

afterEach(() => {
  vi.useRealTimers();
});

describe('watchFile with a fake file system', () => {
  it('watches the parent folder, not the file', () => {
    expect(rig().watched).toEqual([dir]);
  });

  it('reports changes to the file name in any case and ignores other files', () => {
    const r = rig();
    r.fire('change', 'other.mp4');
    r.fire('change', 'clip.mp4');
    r.fire('change', 'CLIP.MP4');
    r.fire('change', 'Clip.mp4.tmp');
    expect(r.changes()).toBe(2);
    expect(r.stats).toEqual([]);
  });

  it('reports a rename of the file (atomic save) after checking the folder is still there', () => {
    const r = rig();
    r.fire('rename', 'Clip.mp4');
    expect(r.changes()).toBe(1);
    expect(r.stats).toEqual([dir]);
    expect(r.watcher.closes).toBe(0);
  });

  it('treats an event without a name as a change of the file', () => {
    const r = rig();
    r.fire('change', null);
    r.fire('change', '');
    expect(r.changes()).toBe(2);
  });

  it('checks the folder at most once a second', () => {
    vi.useFakeTimers({ now: 10_000 });
    const r = rig();
    r.fire('rename', 'a');
    r.fire('rename', 'b');
    vi.setSystemTime(10_999);
    r.fire('rename', null);
    expect(r.stats).toHaveLength(1);
    vi.setSystemTime(11_000);
    r.fire('rename', 'c');
    expect(r.stats).toHaveLength(2);
    expect(r.changes()).toBe(1);
  });

  it.each([
    ['is gone', () => undefined],
    ['is now a file', () => ({ isDirectory: () => false })],
  ])('closes quietly when the folder %s', (_label, stat) => {
    const r = rig(stat);
    r.fire('rename', 'Clip.mp4');
    expect(r.watcher.closes).toBe(1);
    expect(r.changes()).toBe(0);
    expect(r.errors).toEqual([]);
    r.fire('change', 'Clip.mp4');
    expect(r.changes()).toBe(0);
  });

  it('closes and reports when checking the folder fails', () => {
    const err = new Error('EPERM');
    const r = rig(() => {
      throw err;
    });
    r.fire('change', null);
    expect(r.watcher.closes).toBe(1);
    expect(r.errors).toEqual([err]);
    expect(r.changes()).toBe(0);
  });

  it('closes on an event that names an absolute path (Windows folder removal) and ignores the rest of the stream', () => {
    const r = rig();
    const eventName = process.platform === 'win32' ? path.toNamespacedPath(dir) : dir;
    for (let i = 0; i < 50; i++) r.fire('change', eventName);
    r.fire('change', 'Clip.mp4');
    expect(r.watcher.closes).toBe(1);
    expect(r.changes()).toBe(0);
    expect(r.stats).toEqual([]);
    expect(r.errors).toEqual([]);
  });

  it('closes and reports a watcher error once', () => {
    const r = rig();
    const err = new Error('watch failed');
    r.watcher.emit('error', err);
    r.watcher.emit('error', new Error('again'));
    expect(r.errors).toEqual([err]);
    expect(r.watcher.closes).toBe(1);
  });

  it('ignores errors and events after close, and closes the watcher once', () => {
    const r = rig();
    r.sub.close();
    r.sub.close();
    r.watcher.emit('error', new Error('late'));
    r.fire('change', 'Clip.mp4');
    expect(r.watcher.closes).toBe(1);
    expect(r.errors).toEqual([]);
    expect(r.changes()).toBe(0);
  });
});

describe('watchFile on the real file system', () => {
  let tmp = '';

  afterEach(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    tmp = '';
  });

  it('sees the file being written and replaced, and stops after close', async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-watch-'));
    const target = path.join(tmp, 'clip.mp4');
    fs.writeFileSync(target, 'a');
    const onChange = vi.fn();
    const onError = vi.fn();
    const sub = watchFile(target, onChange, onError);
    try {
      fs.writeFileSync(target, 'b');
      await vi.waitFor(() => expect(onChange).toHaveBeenCalled(), { timeout: 5000 });
      onChange.mockClear();
      const temp = path.join(tmp, 'clip.mp4.part');
      fs.writeFileSync(temp, 'c');
      fs.renameSync(temp, target);
      await vi.waitFor(() => expect(onChange).toHaveBeenCalled(), { timeout: 5000 });
    } finally {
      sub.close();
    }
    onChange.mockClear();
    fs.writeFileSync(target, 'd');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(onChange).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });
});
