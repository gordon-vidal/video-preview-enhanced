// What a viewer remembers per clip for the user: the playback position to resume at and the subtitles found or loaded.
import type { SavedPos } from '../unified-session';
import { fileKey, isFileClip } from './clip-prepare';
import type { SubtitleFile, ViewerClip } from './ports';
import type { ViewerCore } from './viewer-core';
import { messageOf } from '../activation/errors';

const SAVE_POS_MS = 30000;

interface PosState {
  readonly clip: ViewerClip;
  pos?: SavedPos;
  saved?: SavedPos;
  savedAt?: number;
}

export class SavedPositions {
  private readonly positions = new Map<string, PosState>();

  constructor(private readonly core: ViewerCore) {}

  saved(id: string): SavedPos | null {
    return this.positions.get(id)?.saved || null;
  }

  /** The page's position: saved at once on a jump, at most every 30 s while it plays on. */
  onPos(c: ViewerClip, p: SavedPos): void {
    const { core } = this;
    if (!isFileClip(c) || !core.deps.savePos) return;
    const st = this.positions.get(c.id) || { clip: c };
    const prev = st.pos;
    st.pos = p;
    this.positions.set(c.id, st);
    if (st.saved && st.saved.t === p.t) return;
    const playing = !!prev && p.t > prev.t && p.t - prev.t < 5;
    if (playing && core.clock.now() - (st.savedAt || 0) < SAVE_POS_MS) return;
    this.save(st);
  }

  private save(st: PosState, clip: ViewerClip = st.clip): void {
    const savePos = this.core.deps.savePos;
    if (!st.pos || !savePos) return;
    st.saved = st.pos;
    st.savedAt = this.core.clock.now();
    const fail = (e: unknown): void => this.core.log(`${clip.label}: cannot save the position: ${messageOf(e)}`);
    try {
      void Promise.resolve(savePos(clip, st.pos)).catch(fail);
    } catch (e) {
      fail(e);
    }
  }

  /** Saves the position a shown clip has not saved yet (the viewer closes). */
  flush(c: ViewerClip): void {
    const st = this.positions.get(c.id);
    if (st && st.pos && st.pos !== st.saved) this.save(st, c);
  }

  /** Drops the clips no longer shown, saving their last position. */
  keepOnly(shown: ReadonlySet<string>): void {
    for (const [id, st] of [...this.positions]) {
      if (shown.has(id)) continue;
      this.positions.delete(id);
      if (st.pos && st.pos !== st.saved) this.save(st);
    }
  }
}

export class Subtitles {
  private readonly extra = new Map<string, SubtitleFile[]>();
  private readonly sent = new Set<string>();

  constructor(private readonly core: ViewerCore) {}

  /** A new page asks again for every clip's sidecars. */
  reset(): void {
    this.sent.clear();
  }

  keepOnly(shown: ReadonlySet<string>): void {
    for (const id of [...this.sent]) if (!shown.has(id)) this.sent.delete(id);
  }

  /** The sidecar subtitles beside a file, and those the user loaded for it before, once per page. */
  async send(c: ViewerClip): Promise<void> {
    const { core } = this;
    if (!isFileClip(c) || this.sent.has(c.id)) return;
    this.sent.add(c.id);
    const at = core.page;
    const found = core.deps.findSidecars ? await core.deps.findSidecars(c.uri, core.log) : [];
    if (core.disposed || at !== core.page || !core.session.clipOf(c.id)) return;
    if (found && found.length) {
      core.log(`${c.label}: subtitles found: ${found.map((f) => f && f.name).join(', ')}`);
      core.postAny({ type: 'subs', clipId: c.id, key: c.id, tracks: found, files: found });
    }
    const extra = this.extra.get(fileKey(c.uri));
    if (extra && extra.length)
      core.postAny({ type: 'subs', clipId: c.id, key: c.id, tracks: extra, files: extra, restore: true });
  }

  /** Subtitle files the user picks: for one clip, or (null) for whichever the page selects. */
  async load(c: ViewerClip | null): Promise<void> {
    const { core } = this;
    if (!core.deps.loadSubtitles) return;
    const picked = await core.deps.loadSubtitles(c, core.viewer);
    // The picker's files are the page's subtitle records.
    const got = (picked || []).filter((f): f is SubtitleFile => !!f && typeof f === 'object');
    if (core.disposed || !got.length || (c && !core.session.clipOf(c.id))) return;
    if (c && isFileClip(c)) {
      const key = fileKey(c.uri);
      const had = this.extra.get(key) || [];
      this.extra.set(key, [...had.filter((f) => !got.some((g) => g.id === f.id)), ...got]);
    }
    core.postAny(
      c
        ? { type: 'subs', clipId: c.id, key: c.id, tracks: got, files: got, select: true }
        : { type: 'subs', tracks: got, files: got, select: true },
    );
  }
}
