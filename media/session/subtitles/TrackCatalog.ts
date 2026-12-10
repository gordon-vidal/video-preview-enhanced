import { BitmapCueIndex, type BitmapPacket } from './BitmapCueIndex';
import { CueIndex } from './CueIndex';
import { channelLabel, languageBadge, languageName, matchesUiLanguage } from './language';
import { embeddedCue, parse, type EmbeddedTextPacket } from './parse';
import { isRec, type Rec } from '../../wire/schema';

export type TrackKey = string;
export type SubtitleSource = 'file' | 'stream' | 'embedded';
export type SubtitleKind = 'text' | 'bitmap';
export type FileOrigin = 'sidecar' | 'loaded' | 'restored';

/** The subtitle files the host found or the user picked, for `clipId` (null: the shown clip). */
export interface HostSubtitleFiles {
  readonly clipId: string | null;
  readonly files: readonly SubtitleFileInput[];
  readonly origin: FileOrigin;
}

export interface SubtitleFileInput {
  readonly id?: string;
  readonly name: string;
  readonly data: string | Uint8Array | ArrayBuffer;
  readonly lang?: string;
  readonly flags?: readonly string[];
  readonly exact?: boolean;
  /** May be chosen without asking (false: movie.part2.srt, which may belong to another video). */
  readonly auto?: boolean;
  readonly title?: string;
  readonly stream?: boolean;
}

const own = (m: Rec, key: string): unknown => (Object.prototype.hasOwnProperty.call(m, key) ? m[key] : undefined);
const tagOf = (v: unknown): string => Object.prototype.toString.call(v);

function subtitleFileOf(v: unknown): SubtitleFileInput | null {
  if (!isRec(v)) return null;
  const name = own(v, 'name');
  const data = own(v, 'data');
  if (typeof name !== 'string') return null;
  // Not instanceof: the bytes may come from another realm.
  if (typeof data !== 'string' && tagOf(data) !== '[object Uint8Array]' && tagOf(data) !== '[object ArrayBuffer]')
    return null;
  const s = (k: string): string | undefined => {
    const x = own(v, k);
    return typeof x === 'string' ? x : undefined;
  };
  const flags = own(v, 'flags');
  return {
    id: s('id'),
    name,
    data: data as SubtitleFileInput['data'],
    lang: s('lang'),
    flags: Array.isArray(flags) ? flags.filter((x): x is string => typeof x === 'string') : [],
    exact: own(v, 'exact') === true,
    auto: own(v, 'auto') !== false,
    title: s('title')?.slice(0, 80),
    stream: own(v, 'stream') === true,
  };
}

/** A `{ type: 'subs' }` host message: `files` (or `tracks`); null without a list. */
export function hostSubtitleFilesOf(message: unknown): HostSubtitleFiles | null {
  if (!isRec(message)) return null;
  const files = own(message, 'files');
  const tracks = own(message, 'tracks');
  const list: unknown = Array.isArray(files) ? files : tracks;
  if (!Array.isArray(list)) return null;
  const clipId = own(message, 'clipId');
  const origin: FileOrigin =
    own(message, 'select') === true ? 'loaded' : own(message, 'restore') === true ? 'restored' : 'sidecar';
  return {
    clipId: typeof clipId === 'string' && clipId ? clipId : null,
    files: list.map(subtitleFileOf).filter((f): f is SubtitleFileInput => f !== null),
    origin,
  };
}

export interface StreamInfo {
  readonly id: number | string;
  readonly lang?: string;
  readonly title?: string;
  readonly codec?: string;
  readonly kind?: string;
  readonly default?: boolean;
  readonly forced?: boolean;
  readonly channels?: number;
}

export interface TrackLabel {
  readonly main: string;
  readonly detail: string;
}

export interface SubtitleTrackView extends TrackLabel {
  readonly key: TrackKey;
  readonly kind: SubtitleKind;
  readonly source: SubtitleSource;
  /** The bar's language badge ("EN"); absent when the language is unknown. */
  readonly short?: string;
}

export type AddFileResult =
  | { readonly ok: true; readonly key: TrackKey }
  | { readonly ok: false; readonly reason: 'unreadable' | 'empty' };

interface FileTrack {
  readonly key: TrackKey;
  readonly input: SubtitleFileInput;
  readonly origin: FileOrigin;
  readonly index: CueIndex;
}

const FLAG_NAMES: Readonly<Record<string, string>> = { forced: 'forced', sdh: 'SDH', cc: 'CC', hi: 'SDH', default: '' };
const CODECS: Readonly<Record<string, string>> = {
  hdmv_pgs_subtitle: 'PGS',
  dvd_subtitle: 'DVD',
  dvb_subtitle: 'DVB',
  subrip: 'SRT',
  srt: 'SRT',
  ass: 'ASS',
  ssa: 'SSA',
  webvtt: 'WebVTT',
  mov_text: 'Timed text',
  text: 'Text',
};

export function streamLabel(t: StreamInfo, n: number, uiLocale: string): TrackLabel {
  const lang = languageName(t.lang, uiLocale);
  const main = t.title || lang || `Track ${n + 1}`;
  const detail = [t.title ? lang : '', channelLabel(t.channels), t.codec ?? ''].filter(Boolean).join(' · ');
  return { main, detail };
}

function subtitleStreamLabel(t: StreamInfo, n: number, uiLocale: string): TrackLabel {
  const lang = languageName(t.lang, uiLocale);
  const main = t.title || lang || `Track ${n + 1}`;
  const codec = t.codec ? (CODECS[t.codec] ?? t.codec) : '';
  return { main, detail: [t.title ? lang : '', codec, 'embedded'].filter(Boolean).join(' · ') };
}

function fileLabel(f: SubtitleFileInput, uiLocale: string): TrackLabel {
  const flags = (f.flags ?? []).map((x) => FLAG_NAMES[x] ?? x).filter(Boolean);
  const tagged = (s: string): string => `${s}${flags.length ? ` (${flags.join(', ')})` : ''}`;
  const lang = languageName(f.lang, uiLocale);
  if (f.stream) {
    const main = f.title || lang || 'Subtitles';
    return { main: tagged(main), detail: [lang && lang !== main ? lang : '', 'stream'].filter(Boolean).join(' · ') };
  }
  const main = lang || (f.exact ? 'Subtitles' : '');
  return main ? { main: tagged(main), detail: f.name } : { main: f.name, detail: '' };
}

const badge = (lang: string | undefined): { short?: string } => {
  const short = languageBadge(lang);
  return short ? { short } : {};
};

const isBitmapStream = (t: StreamInfo): boolean => t.kind === 'bitmap';

export class TrackCatalog {
  private readonly files = new Map<TrackKey, FileTrack>();
  private streams: readonly StreamInfo[] = [];
  private readonly cues = new Map<string, CueIndex | BitmapCueIndex>();

  constructor(
    readonly clipId: string,
    private readonly uiLocale: string,
  ) {}

  addFile(f: SubtitleFileInput, origin: FileOrigin): AddFileResult {
    let cues;
    try {
      cues = parse(f.data, f.name).cues;
    } catch {
      return { ok: false, reason: 'unreadable' };
    }
    if (!cues.length) return { ok: false, reason: 'empty' };
    // Keyed by the file's URI: two loaded files may share a name.
    const key = `f:${f.id || f.name}`;
    this.files.set(key, { key, input: f, origin, index: new CueIndex(cues) });
    return { ok: true, key };
  }

  adoptFiles(from: TrackCatalog): void {
    for (const [k, f] of from.files) this.files.set(k, f);
  }

  setStreams(tracks: readonly StreamInfo[]): void {
    this.streams = tracks.slice();
  }

  streamKey(id: number | string): TrackKey {
    return `e:${this.clipId}:${id}`;
  }

  streamOf(key: TrackKey | null): StreamInfo | null {
    if (!key) return null;
    return this.streams.find((t) => this.streamKey(t.id) === key) ?? null;
  }

  addCue(trackId: number | string, packet: EmbeddedTextPacket | BitmapPacket): boolean {
    const id = String(trackId);
    const known = this.cues.get(id);
    if ('span' in packet && typeof packet.span === 'number') {
      const idx = known instanceof BitmapCueIndex ? known : new BitmapCueIndex();
      if (idx !== known) this.cues.set(id, idx);
      return idx.add(packet);
    }
    const cue = embeddedCue(packet as EmbeddedTextPacket);
    if (!cue) return false;
    const idx = known instanceof CueIndex ? known : new CueIndex();
    if (idx !== known) this.cues.set(id, idx);
    return idx.add(cue);
  }

  forgetCues(): void {
    this.cues.clear();
  }

  tracks(): SubtitleTrackView[] {
    return [
      ...this.streams.map(
        (t, i): SubtitleTrackView => ({
          key: this.streamKey(t.id),
          ...subtitleStreamLabel(t, i, this.uiLocale),
          kind: isBitmapStream(t) ? 'bitmap' : 'text',
          source: 'embedded',
          ...badge(t.lang),
        }),
      ),
      ...[...this.files.values()].map(
        (f): SubtitleTrackView => ({
          key: f.key,
          ...fileLabel(f.input, this.uiLocale),
          kind: 'text',
          source: f.input.stream ? 'stream' : 'file',
          ...badge(f.input.lang),
        }),
      ),
    ];
  }

  has(key: TrackKey | null): boolean {
    return !!key && (this.files.has(key) || this.streamOf(key) !== null);
  }

  kindOf(key: TrackKey | null): SubtitleKind | null {
    if (!key) return null;
    if (this.files.has(key)) return 'text';
    const s = this.streamOf(key);
    return s ? (isBitmapStream(s) ? 'bitmap' : 'text') : null;
  }

  describe(key: TrackKey): string {
    const t = this.tracks().find((x) => x.key === key);
    if (!t) return 'Off';
    return t.source === 'embedded' || !t.detail ? t.main : `${t.main} · ${t.detail}`;
  }

  textIndex(key: TrackKey): CueIndex | null {
    const f = this.files.get(key);
    if (f) return f.index;
    const s = this.streamOf(key);
    const idx = s ? this.cues.get(String(s.id)) : undefined;
    return idx instanceof CueIndex ? idx : null;
  }

  bitmapIndex(key: TrackKey): BitmapCueIndex | null {
    const s = this.streamOf(key);
    const idx = s ? this.cues.get(String(s.id)) : undefined;
    return idx instanceof BitmapCueIndex ? idx : null;
  }

  autoChoose(): TrackKey | null {
    const score = (f: FileTrack): number =>
      (f.input.exact ? 4 : 0) +
      (matchesUiLanguage(f.input.lang, this.uiLocale) ? 2 : 0) +
      ((f.input.flags ?? []).includes('forced') ? -3 : 0);
    const best = [...this.files.values()]
      .filter((f) => f.origin === 'sidecar' && f.input.auto !== false)
      .sort((a, b) => score(b) - score(a))[0];
    if (best) return best.key;
    const def = this.streams.find((t) => t.default && !isBitmapStream(t)) ?? this.streams.find((t) => t.default);
    return def ? this.streamKey(def.id) : null;
  }
}
