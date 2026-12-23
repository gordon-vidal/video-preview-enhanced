// The state every part of one viewer shares: its page number, lifetime, session and how it logs and posts.
import { TILE_KEYS } from '../comparepick';
import type { HostToPage } from '../host-wire';
import type { HostClock } from '../platform/clock';
import type { LinkBudget } from '../remote-pipe/link-budget';
import type {
  PanelPort,
  SimulatedLink,
  UnifiedViewer,
  ViewerClip,
  ViewerDeps,
  ViewerSession,
  VscodePort,
} from './ports';

export class ViewerCore {
  /** The page number: a message or reply for an older page is dropped. */
  page = 0;
  disposed = false;
  /** The page's vscode-webview origin, once a ready page told it. */
  origin: string | null = null;
  /** What a Compare on a remote link may send; null: no remote link. */
  budget: LinkBudget | null = null;
  /** True: an encoder started now would start at a guess; `then` is called when the link is measured. */
  whenLinkMeasured: (then: () => void) => boolean = () => false;
  private sessionRef: ViewerSession | null = null;
  private viewerRef: UnifiedViewer | null = null;

  constructor(
    readonly deps: ViewerDeps,
    readonly vscode: VscodePort,
    readonly panel: PanelPort,
    readonly clip: ViewerClip,
    readonly clock: HostClock,
    /** The simulated SSH pipe (VPE_SIMULATE_LINK) every message of this viewer takes, both ways. */
    readonly link: SimulatedLink | null,
  ) {}

  get session(): ViewerSession {
    if (!this.sessionRef) throw new Error('the viewer has no session yet');
    return this.sessionRef;
  }

  set session(s: ViewerSession) {
    this.sessionRef = s;
  }

  get viewer(): UnifiedViewer {
    if (!this.viewerRef) throw new Error('the viewer is not made yet');
    return this.viewerRef;
  }

  set viewer(v: UnifiedViewer) {
    this.viewerRef = v;
  }

  readonly log = (m: string): void => {
    const s = this.sessionRef;
    const t = s ? s.title : this.clip.label;
    const tag = s && s.clips.length >= 2 ? `compare ${t}` : t;
    this.deps.log(`[${tag}] ${m}`);
  };

  readonly clipLog = (c: ViewerClip, m: string): void => {
    const s = this.sessionRef;
    if (s && s.clips.length >= 2) {
      const i = s.order.indexOf(c.id);
      const tile = i >= 0 ? TILE_KEYS[i] : undefined;
      this.log(`${tile ? `tile ${tile}` : c.label}: ${m}`);
    } else this.log(m);
  };

  readonly postAny = (m: HostToPage): void => {
    this.session.post(m);
  };

  readonly toast = (text: string, ms?: number): void => {
    this.postAny(ms ? { type: 'toast', text, ms } : { type: 'toast', text });
  };

  clipOf(id: string): ViewerClip | null {
    return this.session.clipOf(id);
  }

  clips(): ViewerClip[] {
    return this.session.clips;
  }

  /** True while this page shows clip `id` and the viewer is open: a late answer for anything else is dropped. */
  currentFor(id: string): () => boolean {
    const at = this.page;
    return () => !this.disposed && at === this.page && !!this.session.clipOf(id);
  }

  /** The transport a decoder starts on: what the extension chose once the page's origin is known. */
  transport(): string {
    return this.origin && this.deps.nativeTransport ? this.deps.nativeTransport() : 'message';
  }

  fitTiles(): boolean {
    return this.deps.fitTiles ? this.deps.fitTiles() !== false : true;
  }
}
