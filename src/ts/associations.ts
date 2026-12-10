import { messageOf } from './activation/errors';
// MP4/WebM: VS Code's built-in preview also claims them, so package.json can only make the player an "option".
export const DEFAULT_PATTERNS: readonly string[] = ['*.mp4', '*.webm', '*.MP4', '*.WEBM'];
const OURS = 'videoPreviewEnhanced.playerOptional';
const AUTO_DEFAULT_KEY = 'videoPreviewEnhanced.autoDefault';
const isOurs = (v: unknown): boolean => typeof v === 'string' && v.startsWith('videoPreviewEnhanced.');

// Seti gives only some video extensions its video icon; "vpe-video" (no extensions, no name) carries a copy of it.
// Never .mts or .ts: a mapping would break TypeScript source files.
export const FILE_ICON_EXTS: readonly string[] = [
  'mkv',
  'flv',
  'mpeg',
  'm2ts',
  'wmv',
  '3gp',
  'm4v',
  'vob',
  'divx',
  'asf',
  'mxf',
  'y4m',
];
const FILE_ICON_LANG = 'vpe-video';
const FILE_ICONS_KEY = 'videoPreviewEnhanced.fileIcons';

type AssociationMap = Record<string, unknown>;

/** The slice of a vscode.WorkspaceConfiguration this module reads and writes. */
export interface AssociationsConfiguration {
  get<T>(section: string, defaultValue: T): T;
  get<T>(section: string): T | undefined;
  inspect(section: string): { readonly globalValue?: unknown } | undefined;
  update(section: string, value: unknown, target: unknown): PromiseLike<void>;
}

/** The slice of a vscode.Memento this module uses. */
export interface AssociationsState {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void>;
}

export interface AssociationsVscode {
  readonly workspace: { getConfiguration(section?: string): AssociationsConfiguration };
  readonly window: { showInformationMessage(message: string): unknown };
  readonly ConfigurationTarget: { readonly Global: unknown };
}

export interface AssociationsDeps {
  readonly vscode: AssociationsVscode;
  readonly getState: () => AssociationsState | undefined;
  readonly log: (message: string) => void;
}

/** globalState record: patterns we wrote (`added`) and patterns already handled (`seen`, so a user's removal sticks). */
export interface PatternRecord {
  readonly added: readonly string[];
  readonly seen: readonly string[];
}

export interface QuietOption {
  readonly silent?: boolean;
}
export interface FileIconsOption {
  readonly force?: boolean;
}

export interface Associations {
  makeDefault(on: boolean, options?: QuietOption): Promise<string[]>;
  undoDefault(options?: QuietOption): Promise<void>;
  autoDefault(): Promise<void>;
  fileIcons(options?: FileIconsOption): Promise<void>;
  userAssociations(): AssociationMap;
  effectiveAssociation(pattern: string): unknown;
}

const isRecord = (v: unknown): v is AssociationMap => !!v && typeof v === 'object' && !Array.isArray(v);

export function createAssociations(deps: AssociationsDeps): Associations {
  const { vscode, getState, log } = deps;
  const state = (): AssociationsState => {
    const current = getState();
    if (!current) throw new TypeError('associations: the extension state is not ready');
    return current;
  };

  // User-level only: workspace values must never be copied into user settings.
  function userAssociations(): AssociationMap {
    const global = vscode.workspace.getConfiguration('workbench').inspect('editorAssociations')?.globalValue;
    return isRecord(global) ? { ...global } : {};
  }

  function effectiveAssociation(pattern: string): unknown {
    const all = vscode.workspace.getConfiguration('workbench').get<unknown>('editorAssociations');
    return isRecord(all) ? all[pattern] : undefined;
  }

  async function makeDefault(on: boolean, { silent = false }: QuietOption = {}): Promise<string[]> {
    const assoc = userAssociations();
    const changed: string[] = [];
    for (const p of DEFAULT_PATTERNS) {
      if (on) {
        if (assoc[p] === undefined) {
          assoc[p] = OURS;
          changed.push(p);
        }
      } else if (isOurs(assoc[p])) {
        delete assoc[p];
        changed.push(p);
      }
    }
    try {
      if (changed.length)
        await vscode.workspace
          .getConfiguration('workbench')
          .update('editorAssociations', assoc, vscode.ConfigurationTarget.Global);
    } catch (e) {
      log(`editorAssociations: write failed: ${messageOf(e)}`);
      return [];
    }
    if (!silent)
      vscode.window.showInformationMessage(
        on
          ? 'Video Preview Enhanced now opens MP4 and WebM files. Undo with "Video Preview: Use VS Code\'s Preview for MP4/WebM".'
          : "MP4 and WebM open in VS Code's own preview again.",
      );
    return changed;
  }

  // Patterns stay "seen" so autoDefault never re-adds them.
  async function undoDefault({ silent = false }: QuietOption = {}): Promise<void> {
    await makeDefault(false, { silent });
    const st = state().get<PatternRecord>(AUTO_DEFAULT_KEY);
    if (st) await state().update(AUTO_DEFAULT_KEY, { ...st, added: [] });
  }

  async function autoDefault(): Promise<void> {
    try {
      const st = state().get<PatternRecord>(AUTO_DEFAULT_KEY) || { seen: [], added: [] };
      const todo = DEFAULT_PATTERNS.filter((p) => !st.seen.includes(p));
      if (!todo.length) return;
      const assoc = userAssociations();
      const added: string[] = [];
      for (const p of todo) {
        if (assoc[p] === undefined && effectiveAssociation(p) === undefined) {
          assoc[p] = OURS;
          added.push(p);
        }
      }
      if (added.length)
        await vscode.workspace
          .getConfiguration('workbench')
          .update('editorAssociations', assoc, vscode.ConfigurationTarget.Global);
      await state().update(AUTO_DEFAULT_KEY, { seen: [...st.seen, ...todo], added: [...st.added, ...added] });
      // No notification on purpose: installing the extension is the request; undoDefault reverts it.
      if (added.length)
        log(`default viewer for ${added.join(', ')} (undo: the "Use VS Code's Preview for MP4/WebM" command)`);
    } catch (e) {
      log(`autoDefault failed: ${messageOf(e)}`);
    }
  }

  async function fileIcons({ force = false }: FileIconsOption = {}): Promise<void> {
    try {
      const on = vscode.workspace.getConfiguration('videoPreviewEnhanced').get('overrideFileIcons', true);
      const cfg = vscode.workspace.getConfiguration('files');
      const global = cfg.inspect('associations')?.globalValue;
      const assoc = isRecord(global) ? { ...global } : {};
      const eff = cfg.get<unknown>('associations');
      const st = state().get<PatternRecord>(FILE_ICONS_KEY) || { added: [], seen: [] };
      let added = [...st.added];
      let seen = [...st.seen];
      let changed = false;
      if (on) {
        for (const ext of FILE_ICON_EXTS) {
          const p = `*.${ext}`;
          if (!force && seen.includes(p)) continue; // the user may have removed it on purpose
          if (!seen.includes(p)) seen.push(p);
          const other = isRecord(eff) ? eff[p] : undefined;
          if (assoc[p] === undefined && other === undefined) {
            assoc[p] = FILE_ICON_LANG;
            if (!added.includes(p)) added.push(p);
            changed = true;
          }
        }
      } else {
        for (const p of added)
          if (assoc[p] === FILE_ICON_LANG) {
            delete assoc[p];
            changed = true;
          }
        added = [];
        seen = [];
      }
      if (changed) await cfg.update('associations', assoc, vscode.ConfigurationTarget.Global);
      // Every window start runs this: write only when the record changed (a globalState write is a disk round trip).
      if (JSON.stringify(st) !== JSON.stringify({ added, seen })) await state().update(FILE_ICONS_KEY, { added, seen });
    } catch (e) {
      log(`fileIcons failed: ${messageOf(e)}`);
    }
  }

  return { makeDefault, undoDefault, autoDefault, fileIcons, userAssociations, effectiveAssociation };
}
