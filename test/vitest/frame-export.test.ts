import type * as vs from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Core } from '../../src/ts/activation/core';
import { FrameExport, type ExportRange } from '../../src/ts/activation/frame-export';
import * as exclusiveWrite from '../../src/ts/exclusivewrite';
import * as rangecmd from '../../src/ts/rangecmd';
import type { ExportReply, UnifiedViewer, ViewerClip } from '../../src/ts/viewer/ports';

interface Uri {
  readonly scheme: string;
  readonly fsPath: string;
  toString(): string;
}
const uri = (p: string): Uri => ({ scheme: 'file', fsPath: p, toString: () => `file://${p}` });

interface Rig {
  readonly exporter: FrameExport;
  readonly viewer: UnifiedViewer;
  readonly panel: { visible: boolean };
  readonly grabs: AbortSignal[];
  readonly written: string[];
  reply: ExportReply | null;
  close(): void;
}

function rig(): Rig {
  const closing = new AbortController();
  const panel = { visible: true, reveal: () => {} };
  const grabs: AbortSignal[] = [];
  const written: string[] = [];
  const posted: unknown[] = [];
  const fs = {
    readDirectory: async () => [],
    stat: async () => {
      throw Object.assign(new Error('missing'), { code: 'FileNotFound' });
    },
    writeFile: async (u: Uri) => {
      written.push(u.fsPath);
    },
  };
  const vscode = {
    Uri: { file: uri, joinPath: (u: Uri, name: string) => uri(`${u.fsPath}/${name}`) },
    ProgressLocation: { Notification: 15 },
    workspace: { fs },
    window: {
      showInformationMessage: async () => undefined,
      showWarningMessage: async () => undefined,
      showErrorMessage: async () => undefined,
      withProgress: async (
        _o: unknown,
        task: (p: { report(): void }, t: { onCancellationRequested(): { dispose(): void } }) => Promise<void>,
      ) => task({ report: () => {} }, { onCancellationRequested: () => ({ dispose: () => {} }) }),
    },
  };
  const core = {
    vscode,
    switches: { debug: false, exportDir: () => '/out', exportStride: () => undefined },
    modules: { rangecmd, exclusiveWrite },
    log: () => {},
  } as unknown as Core;
  const viewer = {
    panel,
    get disposed() {
      return closing.signal.aborted;
    },
    closed: closing.signal,
    decoderOf: () => null,
    post: (m: unknown) => {
      posted.push(m);
    },
    grabFrame: (_k: number, signal?: AbortSignal): Promise<ExportReply> => {
      if (signal) grabs.push(signal);
      if (r.reply) return Promise.resolve(r.reply);
      return new Promise((resolve) =>
        signal?.addEventListener('abort', () => resolve({ error: 'export cancelled' }), { once: true }),
      );
    },
  } as unknown as UnifiedViewer;
  const exporter = new FrameExport(core, {
    baseNameOf: () => 'clip',
    folderOf: () => uri('/out') as unknown as vs.Uri,
  });
  const r: Rig = { exporter, viewer, panel, grabs, written, reply: null, close: () => closing.abort() };
  return r;
}

const range = { fa: 0, fb: 4, a: 0, b: 4 / 25, fps: 25 } as unknown as ExportRange;
const clip = { id: 'c1', label: 'clip' } as unknown as ViewerClip;

describe('FrameExport', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('stops a running export the moment its viewer closes, without waiting for a timer', async () => {
    const r = rig();
    let ended = false;
    const run = r.exporter.exportRange(r.viewer, clip, range).then(() => {
      ended = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(r.grabs).toHaveLength(1);
    expect(r.grabs[0]?.aborted).toBe(false);
    r.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(r.grabs[0]?.aborted).toBe(true);
    expect(ended).toBe(true);
    await run;
    expect(r.written).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ends a paused export when its hidden viewer closes', async () => {
    const r = rig();
    r.panel.visible = false;
    let ended = false;
    const run = r.exporter.exportRange(r.viewer, clip, range).then(() => {
      ended = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(r.grabs).toHaveLength(0);
    r.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(ended).toBe(true);
    await run;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves no timer or close listener behind when an export finishes on its own', async () => {
    const r = rig();
    r.reply = { error: 'decode failed' };
    const listen = vi.spyOn(r.viewer.closed, 'addEventListener');
    await r.exporter.exportRange(r.viewer, clip, range);
    expect(r.grabs).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    const scope = (listen.mock.calls[0]?.[2] as { signal?: AbortSignal } | undefined)?.signal;
    expect(scope?.aborted).toBe(true);
  });
});
