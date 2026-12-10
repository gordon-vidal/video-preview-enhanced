import type { Clock } from '../playback/clock';
import type { PageDecoder, PageViewApi, TabState } from './types';
import { WorkspaceModel as S } from './WorkspaceModel';

/** The live state the page's parts share: its decoders, its view once mounted, and whether it opened or was disposed. */
export class PageScope {
  readonly players = new Map<string, PageDecoder>();
  /** The mounted view; null until mountView returns. */
  view: PageViewApi | null = null;
  disposed = false;
  /** The host serves blocks only from 'open' on: no decoder starts before. */
  opened = false;

  constructor(
    readonly clock: Clock,
    readonly log: (...a: unknown[]) => void,
  ) {}

  /** The mounted view; only where it is known to be mounted. */
  view$(): PageViewApi {
    return this.view as PageViewApi;
  }

  tab(): TabState {
    return S.getTab(this.view$().getState());
  }

  /** The tab while the view is mounted, else null. */
  tabNow(): TabState | null {
    return this.view ? this.tab() : null;
  }
}
