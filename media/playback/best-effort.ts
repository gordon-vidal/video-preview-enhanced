/** Runs a teardown step (stop a voice, disconnect a node, revoke a URL) whose failure leaves nothing to do. */
export function bestEffort(release: () => void): void {
  try {
    release();
  } catch {
    return;
  }
}
