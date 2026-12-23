import { EventEmitter } from 'node:events';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PosixTreeKiller, ProcessRunner, WindowsTreeKiller, treeKillerFor } from '../../src/ts/process-runner';
import type { RunLimits, RunResult, Spawn, TreeKiller } from '../../src/ts/process-runner';

class FakeStream extends EventEmitter {
  readonly destroy = vi.fn();
}

/** The parts of a ChildProcess the runner touches; the test drives its events. */
class FakeChild extends EventEmitter {
  readonly stdout = new FakeStream();
  readonly stderr = new FakeStream();
  readonly kill = vi.fn((_signal?: NodeJS.Signals) => true);
  readonly unref = vi.fn();

  constructor(readonly pid: number | undefined) {
    super();
  }

  asChild(): ChildProcess {
    return this as unknown as ChildProcess;
  }

  /** A process that ends and whose pipes close with it. */
  end(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.emit('exit', code, signal);
    this.emit('close', code, signal);
  }
}

class FakeKiller implements TreeKiller {
  readonly terminate = vi.fn((_child: ChildProcess) => {});
  readonly kill = vi.fn((_child: ChildProcess) => {});
  constructor(readonly ownProcessGroup = false) {}
}

const LIMITS: RunLimits = { drainMs: 50, graceMs: 100, settleMs: 200, maxOutputBytes: 4 };

interface Rig {
  readonly runner: ProcessRunner;
  readonly killer: FakeKiller;
  readonly child: FakeChild;
  readonly spawn: ReturnType<typeof vi.fn<Spawn>>;
}

function rig(killer = new FakeKiller()): Rig {
  const child = new FakeChild(4242);
  const spawn = vi.fn<Spawn>(() => child.asChild());
  return { runner: new ProcessRunner(spawn, killer, LIMITS), killer, child, spawn };
}

/** The drain check runs in a setImmediate queued by its timer: fake timers run it only as the next timer. */
async function afterDrainCheck(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await vi.advanceTimersToNextTimerAsync();
}

const request = { command: 'ffprobe', args: ['-v', 'error'], timeoutMs: 1000 };

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

describe('ProcessRunner', () => {
  it('starts the child in the requested directory', async () => {
    const { runner, child, spawn } = rig();
    const done = runner.run({ ...request, cwd: 'clips' });
    child.end(0);
    await done;
    expect(spawn.mock.calls[0]?.[2]).toMatchObject({ cwd: 'clips' });
  });

  it('collects output and reports the exit code', async () => {
    const { runner, child, spawn } = rig();
    const done = runner.run(request);
    child.stdout.emit('data', Buffer.from('ok'));
    child.stderr.emit('data', 'warn');
    child.end(0);
    await expect(done).resolves.toEqual<RunResult>({
      kind: 'exited',
      code: 0,
      signal: null,
      stdout: 'ok',
      stderr: 'warn',
    });
    expect(spawn).toHaveBeenCalledExactlyOnceWith(
      'ffprobe',
      ['-v', 'error'],
      expect.objectContaining<SpawnOptions>({ stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: false }),
    );
  });

  it('asks the tree to stop on timeout and kills it after the grace period', async () => {
    const { runner, child, killer } = rig();
    const done = runner.run({ ...request, timeoutMs: 300 });
    await vi.advanceTimersByTimeAsync(300);
    expect(killer.terminate).toHaveBeenCalledOnce();
    expect(killer.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(LIMITS.graceMs);
    expect(killer.kill).toHaveBeenCalledOnce();
    child.end(null, 'SIGKILL');
    await expect(done).resolves.toMatchObject({ kind: 'timedOut' });
  });

  it('gives up on a tree that never closes once grace and settle time have passed', async () => {
    const { runner } = rig();
    const done = runner.run({ ...request, timeoutMs: 10 });
    await vi.advanceTimersByTimeAsync(10 + LIMITS.graceMs + LIMITS.settleMs);
    await expect(done).resolves.toMatchObject({ kind: 'timedOut' });
  });

  it('stops on abort, and never spawns for a signal aborted before the run', async () => {
    const { runner, child, killer, spawn } = rig();
    const abort = new AbortController();
    const done = runner.run({ ...request, signal: abort.signal });
    abort.abort();
    expect(killer.terminate).toHaveBeenCalledOnce();
    child.end(1);
    await expect(done).resolves.toMatchObject({ kind: 'aborted' });

    await expect(runner.run({ ...request, signal: abort.signal })).resolves.toMatchObject({ kind: 'aborted' });
    expect(spawn).toHaveBeenCalledOnce();
  });

  it('stops a process that writes past the output limit and keeps what fits', async () => {
    const { runner, child, killer } = rig();
    const done = runner.run(request);
    child.stdout.emit('data', Buffer.from('abcdef'));
    expect(killer.terminate).toHaveBeenCalledOnce();
    child.end(0);
    await expect(done).resolves.toMatchObject({ kind: 'outputLimit', stdout: 'abcd' });
  });

  it('reports a spawn that throws or fails before a pid', async () => {
    const thrower = new ProcessRunner(
      () => {
        throw new Error('ENOENT');
      },
      new FakeKiller(),
      LIMITS,
    );
    await expect(thrower.run(request)).resolves.toMatchObject({ kind: 'spawnFailed', error: new Error('ENOENT') });

    const child = new FakeChild(undefined);
    const done = new ProcessRunner(() => child.asChild(), new FakeKiller(), LIMITS).run(request);
    child.emit('error', new Error('EACCES'));
    await expect(done).resolves.toMatchObject({ kind: 'spawnFailed', error: new Error('EACCES') });
  });

  it('drains output after exit and abandons pipes a grandchild keeps open, without signalling a reused pid', async () => {
    const { runner, child, killer } = rig();
    const done = runner.run(request);
    child.emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(LIMITS.drainMs - 1);
    child.stdout.emit('data', 'x');
    await afterDrainCheck(1);
    await afterDrainCheck(LIMITS.drainMs);
    await expect(done).resolves.toMatchObject({ kind: 'exited', code: 0, stdout: 'x' });
    expect(killer.terminate).not.toHaveBeenCalled();
    expect(child.stdout.destroy).toHaveBeenCalled();
    expect(child.unref).toHaveBeenCalled();
  });

  it('kills at once on dispose and refuses later runs', async () => {
    const { runner, child, killer } = rig();
    const done = runner.run(request);
    runner.dispose();
    expect(killer.kill).toHaveBeenCalledOnce();
    expect(killer.terminate).not.toHaveBeenCalled();
    child.end(null, 'SIGKILL');
    await expect(done).resolves.toMatchObject({ kind: 'aborted' });
    await expect(runner.run(request)).resolves.toEqual({ kind: 'aborted', stdout: '', stderr: '' });
  });
});

describe('tree killers', () => {
  it('signals the POSIX process group, falling back to the child', () => {
    const send = vi.fn<(pid: number, signal: NodeJS.Signals) => void>();
    const child = new FakeChild(77);
    new PosixTreeKiller(send).terminate(child.asChild());
    expect(send).toHaveBeenCalledWith(-77, 'SIGTERM');

    send.mockImplementation(() => {
      throw new Error('ESRCH');
    });
    new PosixTreeKiller(send).kill(child.asChild());
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('runs taskkill /T /F from SystemRoot and kills the child itself when taskkill fails', () => {
    const taskkill = new FakeChild(1);
    const spawn = vi.fn<Spawn>(() => taskkill.asChild());
    const child = new FakeChild(55);
    const killer = treeKillerFor('win32', spawn, { SystemRoot: 'D:\\Win' });
    expect(killer).toBeInstanceOf(WindowsTreeKiller);
    expect(killer.ownProcessGroup).toBe(false);

    killer.kill(child.asChild());
    expect(spawn).toHaveBeenCalledWith('D:\\Win\\System32\\taskkill.exe', ['/T', '/F', '/PID', '55'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    expect(child.kill).not.toHaveBeenCalled();
    taskkill.emit('exit', 128);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('picks the POSIX killer elsewhere', () => {
    expect(treeKillerFor('linux', vi.fn<Spawn>())).toBeInstanceOf(PosixTreeKiller);
  });
});
