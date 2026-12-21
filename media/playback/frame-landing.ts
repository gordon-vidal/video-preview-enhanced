import type { PortReceipt } from './decoder-port';
import type { PlaybackCore } from './player';

export type FrameLandingCore = Pick<PlaybackCore, 'on' | 'requestFrame' | 'requestPending'>;

/** Why a requested frame never answered: a later move replaced it, the caller stopped, or the tile's decoder left. */
export type FrameInterruption = 'superseded' | 'aborted' | 'dropped';

/** The picture that answered this request, or why none will. */
export type FrameLanding =
  | { readonly kind: 'landed'; readonly frame: number; readonly receipt: PortReceipt | null }
  | { readonly kind: 'interrupted'; readonly reason: FrameInterruption };

const interrupted = (reason: FrameInterruption): FrameLanding => Object.freeze({ kind: 'interrupted', reason });

/**
 * Puts tile `id` on its own frame `frame` through the playback core and resolves the landing of that very request: its
 * frame (VFR may land on a neighbour) and the receipt of the picture it put on stage. A seek or step asked after it
 * never answers it: a move that replaced it before it landed interrupts it as superseded. The caller bounds the wait;
 * a decoder that never acknowledges is failed, and so dropped, by the core's own timeout.
 */
export function landFrame(
  core: FrameLandingCore,
  id: string,
  frame: number,
  signal: AbortSignal,
): Promise<FrameLanding> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(interrupted('aborted'));
      return;
    }
    const offs: (() => void)[] = [];
    let done = false;
    let request: number | null = null;
    // A decoder may land, and the core emit, before requestFrame returns: its answer then comes from the return value.
    let asking = false;
    const finish = (answer: FrameLanding): void => {
      if (done) return;
      done = true;
      for (const off of offs.splice(0)) off();
      resolve(answer);
    };
    const ask = (): void => {
      asking = true;
      const r = core.requestFrame(id, frame);
      asking = false;
      if (!r) finish(interrupted('dropped'));
      else if (r.kind === 'landed') finish({ kind: 'landed', frame: r.frame, receipt: r.receipt });
      else if (r.kind === 'sent') request = r.request;
    };
    const check = (): void => {
      if (done || asking) return;
      if (request === null) ask();
      else if (!core.requestPending(id, request)) finish(interrupted('superseded'));
    };
    const onAbort = (): void => finish(interrupted('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    offs.push(() => signal.removeEventListener('abort', onAbort));
    offs.push(
      core.on('landed', (e) => {
        if (e.id !== id) return;
        if (request !== null && e.request === request) finish({ kind: 'landed', frame: e.frame, receipt: e.receipt });
        else check();
      }),
    );
    offs.push(
      core.on('dropped', (e) => {
        if (e.id === id) finish(interrupted('dropped'));
      }),
    );
    offs.push(core.on('state', check));
    ask();
  });
}
