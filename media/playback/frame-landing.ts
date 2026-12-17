import type { PlaybackCore } from './player';

export type FrameLandingCore = Pick<PlaybackCore, 'on' | 'requestFrame'>;

/**
 * Puts tile `id` on its own frame `frame` through the playback core and resolves the frame its landing showed (VFR may
 * land on a neighbour), or null: aborted, or the tile dropped. The caller bounds the wait; a decoder that never
 * acknowledges is failed, and so dropped, by the core's own timeout.
 */
export function landFrame(
  core: FrameLandingCore,
  id: string,
  frame: number,
  signal: AbortSignal,
): Promise<number | null> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(null);
      return;
    }
    const offs: (() => void)[] = [];
    let done = false;
    let sent = false;
    const finish = (f: number | null): void => {
      if (done) return;
      done = true;
      for (const off of offs.splice(0)) off();
      resolve(f);
    };
    const ask = (): void => {
      // A decoder may land before requestFrame returns: 'sent' is known before the call.
      sent = true;
      const r = core.requestFrame(id, frame);
      if (!r) finish(null);
      else if (r.kind === 'landed') finish(r.frame);
      else if (r.kind === 'waiting') sent = false;
    };
    const onAbort = (): void => finish(null);
    signal.addEventListener('abort', onAbort, { once: true });
    offs.push(() => signal.removeEventListener('abort', onAbort));
    offs.push(
      core.on('landed', (e) => {
        if (sent && e.id === id && e.settled) finish(e.frame);
      }),
    );
    offs.push(
      core.on('dropped', (e) => {
        if (e.id === id) finish(null);
      }),
    );
    offs.push(
      core.on('state', () => {
        if (!sent && !done) ask();
      }),
    );
    ask();
  });
}
