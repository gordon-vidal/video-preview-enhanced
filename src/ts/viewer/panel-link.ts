import { randomBytes } from 'node:crypto';
import { bestEffort } from '../best-effort';
import { estimateMessageBytes } from '../link-sim';
import { LinkBudget } from '../remote-pipe/link-budget';
import type { RemotePipe } from '../remote-pipe/remote-pipe';
import type { ViewerCore } from './viewer-core';

/** Back to back, so the time between their arrivals tells the rate whatever the round trip is. */
const PROBES = 3;
const PROBE_BYTES = 16 * 1024;
/** The probe takes 0.6 s at 1 Mb/s; on a link slower still the encoders start at a guess. */
const MEASURE_WAIT_MS = 600;

/** One panel's way to its page: over the simulated pipe when there is one, counted by the shared remote pipe. */
export class PanelLink {
  readonly budget: LinkBudget | null;
  private readonly pipe: RemotePipe | null;
  private readonly unwatch: () => void;
  private stopWaiting: (() => void) | null = null;
  private gaveUp = false;
  private readonly waiters: (() => void)[] = [];

  constructor(
    private readonly core: ViewerCore,
    onBudget: () => void,
  ) {
    const pipe = core.deps.pipe ?? null;
    this.pipe = pipe;
    this.budget =
      pipe &&
      new LinkBudget({ kbps: () => pipe.panelKbps() }, core.clock, (kbps, why) => {
        if (core.session.clips.length < 2) return;
        core.log(
          `remote link: ${why} to ${Math.round(kbps)} kb/s for the comparison (${Math.round(pipe.kbps() ?? 0)} kb/s measured)`,
        );
        onBudget();
      });
    this.unwatch = pipe && this.budget ? pipe.watch(() => this.budget?.review()) : () => {};
    this.setVisible(core.panel.visible !== false);
  }

  post(message: { readonly type: string }): void {
    if (this.core.disposed) return;
    const m = { ...message, page: this.core.page };
    const delivered = this.send(m);
    this.pipe?.posted(estimateMessageBytes(m), delivered);
  }

  /** The first encoders of a session start at a size the link carries. Random: a compressing SSH must not shrink it. */
  measure(): void {
    if (this.pipe?.kbps() !== null) return;
    for (let i = 0; i < PROBES; i++)
      this.post({ type: 'linkProbe', pad: new Uint8Array(randomBytes(PROBE_BYTES)) } as never);
  }

  /** True: the first measurement is on its way, `then` is called once with it, or when it takes too long. */
  whenMeasured(then: () => void): boolean {
    const { pipe } = this;
    if (!pipe || this.gaveUp || pipe.kbps() !== null) return false;
    this.waiters.push(then);
    if (this.stopWaiting) return true;
    const { clock } = this.core;
    const settle = (): void => {
      this.stopWaiting?.();
      for (const fn of this.waiters.splice(0)) bestEffort(fn);
    };
    const unwatch = pipe.watch(() => {
      if (pipe.kbps() !== null) settle();
    });
    const timer = clock.set(() => {
      this.gaveUp = true;
      settle();
    }, MEASURE_WAIT_MS);
    this.stopWaiting = () => {
      this.stopWaiting = null;
      unwatch();
      clock.clear(timer);
    };
    return true;
  }

  setVisible(visible: boolean): void {
    this.pipe?.show(this, visible);
  }

  dispose(): void {
    this.stopWaiting?.();
    this.waiters.length = 0;
    this.unwatch();
    this.setVisible(false);
  }

  private send(m: Parameters<ViewerCore['panel']['webview']['postMessage']>[0]): PromiseLike<unknown> {
    const { core } = this;
    const { link, panel } = core;
    if (!link) return Promise.resolve(panel.webview.postMessage(m));
    // Every message shares the simulated pipe, as on SSH (block replies included); a page that was replaced or a
    // panel that closed meanwhile never gets it.
    const at = core.page;
    return new Promise((delivered) => {
      link.sendDown(m, () => {
        if (!core.disposed && at === core.page) panel.webview.postMessage(m);
        link.sendUp('', () => delivered(true));
      });
    });
  }
}
