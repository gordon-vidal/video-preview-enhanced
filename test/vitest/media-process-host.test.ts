import { EventEmitter } from 'node:events';
import * as os from 'node:os';
import { PassThrough, type Readable } from 'node:stream';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { NodeMediaProcessHost, nodeMediaProcessHost } from '../../src/ts/platform/process/media-process-host';
import type { MediaProcess, MediaProcessHost, MediaSpawnSpec } from '../../src/ts/platform/process/media-process-host';
import type { Spawn } from '../../src/ts/process-runner';

const NODE = process.execPath;

function node(script: string, extra: Partial<MediaSpawnSpec> = {}): MediaSpawnSpec {
  return { command: NODE, args: ['-e', script], ...extra };
}

function collect(stream: Readable | null | undefined): Promise<string> {
  if (!stream) return Promise.reject(new Error('no stream'));
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

interface Ended {
  readonly events: readonly string[];
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

function ended(proc: MediaProcess): Promise<Ended> {
  const events: string[] = [];
  return new Promise((resolve, reject) => {
    proc.once('error', reject);
    proc.once('exit', () => {
      events.push('exit');
    });
    proc.once('close', (code, signal) => {
      events.push('close');
      resolve({ events, code, signal });
    });
  });
}

describe('nodeMediaProcessHost (real processes)', () => {
  it('spawns a child with its pipes, start time and exit-before-close order', async () => {
    const before = Date.now();
    const proc = nodeMediaProcessHost.spawn(
      node("process.stdout.write('out'); process.stderr.write('err'); process.exitCode = 3;", {
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
    expect(proc.pid).toBeTypeOf('number');
    expect(proc.startedAt).toBeGreaterThanOrEqual(before);
    expect(proc.startedAt).toBeLessThanOrEqual(Date.now());
    expect(proc.stdin).toBeNull();
    const [out, err, end] = await Promise.all([collect(proc.stdout), collect(proc.stderr), ended(proc)]);
    expect(out).toBe('out');
    expect(err).toBe('err');
    expect(end).toEqual({ events: ['exit', 'close'], code: 3, signal: null });
    expect(proc.exitCode).toBe(3);
    expect(proc.killed).toBe(false);
  });

  it('carries an extra fd 3 pipe in stdio[3]', async () => {
    const proc = nodeMediaProcessHost.spawn(
      node("require('fs').writeSync(3, 'pts:42');", { stdio: ['ignore', 'pipe', 'pipe', 'pipe'] }),
    );
    expect(proc.stdio).toHaveLength(4);
    proc.stdout?.resume();
    proc.stderr?.resume();
    const [fd3, end] = await Promise.all([collect(proc.stdio[3] as Readable), ended(proc)]);
    expect(fd3).toBe('pts:42');
    expect(end.code).toBe(0);
  });

  it('writes stdin through to the child', async () => {
    const proc = nodeMediaProcessHost.spawn(node('process.stdin.pipe(process.stdout);'));
    const out = collect(proc.stdout);
    proc.stdin?.end('frame-request');
    expect(await out).toBe('frame-request');
    expect((await ended(proc)).code).toBe(0);
  });

  it('passes env and cwd to the child', async () => {
    const cwd = process.cwd();
    const proc = nodeMediaProcessHost.spawn(
      node("process.stdout.write(process.env.VPE_MEDIA_HOST + '|' + process.cwd());", {
        env: { ...process.env, VPE_MEDIA_HOST: 'on' },
        cwd,
      }),
    );
    expect(await collect(proc.stdout)).toBe(`on|${cwd}`);
  });

  it('kills with Node semantics: killed flag, then exit and close', async () => {
    const proc = nodeMediaProcessHost.spawn(
      node('setInterval(() => {}, 1000);', { stdio: ['ignore', 'pipe', 'pipe'] }),
    );
    const end = ended(proc);
    expect(proc.kill()).toBe(true);
    expect(proc.killed).toBe(true);
    const result = await end;
    expect(result.events).toEqual(['exit', 'close']);
    expect(result.signal).toBe('SIGTERM');
    expect(proc.exitCode).toBeNull();
  });

  it('reports a missing command through the error event, with no pid', async () => {
    const proc = nodeMediaProcessHost.spawn({
      command: 'vpe-no-such-command-for-media-host',
      args: [],
      lowerPriority: true,
    });
    expect(proc.pid).toBeUndefined();
    const error = await new Promise<Error>((resolve) => {
      proc.once('error', resolve);
    });
    expect((error as NodeJS.ErrnoException).code).toBe('ENOENT');
  });

  it('lowers priority of a live child without changing its behaviour', async () => {
    const proc = nodeMediaProcessHost.spawn(
      node("process.stdin.on('end', () => process.stdout.write('low')).resume();", { lowerPriority: true }),
    );
    const closed = new Promise<void>((resolve) => {
      proc.once('close', () => resolve());
    });
    try {
      const pid = proc.pid;
      if (pid === undefined) throw new Error('no pid');
      expect(os.getPriority(pid)).toBe(os.constants.priority.PRIORITY_BELOW_NORMAL);
      // A below-normal Windows child starves for 15 s+ on a saturated CPU (parallel verify:fast); only the wait needs normal priority.
      try {
        os.setPriority(pid, os.constants.priority.PRIORITY_NORMAL);
      } catch {
        /* POSIX cannot raise it back; nice does not starve */
      }
      const out = collect(proc.stdout);
      proc.stdin?.end();
      expect(await out).toBe('low');
    } finally {
      proc.stdin?.end();
      if (proc.exitCode === null && proc.signalCode === null) proc.kill();
      await closed;
    }
  });
});

describe('NodeMediaProcessHost (injected spawn)', () => {
  function rig() {
    const child = Object.assign(new EventEmitter(), { pid: 7 }) as unknown as ChildProcess;
    const spawn = vi.fn<Spawn>(() => child);
    const lower = vi.fn((_child: ChildProcess) => {});
    return { child, spawn, lower, host: new NodeMediaProcessHost(spawn, lower) };
  }

  it('spawns hidden with only the options the spec sets, and returns the child itself', () => {
    const { child, spawn, lower, host } = rig();
    const proc = host.spawn({ command: 'ffmpeg', args: ['-i', 'in.mp4'] });
    expect(proc).toBe(child);
    expect(spawn).toHaveBeenCalledWith('ffmpeg', ['-i', 'in.mp4'], { windowsHide: true } satisfies SpawnOptions);
    expect(lower).not.toHaveBeenCalled();
  });

  it('forwards stdio, env and cwd and lowers priority on request', () => {
    const { child, spawn, lower, host } = rig();
    const env = { PATH: '/bin' };
    host.spawn({
      command: 'ffmpeg',
      args: [],
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
      env,
      cwd: '/tmp',
      lowerPriority: true,
    });
    expect(spawn).toHaveBeenCalledWith('ffmpeg', [], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
      env,
      cwd: '/tmp',
    });
    expect(lower).toHaveBeenCalledWith(child);
  });
});

/** A scripted stand-in for MediaProcess: the shape tests of stream callers will drive. */
class FakeMediaProcess extends EventEmitter implements MediaProcess {
  readonly pid = 99;
  readonly stdin = null;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdio = [null, this.stdout, this.stderr] as const;
  readonly startedAt = 1000;
  exitCode: number | null = null;
  killed = false;
  readonly kills: (NodeJS.Signals | number | undefined)[] = [];

  kill(signal?: NodeJS.Signals | number): boolean {
    this.kills.push(signal);
    this.killed = true;
    return true;
  }

  finish(code: number): void {
    this.exitCode = code;
    this.emit('exit', code, null);
    this.stdout.end();
    this.stderr.end();
    this.emit('close', code, null);
  }
}

class FakeMediaProcessHost implements MediaProcessHost {
  readonly specs: MediaSpawnSpec[] = [];
  readonly procs: FakeMediaProcess[] = [];

  spawn(spec: MediaSpawnSpec): MediaProcess {
    this.specs.push(spec);
    const proc = new FakeMediaProcess();
    this.procs.push(proc);
    return proc;
  }
}

/** A minimal caller written against the port only. */
async function decodeAll(
  host: MediaProcessHost,
  file: string,
): Promise<{ readonly bytes: string; readonly code: number | null }> {
  const proc = host.spawn({
    command: 'ffmpeg',
    args: ['-i', file, '-f', 'rawvideo', '-'],
    stdio: ['ignore', 'pipe', 'pipe'],
    lowerPriority: true,
  });
  const bytes = collect(proc.stdout);
  const code = await new Promise<number | null>((resolve) => {
    proc.once('close', (c) => resolve(c));
  });
  return { bytes: await bytes, code };
}

describe('MediaProcessHost fakes', () => {
  it('drive a port-only caller without a real process', async () => {
    const host = new FakeMediaProcessHost();
    const result = decodeAll(host, 'clip.mp4');
    const proc = host.procs[0];
    if (!proc) throw new Error('no process spawned');
    proc.stdout.write('frame');
    proc.finish(0);
    expect(await result).toEqual({ bytes: 'frame', code: 0 });
    expect(host.specs[0]).toMatchObject({ command: 'ffmpeg', lowerPriority: true });
  });

  it('record kills without inventing teardown', () => {
    const host = new FakeMediaProcessHost();
    const proc = host.spawn({ command: 'ffmpeg', args: [] });
    expect(proc.kill('SIGKILL')).toBe(true);
    expect(proc.killed).toBe(true);
    expect(host.procs[0]?.kills).toEqual(['SIGKILL']);
  });
});
