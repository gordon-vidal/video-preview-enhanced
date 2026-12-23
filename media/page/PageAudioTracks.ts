import type { AudioTrackItem } from '../session/HostPorts';
import type { StreamInfo } from '../session/subtitles/TrackCatalog';
import type { AudioTracks, DecoderTracks, PageDecoder, Playback, Session, TabState } from './types';

export interface AudioTracksDeps {
  readonly players: ReadonlyMap<string, PageDecoder>;
  readonly sync: Pick<Playback['sync'], 'soundIdOf'>;
  readonly labels: Pick<Session, 'streamLabel' | 'languageBadge'>;
  readonly locale: string;
  /** Null until the view is mounted. */
  tab(): TabState | null;
  soundSource(): string | null;
  toast(text: string, ms?: number): void;
  log(line: string): void;
}

const NONE: readonly StreamInfo[] = [];
/** Long enough for a switch that re-reads the file; the confirmation replaces it sooner. */
const SWITCHING_MS = 4000;

const disposed = (err: unknown): boolean => !!(err as { disposed?: unknown } | null)?.disposed;
const messageOf = (err: unknown): unknown => (err as { message?: unknown } | null)?.message || err;

function tracksOf(p: PageDecoder | null | undefined): DecoderTracks | null {
  try {
    return p?.tracks?.() || null;
  } catch {
    return null;
  }
}

const audioOf = (tr: DecoderTracks | null): readonly StreamInfo[] => (Array.isArray(tr?.audio) ? tr.audio : NONE);

/** The sound tile's audio tracks: listed for the Svelte player, and the picked one kept per clip. */
export class PageAudioTracks implements AudioTracks {
  private readonly prefs = new Map<string, StreamInfo['id']>();
  private readonly listeners = new Set<() => void>();
  private picks = 0;

  constructor(private readonly deps: AudioTracksDeps) {}

  readonly soundIdNow = (): string | null => {
    const t = this.deps.tab();
    if (!t) return null;
    return this.deps.sync.soundIdOf(t.tiles, {
      source: this.deps.soundSource(),
      soundId: t.soundId,
      clockId: t.clockId,
    });
  };

  readonly refreshPanels = (): void => {
    for (const fn of [...this.listeners]) fn();
  };

  readonly onAudioChange = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly onPlayerTracks = (id: string, player: PageDecoder): void => {
    const want = this.prefs.get(id);
    const tr = tracksOf(player);
    if (want !== undefined && tr && tr.audioId !== want && audioOf(tr).some((a) => a.id === want))
      this.select(player, want)?.catch((err: unknown) => {
        if (!disposed(err)) this.deps.log(`selectAudio failed: ${messageOf(err)}`);
      });
    this.refreshPanels();
  };

  /** Empty unless there is a choice. */
  readonly audioTracks = (): { list: AudioTrackItem[]; activeId: string | null } => {
    const sid = this.soundIdNow();
    const tr = tracksOf(sid ? this.deps.players.get(sid) : null);
    const all = audioOf(tr);
    const list = all.length > 1 ? all : NONE;
    const active = tr?.audioId;
    return {
      list: list.map((a, i) => this.item(a, i)),
      activeId: list.length && active !== undefined && active !== null ? String(active) : null,
    };
  };

  readonly pickAudio = (id: string | number): boolean => {
    const cid = this.soundIdNow();
    const p = cid ? this.deps.players.get(cid) : null;
    const list = audioOf(tracksOf(p));
    const i = list.findIndex((a) => String(a.id) === String(id));
    const track = list[i];
    if (!cid || !p || !track || typeof p.selectAudio !== 'function') return false;
    this.prefs.set(cid, track.id);
    const name = this.deps.labels.streamLabel(track, i, this.deps.locale).main;
    const pick = ++this.picks;
    if (tracksOf(p)?.audioId !== track.id) this.deps.toast(`Switching audio to ${name}…`, SWITCHING_MS);
    this.select(p, track.id)?.then(
      () => {
        if (pick === this.picks) this.deps.toast(`Audio: ${name}`);
        this.refreshPanels();
      },
      (err: unknown) => {
        if (disposed(err)) return;
        this.deps.log(`selectAudio failed: ${messageOf(err)}`);
        if (pick === this.picks) this.deps.toast('Could not switch the audio track');
      },
    );
    return true;
  };

  private select(player: PageDecoder, id: StreamInfo['id']): Promise<unknown> | null {
    if (typeof player.selectAudio !== 'function') return null;
    try {
      return Promise.resolve(player.selectAudio(id));
    } catch (err) {
      return Promise.reject(err);
    }
  }

  private item(a: StreamInfo, i: number): AudioTrackItem {
    const { main, detail } = this.deps.labels.streamLabel(a, i, this.deps.locale);
    const short = this.deps.labels.languageBadge(a.lang);
    return { id: String(a.id), label: main, ...(short ? { short } : {}), ...(detail ? { detail } : {}) };
  }
}
