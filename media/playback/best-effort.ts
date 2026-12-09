/** Runs a teardown step (stop a voice, close a handle, drop a registration) whose failure leaves nothing to do. */
export function bestEffort(release: () => void): void {
  try {
    release();
  } catch {
    return;
  }
}

export type ListenerError = (error: unknown) => void;

/** Calls a listener: a throw goes to `report`, so one broken listener neither stops the others nor vanishes. */
export function callListener(cb: () => void, report: ListenerError): void {
  try {
    cb();
  } catch (e) {
    report(e);
  }
}

/** The page console, where no log was given: the playback core is pure and has no host log of its own. */
export function consoleError(...args: unknown[]): void {
  (globalThis as { console?: { error(...a: unknown[]): void } }).console?.error(...args);
}

export function reportToConsole(what: string): ListenerError {
  return (error) => consoleError(`${what} listener:`, error);
}
