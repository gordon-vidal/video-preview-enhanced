import type { IPageStateStore } from '../../../media/session/contracts';
import type { UiPrefsStore, UiPrefValues } from './host';

/** The saved-page field the choices live in; media/session/PageStateStore.ts keeps it across the page's own saves. */
const FIELD = 'ui';

const oneOf = <T extends string>(v: unknown, ...allowed: readonly T[]): T | undefined =>
  typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : undefined;

/** Only known keys with known values survive: the saved state is the webview's, so it may hold anything. */
export function cleanUiPrefs(raw: unknown): Partial<UiPrefValues> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const r = raw as Record<string, unknown>;
  const barMode = oneOf(r['barMode'], 'dock', 'float');
  const railSide = oneOf(r['railSide'], 'left', 'right');
  const railDock = oneOf(r['railDock'], 'dock', 'float');
  return {
    ...(barMode ? { barMode } : {}),
    ...(railSide ? { railSide } : {}),
    ...(railDock ? { railDock } : {}),
  };
}

/** The Svelte player's choices in the page's saved state (vscode.setState): they survive a reload of the tab. */
export function pageStatePrefs(state: Pick<IPageStateStore, 'load' | 'merge'>): UiPrefsStore {
  const read = (): Partial<UiPrefValues> => cleanUiPrefs(state.load()[FIELD]);
  return {
    read,
    write: (patch) => {
      try {
        state.merge({ [FIELD]: { ...read(), ...patch } });
      } catch {
        /* the panel is closing */
      }
    },
  };
}
