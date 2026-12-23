import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProcessRunner, type TreeKiller } from '../../src/ts/process-runner';
import {
  describeDivergence,
  firstDivergence,
  type OracleEvent,
  recordProblems,
  type TraceRecord,
} from '../engine/oracle/compare';
import { OracleProcesses } from '../engine/oracle/processes';

const picture = (at: number, frame: number): OracleEvent => ({ at, kind: 'picture', what: 'full', fields: { frame } });
const op = (at: number, what: string): OracleEvent => ({ at, kind: 'op', what });
const record = (events: OracleEvent[], covers: string[] = []): TraceRecord => ({ name: 'trace', covers, events });

describe('differential replay oracle: comparing two records', () => {
  it('finds nothing between equal records', () => {
    const events = [op(0, 'step 1'), picture(8, 1)];
    expect(firstDivergence(record(events), record(structuredClone(events)))).toBeNull();
  });

  it('names the first event that differs, its fields and the operation before it', () => {
    const before = [op(0, 'step 1'), op(0, 'settle'), picture(8, 1), picture(16, 2)];
    const after = [op(0, 'step 1'), op(0, 'settle'), picture(8, 2), picture(16, 3)];
    expect(firstDivergence(record(before), record(after))).toEqual({
      index: 2,
      after: 'step 1',
      baseline: before[2],
      candidate: after[2],
      fields: ['frame'],
    });
  });

  it('tells the same outcome at another time apart', () => {
    expect(firstDivergence(record([picture(8, 1)]), record([picture(16, 1)]))?.fields).toEqual(['at']);
  });

  it.each([
    ['drops its last event', [picture(8, 1)], []],
    ['records one more', [], [picture(8, 1)]],
  ])('differs when the candidate %s', (_name, before, after) => {
    const divergence = firstDivergence(record(before), record(after));
    expect(divergence).toMatchObject({
      index: 0,
      after: 'open',
      baseline: before[0] ?? null,
      candidate: after[0] ?? null,
    });
  });

  it('prints both events side by side', () => {
    const divergence = firstDivergence(record([picture(8, 1)]), record([picture(8, 2)]));
    expect(divergence && describeDivergence(divergence)).toBe(
      [
        'event 0, after "open": frame differ',
        '  baseline   0.008 s  picture full  frame=1',
        '  candidate  0.008 s  picture full  frame=2',
      ].join('\n'),
    );
  });
});

describe('differential replay oracle: a record that proves nothing', () => {
  it('has no problem when it reached everything it covers', () => {
    expect(recordProblems(record([picture(8, 1)], ['picture', 'picture full']))).toEqual([]);
  });

  it('reports a leak, a broken trace and an outcome never reached', () => {
    const events: OracleEvent[] = [
      { at: 8, kind: 'leak', what: 'at dispose', fields: { timers: 1 } },
      { at: 9, kind: 'failed', what: 'never reached rest' },
    ];
    expect(recordProblems(record(events, ['ask seek']))).toEqual([
      '0.008 s  leak at dispose  timers=1',
      '0.009 s  failed never reached rest',
      'never recorded "ask seek"',
    ]);
  });
});

describe('differential replay oracle: its subprocesses', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Children that only end when their tree is killed. */
  const hanging = () => {
    const children: ChildProcess[] = [];
    const killed: ChildProcess[] = [];
    const killer: TreeKiller = {
      ownProcessGroup: false,
      terminate: () => {},
      kill: (child) => {
        killed.push(child);
        queueMicrotask(() => {
          child.emit('exit', null, 'SIGKILL');
          child.emit('close', null, 'SIGKILL');
        });
      },
    };
    const spawn = () => {
      const child = Object.assign(new EventEmitter(), {
        pid: children.length + 1,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        unref: () => {},
      }) as unknown as ChildProcess;
      children.push(child);
      return child;
    };
    return { processes: new OracleProcesses(new ProcessRunner(spawn, killer)), children, killed };
  };
  const step = (label: string, timeoutMs: number) => ({ label, command: 'node', args: [], timeoutMs });

  it('kills the tree of a child that overruns its bound and says so', async () => {
    const { processes, children, killed } = hanging();
    const outcome = expect(processes.run(step('recording', 5000))).rejects.toThrow(
      'recording: timed out after 5000 ms',
    );
    await vi.advanceTimersByTimeAsync(4999);
    expect(killed).toEqual([]);
    await vi.advanceTimersByTimeAsync(2000);
    await outcome;
    expect(killed).toEqual(children);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('kills the siblings of a failed child and reports the failure, not their abort', async () => {
    const { processes, children, killed } = hanging();
    const both = processes.together([processes.run(step('slow', 60_000)), processes.run(step('broken', 60_000))]);
    const outcome = expect(both).rejects.toThrow('broken: exit 1');
    children[1]?.emit('exit', 1, null);
    children[1]?.emit('close', 1, null);
    await outcome;
    expect(killed).toEqual([children[0]]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
