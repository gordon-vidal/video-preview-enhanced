import { describe, expect, it, vi } from 'vitest';
import { bestEffort, fireAndLog } from '../../src/ts/best-effort';

describe('bestEffort', () => {
  it('runs the step and drops a throw', () => {
    const step = vi.fn(() => {
      throw new Error('already closed');
    });
    expect(() => bestEffort(step)).not.toThrow();
    expect(step).toHaveBeenCalledOnce();
  });

  it('drops a rejection of the promise or thenable the step returns', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      bestEffort(() => Promise.reject(new Error('gone')));
      bestEffort(() => ({ then: (_: unknown, reject: (e: unknown) => void) => reject(new Error('gone too')) }));
      await new Promise((r) => setImmediate(r));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

describe('fireAndLog', () => {
  it('logs a rejection with its context', async () => {
    const lines: string[] = [];
    fireAndLog(Promise.reject(new Error('boom')), 'file icons', (line) => lines.push(line));
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(lines[0]).toMatch(/^file icons: Error: boom/);
  });

  it('logs nothing when the work succeeds', async () => {
    const log = vi.fn();
    fireAndLog(Promise.resolve(1), 'ok', log);
    await new Promise((r) => setImmediate(r));
    expect(log).not.toHaveBeenCalled();
  });
});
