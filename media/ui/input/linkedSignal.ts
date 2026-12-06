/** Aborts when either does; its own listeners on the two go with it. */
export function linkedSignal(a: AbortSignal, b: AbortSignal): AbortSignal {
  const both = new AbortController();
  if (a.aborted || b.aborted) {
    both.abort();
    return both.signal;
  }
  const end = () => both.abort();
  a.addEventListener('abort', end, { once: true, signal: both.signal });
  b.addEventListener('abort', end, { once: true, signal: both.signal });
  return both.signal;
}
