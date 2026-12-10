import { messageOf } from './activation/errors';

export const SUB_EXT = /\.(srt|vtt|ass|ssa)$/i;
export const MAX_BYTES = 20 * 1024 * 1024;
export const MAX_TOTAL = 32 * 1024 * 1024;

const FLAGS: ReadonlySet<string> = new Set(['forced', 'sdh', 'cc', 'hi', 'default', 'full', 'signs', 'songs']);
// A Map: a plain object would read "constructor" or "toString" in a file name as a language.
const LANG_NAMES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    english: 'en',
    german: 'de',
    deutsch: 'de',
    french: 'fr',
    francais: 'fr',
    spanish: 'es',
    espanol: 'es',
    italian: 'it',
    portuguese: 'pt',
    brazilian: 'pt-BR',
    russian: 'ru',
    japanese: 'ja',
    chinese: 'zh',
    korean: 'ko',
    dutch: 'nl',
    swedish: 'sv',
    norwegian: 'no',
    danish: 'da',
    finnish: 'fi',
    polish: 'pl',
    czech: 'cs',
    hungarian: 'hu',
    turkish: 'tr',
    arabic: 'ar',
    hebrew: 'he',
    greek: 'el',
    hindi: 'hi',
    thai: 'th',
    vietnamese: 'vi',
    ukrainian: 'uk',
    romanian: 'ro',
    indonesian: 'id',
  }),
);

export interface SidecarTags {
  readonly lang: string;
  readonly flags: string[];
}

export interface SidecarEntry {
  readonly name: string;
  readonly dir?: string;
}

export interface SidecarMatch extends SidecarTags {
  readonly name: string;
  readonly rel: string;
  readonly exact: boolean;
  readonly auto: boolean;
}

export interface SidecarFile extends SidecarTags {
  readonly id: string;
  readonly name: string;
  readonly exact: boolean;
  readonly auto: boolean;
  readonly data: Uint8Array;
}

/** The part of a vscode.Uri findSidecars reads. */
export interface SidecarUri {
  readonly path: string;
  toString(): string;
}

/** The parts of the `vscode` module findSidecars uses. */
export interface SidecarVscode {
  readonly workspace: {
    readonly fs: {
      readDirectory(uri: SidecarUri): PromiseLike<readonly (readonly [string, number])[]>;
      stat(uri: SidecarUri): PromiseLike<{ readonly size: number }>;
      readFile(uri: SidecarUri): PromiseLike<Uint8Array>;
    };
  };
  readonly Uri: { joinPath(base: SidecarUri, ...parts: string[]): SidecarUri };
  readonly FileType: { readonly Directory: number };
}

export function tagsOf(parts: readonly string[]): SidecarTags {
  let lang = '';
  const flags: string[] = [];
  for (const raw of parts) {
    const keep = raw.replace(/^\d+[_ -]*/, '');
    const p = keep.toLowerCase();
    if (!p) continue;
    if (FLAGS.has(p)) {
      flags.push(p);
      continue;
    }
    if (lang) continue;
    const named = LANG_NAMES.get(p);
    if (named) lang = named;
    else if (/^[a-z]{2,3}([-_][a-z0-9]{2,4})?$/i.test(p)) lang = keep.replace('_', '-');
  }
  return { lang, flags };
}

export function matchSidecars(video: string, entries: readonly SidecarEntry[]): SidecarMatch[] {
  const base = video.replace(/\.[^.]+$/, '').toLowerCase();
  const out: SidecarMatch[] = [];
  const tagged = (name: string, rel: string, parts: string[]): SidecarMatch => {
    const t = tagsOf(parts);
    return { name, rel, ...t, exact: false, auto: !!t.lang || t.flags.length > 0 };
  };
  for (const e of entries) {
    if (!SUB_EXT.test(e.name)) continue;
    const stem = e.name.replace(SUB_EXT, '');
    const low = stem.toLowerCase();
    const dir = e.dir || '';
    const rel = dir ? `${dir}/${e.name}` : e.name;
    const perVideo = dir.includes('/');
    if (low === base) out.push({ name: e.name, rel, lang: '', flags: [], exact: !dir, auto: true });
    else if (low.startsWith(`${base}.`)) out.push(tagged(e.name, rel, stem.slice(base.length + 1).split('.')));
    else if (perVideo) out.push(tagged(e.name, rel, stem.split(/[.]/)));
  }
  const coll = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const rank = (f: SidecarMatch): number => (f.exact ? 0 : f.rel.includes('/') ? 2 : 1);
  return out.sort((a, b) => rank(a) - rank(b) || coll.compare(a.rel, b.rel));
}

export async function findSidecars(
  vscode: SidecarVscode,
  videoUri: SidecarUri,
  log: (msg: string) => void,
): Promise<SidecarFile[]> {
  const fsx = vscode.workspace.fs;
  const dirUri = vscode.Uri.joinPath(videoUri, '..');
  const video = videoUri.path.split('/').pop() ?? '';
  const base = video.replace(/\.[^.]+$/, '').toLowerCase();
  const list = async (uri: SidecarUri): Promise<readonly (readonly [string, number])[]> => {
    try {
      return await fsx.readDirectory(uri);
    } catch {
      return [];
    }
  };
  const entries: SidecarEntry[] = [];
  const DIR = vscode.FileType.Directory;
  for (const [name, type] of await list(dirUri)) {
    if (type & DIR) {
      if (!/^(subs|subtitles)$/i.test(name)) continue;
      for (const [n2, t2] of await list(vscode.Uri.joinPath(dirUri, name))) {
        if (t2 & DIR) {
          if (n2.toLowerCase() !== base) continue;
          for (const [n3, t3] of await list(vscode.Uri.joinPath(dirUri, name, n2)))
            if (!(t3 & DIR)) entries.push({ name: n3, dir: `${name}/${n2}` });
        } else entries.push({ name: n2, dir: name });
      }
    } else entries.push({ name });
  }
  const found = matchSidecars(video, entries).slice(0, 40);
  const files: SidecarFile[] = [];
  let total = 0;
  for (const f of found) {
    const uri = vscode.Uri.joinPath(dirUri, ...f.rel.split('/'));
    try {
      const st = await fsx.stat(uri);
      if (st.size > MAX_BYTES) {
        log(`subtitles: ${f.rel} skipped (${st.size} bytes)`);
        continue;
      }
      if (total + st.size > MAX_TOTAL) {
        log(`subtitles: ${f.rel} skipped (over ${MAX_TOTAL} bytes of subtitles)`);
        continue;
      }
      total += st.size;
      files.push({
        id: uri.toString(),
        name: f.rel,
        lang: f.lang,
        flags: f.flags,
        exact: f.exact,
        auto: f.auto,
        data: new Uint8Array(await fsx.readFile(uri)),
      });
    } catch (e) {
      log(`subtitles: cannot read ${f.rel}: ${messageOf(e)}`);
    }
  }
  return files;
}
