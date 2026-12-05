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
