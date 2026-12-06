/** The decoder files the page's head starts fetching (src/unified-html.js) before any script runs. */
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
  const early = host ? host.vpeEarly : undefined;
  return () => {
    if (!host || !early || host.vpeEarly !== early) return;
    delete host.vpeEarly;
    early.controller.abort();
  };
}
