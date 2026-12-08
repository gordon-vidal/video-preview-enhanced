/** The decoder files the page's head starts fetching (src/page-assets.js earlyFetchScript) before any script runs. */
interface EarlyFetch {
  readonly controller: AbortController;
  readonly responses: Readonly<Record<string, unknown>>;
}

interface EarlyFetchHost {
  vpeEarly?: EarlyFetch;
}

/**
 * The release of the head's early fetch while the page still owns it: the first decoder claims it by taking it off the
 * window (media/decoder-boot.js), after which it is that decoder's to reuse or drop.
 */
export function releaseUnclaimedEarlyFetch(win: object | null): () => void {
  const host = win as EarlyFetchHost | null;
  // Only the controller: holding the entry would keep claimed responses reachable until dispose.
  const controller = host?.vpeEarly?.controller;
  return () => {
    if (!host || !controller || host.vpeEarly?.controller !== controller) return;
    delete host.vpeEarly;
    controller.abort();
  };
}
