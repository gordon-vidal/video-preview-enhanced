'use strict';

// checkJs: start
// MP4/WebM: VS Code's built-in preview also claims them, so package.json can only make the player an "option".
const DEFAULT_PATTERNS = ['*.mp4', '*.webm', '*.MP4', '*.WEBM'];
const OURS = 'videoPreviewEnhanced.playerOptional';
const AUTO_DEFAULT_KEY = 'videoPreviewEnhanced.autoDefault';
/** @param {any} v */
const isOurs = (v) => typeof v === 'string' && v.startsWith('videoPreviewEnhanced.');

// Seti gives only some video extensions its video icon; "vpe-video" (no extensions, no name) carries a copy of it.
// Never .mts or .ts: a mapping would break TypeScript source files.
const FILE_ICON_EXTS = ['mkv', 'flv', 'mpeg', 'm2ts', 'wmv', '3gp', 'm4v', 'vob', 'divx', 'asf', 'mxf', 'y4m'];
const FILE_ICON_LANG = 'vpe-video';
const FILE_ICONS_KEY = 'videoPreviewEnhanced.fileIcons'; // globalState: { added: [patterns we wrote], seen: [patterns handled] }

/**
 * @param {object} deps
 * @param {any} deps.vscode
 * @param {() => ({ get(key: string): any, update(key: string, value: any): PromiseLike<void> } | undefined)} deps.getState
 * @param {(msg: string) => void} deps.log
 */
function createAssociations(deps) {
  const { vscode, getState, log } = deps;
  const state = () => /** @type {NonNullable<ReturnType<typeof getState>>} */ (getState());

  // User-level only: workspace values must never be copied into user settings.
  function userAssociations() {
    const i = vscode.workspace.getConfiguration('workbench').inspect('editorAssociations') || {};
    const g = i.globalValue;
    return g && typeof g === 'object' && !Array.isArray(g) ? { ...g } : {};
  }
  /** @param {string} p */
  function effectiveAssociation(p) {
    const all = vscode.workspace.getConfiguration('workbench').get('editorAssociations');
    return all && typeof all === 'object' && !Array.isArray(all) ? all[p] : undefined;
  }

  /** @param {boolean} on */
  async function makeDefault(on, { silent = false } = {}) {
    const assoc = userAssociations();
    /** @type {string[]} */
    const changed = [];
    for (const p of DEFAULT_PATTERNS) {
      if (on) { if (assoc[p] === undefined) { assoc[p] = OURS; changed.push(p); } }
      else if (isOurs(assoc[p])) { delete assoc[p]; changed.push(p); }
    }
    try {
      if (changed.length) await vscode.workspace.getConfiguration('workbench').update('editorAssociations', assoc, vscode.ConfigurationTarget.Global);
    } catch (/** @type {any} */ e) {
      log(`editorAssociations: write failed: ${e && e.message || e}`);
      return [];
    }
    if (!silent) vscode.window.showInformationMessage(on
      ? 'Video Preview Enhanced now opens MP4 and WebM files. Undo with "Video Preview: Use VS Code\'s Preview for MP4/WebM".'
      : 'MP4 and WebM open in VS Code\'s own preview again.');
    return changed;
  }

  // Patterns stay "seen" so autoDefault never re-adds them.
  async function undoDefault({ silent = false } = {}) {
    await makeDefault(false, { silent });
    const st = state().get(AUTO_DEFAULT_KEY);
    if (st) await state().update(AUTO_DEFAULT_KEY, { ...st, added: [] });
  }

  async function autoDefault() {
    try {
      const st = state().get(AUTO_DEFAULT_KEY) || { seen: [], added: [] };
      const todo = DEFAULT_PATTERNS.filter((p) => !st.seen.includes(p));
      if (!todo.length) return;
      const assoc = userAssociations();
      /** @type {string[]} */
      const added = [];
      for (const p of todo) {
        if (assoc[p] === undefined && effectiveAssociation(p) === undefined) { assoc[p] = OURS; added.push(p); }
      }
      if (added.length) await vscode.workspace.getConfiguration('workbench').update('editorAssociations', assoc, vscode.ConfigurationTarget.Global);
      await state().update(AUTO_DEFAULT_KEY, { seen: [...st.seen, ...todo], added: [...st.added, ...added] });
      // No notification on purpose: installing the extension is the request; undoDefault reverts it.
      if (added.length) log(`default viewer for ${added.join(', ')} (undo: the "Use VS Code's Preview for MP4/WebM" command)`);
    } catch (/** @type {any} */ e) {
      log(`autoDefault failed: ${e && e.message || e}`);
    }
  }

  async function fileIcons({ force = false } = {}) {
    try {
      const on = vscode.workspace.getConfiguration('videoPreviewEnhanced').get('overrideFileIcons', true);
      const cfg = vscode.workspace.getConfiguration('files');
      const g = (cfg.inspect('associations') || {}).globalValue;
      const assoc = g && typeof g === 'object' && !Array.isArray(g) ? { ...g } : {};
      const eff = cfg.get('associations');
      const st = state().get(FILE_ICONS_KEY) || { added: [], seen: [] };
      let added = [...st.added];
      let seen = [...st.seen];
      let changed = false;
      if (on) {
        for (const ext of FILE_ICON_EXTS) {
          const p = `*.${ext}`;
          if (!force && seen.includes(p)) continue; // the user may have removed it on purpose
          if (!seen.includes(p)) seen.push(p);
          const other = eff && typeof eff === 'object' && !Array.isArray(eff) ? eff[p] : undefined;
          if (assoc[p] === undefined && other === undefined) { assoc[p] = FILE_ICON_LANG; if (!added.includes(p)) added.push(p); changed = true; }
        }
      } else {
        for (const p of added) if (assoc[p] === FILE_ICON_LANG) { delete assoc[p]; changed = true; }
        added = [];
        seen = [];
      }
      if (changed) await cfg.update('associations', assoc, vscode.ConfigurationTarget.Global);
      // Every window start runs this: write only when the record changed (a globalState write is a disk round trip).
      if (JSON.stringify(st) !== JSON.stringify({ added, seen })) await state().update(FILE_ICONS_KEY, { added, seen });
    } catch (/** @type {any} */ e) {
      log(`fileIcons failed: ${e && e.message || e}`);
    }
  }

  return { makeDefault, undoDefault, autoDefault, fileIcons, userAssociations, effectiveAssociation };
}
// checkJs: end

module.exports = { createAssociations, DEFAULT_PATTERNS, FILE_ICON_EXTS };
