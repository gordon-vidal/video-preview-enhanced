import { SAVED } from './fullscreen-controller';
import type { FullscreenViewer, WorkbenchPort } from './fullscreen-controller';
import type { Disposable } from './disposable';

export interface WorkbenchPanel {
  readonly active: boolean;
  readonly viewColumn?: number | undefined;
  readonly viewType?: string;
}

export interface WorkbenchViewer extends FullscreenViewer {
  readonly disposed: boolean;
  readonly panel: WorkbenchPanel;
}

interface ActiveTab {
  readonly input?: unknown;
}

interface TabGroupLike {
  readonly viewColumn: number | undefined;
  readonly activeTab?: ActiveTab | undefined;
}

/** The slice of vscode this adapter touches; the tab-group events are optional because older hosts lack them. */
export interface WorkbenchVscode {
  readonly window: {
    readonly tabGroups?:
      | {
          readonly activeTabGroup?: TabGroupLike | undefined;
          onDidChangeTabs?(listener: () => void): Disposable;
          onDidChangeTabGroups?(listener: () => void): Disposable;
        }
      | undefined;
    showWarningMessage(message: string): unknown;
  };
  readonly workspace: {
    onDidChangeConfiguration(
      listener: (event: { affectsConfiguration(section: string): boolean }) => unknown,
    ): Disposable;
    getConfiguration(): {
      inspect<T>(section: string): { readonly globalValue?: T } | undefined;
      update(section: string, value: unknown, target: unknown): PromiseLike<void>;
    };
  };
  readonly commands: { executeCommand(command: string): PromiseLike<unknown> };
  readonly ConfigurationTarget: { readonly Global: unknown };
}

export interface WorkbenchState {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void>;
}

const viewTypeOf = (input: unknown): unknown =>
  typeof input === 'object' && input !== null && 'viewType' in input ? input.viewType : undefined;

export class VscodeWorkbench implements WorkbenchPort {
  constructor(
    private readonly vscode: WorkbenchVscode,
    private readonly state: WorkbenchState,
    private readonly viewers: Iterable<WorkbenchViewer>,
    private readonly viewTypes: ReadonlySet<string>,
  ) {}

  /** The viewer whose tab is active; `undefined` while its panel has not reported view state yet, `null` for any other editor. */
  activeViewer(): WorkbenchViewer | null | undefined {
    const group = this.vscode.window.tabGroups?.activeTabGroup;
    if (!group) return [...this.viewers].find((viewer) => !viewer.disposed && viewer.panel.active) ?? null;
    const type = viewTypeOf(group.activeTab?.input);
    if (typeof type !== 'string') return null;
    const panelType = type.replace(/^mainThreadWebview-/, '');
    if (!this.viewTypes.has(panelType) && ![...this.viewers].some((viewer) => viewer.panel.viewType === panelType))
      return null;
    return [...this.viewers].find(
      (viewer) =>
        !viewer.disposed &&
        viewer.panel.active &&
        group.viewColumn === viewer.panel.viewColumn &&
        viewer.panel.viewType === panelType,
    );
  }

  onChange(listener: () => unknown): Disposable {
    const groups = this.vscode.window.tabGroups;
    const tabs = groups?.onDidChangeTabs?.(() => {
      listener();
    });
    const layout = groups?.onDidChangeTabGroups?.(() => {
      listener();
    });
    return {
      dispose() {
        tabs?.dispose();
        layout?.dispose();
      },
    };
  }

  onSavedChange(listener: () => unknown): Disposable {
    return this.vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(SAVED)) return listener();
      return undefined;
    });
  }

  getGlobal<T>(key: string): T | undefined {
    return this.vscode.workspace.getConfiguration().inspect<T>(key)?.globalValue;
  }

  updateGlobal(key: string, value: unknown): PromiseLike<void> {
    return this.vscode.workspace.getConfiguration().update(key, value, this.vscode.ConfigurationTarget.Global);
  }

  executeCommand(command: string): PromiseLike<unknown> {
    return this.vscode.commands.executeCommand(command);
  }

  warn(text: string): void {
    this.vscode.window.showWarningMessage(text);
  }

  getState<T>(key: string): T | undefined {
    return this.state.get<T>(key);
  }
  updateState(key: string, value: unknown): PromiseLike<void> {
    return this.state.update(key, value);
  }
}
