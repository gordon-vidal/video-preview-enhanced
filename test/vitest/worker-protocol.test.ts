import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  WORKER_COMMAND_TYPES, describeUnknownWorkerMessage, dispatchWorkerCommand, isWorkerCommand,
  type WorkerCommand, type WorkerCommandHandlers, type WorkerCommandType,
} from '../../media/engine/index';

const SOURCE = readFileSync(new URL('../../media/decoder-worker.js', import.meta.url), 'utf8');

const SAMPLES: { readonly [K in WorkerCommandType]: Extract<WorkerCommand, { type: K }> } = {
  init: { type: 'init', loader: 'libav.js', wasmurl: 'libav.wasm', variant: 'vpe' },
  open: { type: 'open', size: 10 },
  block: { type: 'block', pos: 0, data: new Uint8Array(1) },
  config: { type: 'config', video: 'soft', audio: 'none' },
  more: { type: 'more', gen: 1 },
  seek: { type: 'seek', gen: 2, t: 3 },
  video: { type: 'video', on: true },
  selectAudio: { type: 'selectAudio', id: 1, mode: 'soft' },
  selectSub: { type: 'selectSub', id: null },
  skipNonRef: { type: 'skipNonRef', on: true },
  fastDecode: { type: 'fastDecode', on: false },
  videoMode: { type: 'videoMode' },
  rereadVideo: { type: 'rereadVideo', gen: 1, t: 0 },
  recycle: { type: 'recycle', bufs: [] },
  remoteAudio: { type: 'remoteAudio', id: 1, audio: [] },
  segment: { type: 'segment', sid: 1, gen: 1, mode: 'max', t: 0, start: 0, next: 1 },
  segctl: { type: 'segctl', sid: 1, cancel: true },
};

function handlers(seen: string[]): WorkerCommandHandlers<string> {
  const handler = (type: string) => () => { seen.push(type); return type; };
  return Object.fromEntries(WORKER_COMMAND_TYPES.map((type) => [type, handler(type)])) as unknown as WorkerCommandHandlers<string>;
}

function workerTypes(): Set<string> {
  const start = SOURCE.indexOf('self.onmessage');
  const end = SOURCE.indexOf("// libav.js's loader", start);
  const region = SOURCE.slice(start, end);
  const found = [...region.matchAll(/m\.type === '(\w+)'|case '(\w+)':/g)].map((m) => m[1] ?? m[2] ?? '');
  return new Set(found);
}

async function bootWorker(): Promise<{ posts: unknown[]; send: (data: unknown) => Promise<void> }> {
  const posts: unknown[] = [];
  const self: { postMessage: (m: unknown) => void; onmessage?: (e: { data: unknown }) => void } = {
    postMessage: (m) => { posts.push(m); },
  };
  const context = vm.createContext({ self, performance, MessageChannel, TextDecoder, WebAssembly: (globalThis as Record<string, unknown>)['WebAssembly'], importScripts: () => undefined });
  vm.runInContext(SOURCE, context);
  const send = async (data: unknown): Promise<void> => {
    self.onmessage?.({ data });
    await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
  };
  return { posts, send };
}

describe('worker protocol', () => {
  it('routes every command type to its handler', () => {
    const seen: string[] = [];
    const h = handlers(seen);
    for (const type of WORKER_COMMAND_TYPES) {
      expect(dispatchWorkerCommand(SAMPLES[type], h)).toEqual({ handled: true, value: type });
    }
    expect(seen).toEqual([...WORKER_COMMAND_TYPES]);
  });

  it.each([
    [{ type: 'bogus' }, 'unknown message type "bogus" ignored'],
    [{ type: 7 }, 'message without a string type ignored'],
    [{}, 'message without a string type ignored'],
    [null, 'malformed message (null) ignored'],
    ['seek', 'malformed message (string) ignored'],
    [{ type: 'toString' }, 'unknown message type "toString" ignored'],
  ])('reports %j instead of dropping it', (raw, reason) => {
    const seen: string[] = [];
    expect(isWorkerCommand(raw)).toBe(false);
    expect(describeUnknownWorkerMessage(raw)).toBe(reason);
    expect(dispatchWorkerCommand(raw, handlers(seen))).toEqual({ handled: false, reason });
    expect(seen).toEqual([]);
  });

  it('matches the message types decoder-worker.js handles', () => {
    expect([...workerTypes()].sort()).toEqual([...WORKER_COMMAND_TYPES].sort());
  });
});

describe('decoder-worker.js', () => {
  it.each([
    [{ type: 'bogus' }, 'worker: unknown message type "bogus" ignored'],
    [{ type: 'segment-ctl' }, 'worker: unknown message type "segment-ctl" ignored'],
    [null, 'worker: malformed message null ignored'],
    [{}, 'worker: malformed message object ignored'],
  ])('logs %j and keeps running', async (data, msg) => {
    const { posts, send } = await bootWorker();
    await send(data);
    expect(posts).toContainEqual({ type: 'log', msg });
    expect(posts.filter((p) => (p as { type: string }).type === 'error')).toEqual([]);
  });

  it('still answers a known command', async () => {
    const { posts, send } = await bootWorker();
    await send({ type: 'videoMode' });
    expect(posts).toContainEqual({ type: 'videoMode', video: 'none', error: undefined });
  });
});
