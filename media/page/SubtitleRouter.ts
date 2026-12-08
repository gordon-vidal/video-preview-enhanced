import type { PageScope } from './PageScope';
import type { PageDecoder, SubtitleParts } from './types';

type Rec = { readonly [key: string]: unknown };
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null;
const messageOf = (err: unknown): unknown => (isRec(err) && err['message']) || err;

/** The decoders' embedded subtitles: the track each decoder reads, its tracks and cues to the view's subtitles. */
export class SubtitleRouter {
  private readonly requests = new WeakMap<object, { id: number | string | null }>();
  private renderQueued = false;

  constructor(private readonly scope: PageScope) {}

  render(): void {
    const ui = this.scope.view;
    if (!this.scope.disposed && ui && ui.parts && ui.parts.subsView) ui.parts.subsView.render();
  }

  /** Picture cues carry a decoder's worker gen: a new decoder must read them again. */
  forgetCues(id: string): void {
    this.session()?.forgetCues(id);
  }

  selectStream(clipId: string, trackId: number | string | null): void {
    for (const [cid, p] of this.scope.players) {
      if (!p || typeof p.selectSub !== 'function') continue;
      const tr = this.tracksOf(p);
      if (!tr) continue;
      const want = cid === clipId ? trackId : null;
      const pending = this.requests.get(p);
      if (pending ? pending.id === want : (tr.subId ?? null) === want) continue;
      // The decoder serializes track changes: its reported selection can lag a queued request.
      const request = { id: want };
      this.requests.set(p, request);
      const finish = () => { if (this.requests.get(p) === request) this.requests.delete(p); };
      try {
        Promise.resolve(p.selectSub(want)).catch(this.trackErr('selectSub')).finally(finish);
      } catch (err) {
        finish();
        this.trackErr('selectSub')(err);
      }
    }
  }

  onTracks(id: string, pl: PageDecoder): void {
    const tr = this.tracksOf(pl);
    const s = this.session();
    if (s && tr) s.onEmbeddedTracks(id, Array.isArray(tr.sub) ? tr.sub : []);
  }

  onCue(id: string, c: unknown): void {
    const s = this.session();
    if (this.scope.disposed || !s || !s.onEmbeddedCue(id, c) || this.renderQueued) return;
    this.renderQueued = true;
    void Promise.resolve().then(() => { this.renderQueued = false; this.render(); });
  }

  private session(): SubtitleParts | null {
    const ui = this.scope.view;
    return ui && ui.parts ? ui.parts.subs || null : null;
  }

  private tracksOf(p: PageDecoder | undefined) {
    try { return p && typeof p.tracks === 'function' ? p.tracks() || null : null; } catch { return null; }
  }

  private trackErr(what: string): (err: unknown) => void {
    return (err) => { if (!isRec(err) || !err['disposed']) this.scope.log(`${what} failed: ${messageOf(err)}`); };
  }
}
