import { describe, expect, it, vi } from 'vitest';
import { SAVED } from '../../src/ts/fullscreen-controller';
import { VscodeWorkbench } from '../../src/ts/vscode-workbench';
import type { WorkbenchState, WorkbenchViewer, WorkbenchVscode } from '../../src/ts/vscode-workbench';

const GLOBAL = Symbol('global target');
const PLAYER = 'videoPreviewEnhanced.player';
const COMPARE = 'videoPreviewEnhanced.compare';

interface Group {
  viewColumn: number | undefined;
  activeTab?: { input?: unknown } | undefined;
}

const makeViewer = (
  viewType: string,
  overrides: { active?: boolean; viewColumn?: number | undefined; disposed?: boolean } = {},
): WorkbenchViewer => ({
  disposed: overrides.disposed ?? false,
  panel: {
    active: overrides.active ?? true,
    viewColumn: 'viewColumn' in overrides ? overrides.viewColumn : 1,
    viewType,
  },
  post: () => undefined,
});

const tabInput = (viewType: unknown): { input: unknown } => ({ input: { viewType } });

function setup(options: { group?: Group | undefined; viewers?: WorkbenchViewer[]; tabEvents?: boolean } = {}) {
  const tabsListeners: Array<() => void> = [];
  const layoutListeners: Array<() => void> = [];
  const configListeners: Array<(e: { affectsConfiguration(section: string): boolean }) => unknown> = [];
  const disposed: string[] = [];
  const settings = new Map<string, unknown>();
  const updates: Array<{ key: string; value: unknown; target: unknown }> = [];
  const executed: string[] = [];
  const warnings: string[] = [];
  const tabGroups: NonNullable<WorkbenchVscode['window']['tabGroups']> | undefined =
    'group' in options && options.group === undefined && !options.tabEvents
      ? undefined
      : {
          activeTabGroup: options.group,
          ...(options.tabEvents === false
            ? {}
            : {
                onDidChangeTabs: (l: () => void) => {
                  tabsListeners.push(l);
                  return {
                    dispose: () => {
                      disposed.push('tabs');
                    },
                  };
                },
                onDidChangeTabGroups: (l: () => void) => {
                  layoutListeners.push(l);
                  return {
                    dispose: () => {
                      disposed.push('layout');
                    },
                  };
                },
              }),
        };
  const vscode: WorkbenchVscode = {
    window: {
      tabGroups,
      showWarningMessage: (m) => {
        warnings.push(m);
      },
    },
    workspace: {
      onDidChangeConfiguration: (l) => {
        configListeners.push(l);
        return {
          dispose: () => {
            disposed.push('config');
          },
        };
      },
      getConfiguration: () => ({
        inspect: <T>(key: string) => (settings.has(key) ? { globalValue: settings.get(key) as T } : {}),
        update: async (key, value, target) => {
          updates.push({ key, value, target });
        },
      }),
    },
    commands: {
      executeCommand: async (command) => {
        executed.push(command);
        return 'result';
      },
    },
    ConfigurationTarget: { Global: GLOBAL },
  };
  const store = new Map<string, unknown>();
  const state: WorkbenchState = {
    get: <T>(key: string) => store.get(key) as T | undefined,
    update: async (key, value) => {
      store.set(key, value);
    },
  };
  const viewers = new Set<WorkbenchViewer>(options.viewers ?? []);
  const workbench = new VscodeWorkbench(vscode, state, viewers, new Set([PLAYER, COMPARE]));
  return {
    workbench,
    viewers,
    tabsListeners,
    layoutListeners,
    configListeners,
    disposed,
    settings,
    updates,
    executed,
    warnings,
    store,
  };
}

describe('activeViewer with tab groups', () => {
  it('recognizes the registered Compare panel in the active group', () => {
    const viewer = makeViewer(COMPARE);
    const { workbench } = setup({
      group: { viewColumn: 1, activeTab: tabInput(`mainThreadWebview-${COMPARE}`) },
      viewers: [viewer],
    });
    expect(workbench.activeViewer()).toBe(viewer);
  });

  it('also reads a tab type without the mainThreadWebview prefix', () => {
    const viewer = makeViewer(PLAYER);
    const { workbench } = setup({ group: { viewColumn: 1, activeTab: tabInput(PLAYER) }, viewers: [viewer] });
    expect(workbench.activeViewer()).toBe(viewer);
  });

  it('answers undefined while the panel has not reported view state yet', () => {
    const viewer = makeViewer(COMPARE, { active: false });
    const { workbench } = setup({
      group: { viewColumn: 1, activeTab: tabInput(`mainThreadWebview-${COMPARE}`) },
      viewers: [viewer],
    });
    expect(workbench.activeViewer()).toBeUndefined();
  });

  it('answers undefined for a disposed viewer and for one in another column', () => {
    const group = { viewColumn: 1, activeTab: tabInput(PLAYER) };
    expect(
      setup({ group, viewers: [makeViewer(PLAYER, { disposed: true })] }).workbench.activeViewer(),
    ).toBeUndefined();
    expect(setup({ group, viewers: [makeViewer(PLAYER, { viewColumn: 2 })] }).workbench.activeViewer()).toBeUndefined();
  });

  it('picks the viewer of the right type and column among several', () => {
    const other = makeViewer(PLAYER, { viewColumn: 2 });
    const wrongType = makeViewer(COMPARE, { viewColumn: 1 });
    const right = makeViewer(PLAYER, { viewColumn: 1 });
    const { workbench } = setup({
      group: { viewColumn: 1, activeTab: tabInput(PLAYER) },
      viewers: [other, wrongType, right],
    });
    expect(workbench.activeViewer()).toBe(right);
  });

  it('answers null for an unrelated webview, so Theater exits', () => {
    const { workbench } = setup({
      group: { viewColumn: 1, activeTab: tabInput('mainThreadWebview-other.extension') },
      viewers: [makeViewer(COMPARE)],
    });
    expect(workbench.activeViewer()).toBeNull();
  });

  it('answers null for a text editor even while a panel claims to be active', () => {
    const viewer = makeViewer(COMPARE);
    for (const activeTab of [
      { input: {} },
      { input: undefined },
      { input: null },
      { input: 'text' },
      undefined,
      tabInput(7),
    ]) {
      expect(setup({ group: { viewColumn: 1, activeTab }, viewers: [viewer] }).workbench.activeViewer()).toBeNull();
    }
  });

  it('accepts a panel type no registered type names when a viewer holds it', () => {
    const viewer = makeViewer('videoPreviewEnhanced.extra');
    const { workbench } = setup({
      group: { viewColumn: 1, activeTab: tabInput('mainThreadWebview-videoPreviewEnhanced.extra') },
      viewers: [viewer],
    });
    expect(workbench.activeViewer()).toBe(viewer);
  });

  it('sees viewers added after construction', () => {
    const { workbench, viewers } = setup({ group: { viewColumn: 1, activeTab: tabInput(PLAYER) } });
    expect(workbench.activeViewer()).toBeUndefined();
    const viewer = makeViewer(PLAYER);
    viewers.add(viewer);
    expect(workbench.activeViewer()).toBe(viewer);
  });
});

describe('activeViewer without tab groups', () => {
  it('falls back to the first live active panel', () => {
    const dead = makeViewer(PLAYER, { disposed: true });
    const idle = makeViewer(PLAYER, { active: false });
    const live = makeViewer(COMPARE);
    const { workbench } = setup({ group: undefined, viewers: [dead, idle, live] });
    expect(workbench.activeViewer()).toBe(live);
  });

  it('answers null when no panel is active', () => {
    expect(
      setup({ group: undefined, viewers: [makeViewer(PLAYER, { active: false })] }).workbench.activeViewer(),
    ).toBeNull();
    expect(setup({ group: undefined }).workbench.activeViewer()).toBeNull();
  });
});

describe('onChange', () => {
  it('calls the listener for tab and layout changes', () => {
    const { workbench, tabsListeners, layoutListeners } = setup({ group: undefined, tabEvents: true });
    const listener = vi.fn();
    workbench.onChange(listener);
    tabsListeners[0]?.();
    layoutListeners[0]?.();
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('calls the listener without arguments', () => {
    const { workbench, tabsListeners } = setup({ group: undefined, tabEvents: true });
    const listener = vi.fn();
    workbench.onChange(listener);
    tabsListeners[0]?.();
    expect(listener).toHaveBeenCalledWith();
  });

  it('disposes both subscriptions', () => {
    const { workbench, disposed } = setup({ group: undefined, tabEvents: true });
    workbench.onChange(vi.fn()).dispose();
    expect(disposed.sort()).toEqual(['layout', 'tabs']);
  });

  it('tolerates a host without tab-group events', () => {
    const { workbench } = setup({ group: { viewColumn: 1 }, tabEvents: false });
    expect(() => workbench.onChange(vi.fn()).dispose()).not.toThrow();
  });

  it('tolerates a host without tab groups at all', () => {
    const { workbench } = setup({ group: undefined });
    expect(() => workbench.onChange(vi.fn()).dispose()).not.toThrow();
  });
});

describe('onSavedChange', () => {
  it('calls the listener only for a change that affects the saved fullscreen record', () => {
    const { workbench, configListeners } = setup();
    const listener = vi.fn().mockReturnValue('listened');
    workbench.onSavedChange(listener);
    const seen: string[] = [];
    const result = configListeners[0]?.({
      affectsConfiguration: (s) => {
        seen.push(s);
        return s === SAVED;
      },
    });
    expect(seen).toEqual([SAVED]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(result).toBe('listened');
    expect(configListeners[0]?.({ affectsConfiguration: () => false })).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('hands back the configuration subscription to dispose', () => {
    const { workbench, disposed } = setup();
    workbench.onSavedChange(vi.fn()).dispose();
    expect(disposed).toEqual(['config']);
  });
});

describe('settings, commands and state', () => {
  it('reads the user-level value of a setting', () => {
    const { workbench, settings } = setup();
    expect(workbench.getGlobal('breadcrumbs.enabled')).toBeUndefined();
    settings.set('breadcrumbs.enabled', false);
    expect(workbench.getGlobal('breadcrumbs.enabled')).toBe(false);
    settings.set(SAVED, { 'breadcrumbs.enabled': true });
    expect(workbench.getGlobal(SAVED)).toEqual({ 'breadcrumbs.enabled': true });
  });

  it('writes a setting at the user level, undefined included', async () => {
    const { workbench, updates } = setup();
    await workbench.updateGlobal('window.commandCenter', false);
    await workbench.updateGlobal('window.commandCenter', undefined);
    expect(updates).toEqual([
      { key: 'window.commandCenter', value: false, target: GLOBAL },
      { key: 'window.commandCenter', value: undefined, target: GLOBAL },
    ]);
  });

  it('runs a command and answers its result', async () => {
    const { workbench, executed } = setup();
    await expect(workbench.executeCommand('workbench.action.toggleFullScreen')).resolves.toBe('result');
    expect(executed).toEqual(['workbench.action.toggleFullScreen']);
  });

  it('shows a warning', () => {
    const { workbench, warnings } = setup();
    workbench.warn('Could not enter Theater');
    expect(warnings).toEqual(['Could not enter Theater']);
  });

  it('reads and writes extension state', async () => {
    const { workbench, store } = setup();
    expect(workbench.getState('theater.confirmed')).toBeUndefined();
    await workbench.updateState('theater.confirmed', true);
    expect(store.get('theater.confirmed')).toBe(true);
    expect(workbench.getState('theater.confirmed')).toBe(true);
  });
});
