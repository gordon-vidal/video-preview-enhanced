/** Runs every release in order, also after one throws, then rethrows the first error. */
export function releaseAll(releases: Iterable<() => void>): void {
  let failed: { readonly error: unknown } | null = null;
  for (const release of releases) {
    try {
      release();
    } catch (error) {
      failed ??= { error };
    }
  }
  if (failed) throw failed.error;
}

/** Runs a teardown step (close a handle, drop a registration, a last save) whose failure leaves nothing to do. */
export function bestEffort(release: () => void): void {
  try {
    release();
  } catch {
    return;
  }
}

/** Starts async work nobody awaits; a rejection goes to `log` with `context` instead of becoming an unhandled rejection. */
export function fireAndLog(work: PromiseLike<unknown>, context: string, log: (line: string) => void): void {
  Promise.resolve(work).catch((e: unknown) => log(`${context}: ${e instanceof Error ? e.message : String(e)}`));
}
