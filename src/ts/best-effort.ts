import { stackOf } from './activation/errors';

/**
 * Runs a teardown step (close a handle, kill a child, warm a cache) whose failure leaves nothing to do: a throw or a
 * rejection of the promise it returns is dropped.
 */
export function bestEffort(release: () => unknown): void {
  try {
    const out = release();
    if (isThenable(out)) Promise.resolve(out).catch(ignore);
  } catch {
    return;
  }
}

/** Starts async work nobody awaits; a rejection goes to `log` with `context` instead of becoming an unhandled rejection. */
export function fireAndLog(work: PromiseLike<unknown>, context: string, log: (line: string) => void): void {
  Promise.resolve(work).catch((e: unknown) => log(`${context}: ${stackOf(e)}`));
}

function ignore(): void {
  return;
}

function isThenable(v: unknown): v is PromiseLike<unknown> {
  return (
    !!v &&
    (typeof v === 'object' || typeof v === 'function') &&
    typeof (v as { readonly then?: unknown }).then === 'function'
  );
}
