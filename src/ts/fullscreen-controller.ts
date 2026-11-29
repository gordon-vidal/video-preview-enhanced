const OVERRIDES = {
  'breadcrumbs.enabled': false,
  'window.commandCenter': false,
  'workbench.layoutControl.enabled': false,
  'workbench.editor.showTabs': 'none',
  'workbench.editor.editorActionsLocation': 'hidden',
  'workbench.activityBar.location': 'hidden',
  'workbench.statusBar.visible': false,
} as const;

type Setting = keyof typeof OVERRIDES;
type Value = boolean | string | undefined;
type Snapshot = Partial<Record<Setting, Value>>;
const SETTINGS = Object.keys(OVERRIDES) as Setting[];
const SNAPSHOT = 'theater.snapshot';
const REMEMBER = 'theater.confirmed';

type FullscreenEvent =
  | { type: 'fullscreen'; active: boolean }
  | { type: 'fullscreenConfirm'; pending: boolean };

export interface FullscreenViewer {
  post(event: FullscreenEvent): void;
}

export interface WorkbenchPort {
  activeViewer(): FullscreenViewer | null | undefined;
  activeTab(): object | undefined;
  onChange(listener: (closed?: readonly object[]) => Promise<void>): { dispose(): void };
  getGlobal(key: Setting): Value;
  updateGlobal(key: Setting, value: Value): PromiseLike<void>;
  getState(key: typeof SNAPSHOT): Snapshot | undefined;
  getState(key: typeof REMEMBER): boolean | undefined;
  updateState(key: typeof SNAPSHOT | typeof REMEMBER, value: Snapshot | boolean | undefined): PromiseLike<void>;
  executeCommand(command: string): PromiseLike<unknown>;
}

export class FullscreenController {
  private queue = Promise.resolve();
  private tab: object | undefined;
  private viewer: FullscreenViewer | undefined;
  private pending: FullscreenViewer | undefined;
  private snapshot: Snapshot | undefined;
  private disposed = false;
  private readonly events: { dispose(): void };

  constructor(private readonly workbench: WorkbenchPort, private readonly report: (error: unknown) => void) {
    this.events = workbench.onChange((closed) => this.enqueue(async () => {
      if (this.tab && closed?.includes(this.tab)) await this.exit();
      else await this.reconcile();
    }));
  }

  recover(): Promise<void> {
    return this.enqueue(() => this.restoreSavedSnapshot());
  }

  toggle(viewer: FullscreenViewer): Promise<void> {
    return this.enqueue(async () => {
      if (this.disposed || this.workbench.activeViewer() !== viewer) return;
      if (this.snapshot) {
        await this.exit();
      } else if (this.pending === viewer) {
        this.clearConfirmation();
      } else if (this.workbench.getState(REMEMBER)) {
        await this.enter(viewer);
      } else {
        this.clearConfirmation();
        this.pending = viewer;
        viewer.post({ type: 'fullscreenConfirm', pending: true });
      }
    });
  }

  confirm(viewer: FullscreenViewer, answer: 'remember' | 'once' | 'cancel'): Promise<void> {
    return this.enqueue(async () => {
      if (this.pending !== viewer) return;
      this.clearConfirmation();
      if (answer === 'cancel' || this.disposed || this.workbench.activeViewer() !== viewer) return;
      await this.enter(viewer);
      if (answer === 'remember') await this.workbench.updateState(REMEMBER, true);
    });
  }

  sync(viewer: FullscreenViewer): Promise<void> {
    return this.enqueue(async () => {
      if (this.disposed || this.workbench.activeViewer() !== viewer) return;
      const wasActive = this.viewer === viewer;
      await this.reconcile();
      if (wasActive && this.viewer === viewer) viewer.post({ type: 'fullscreen', active: true });
      if (this.pending === viewer) viewer.post({ type: 'fullscreenConfirm', pending: true });
    });
  }

  viewerClosed(viewer: FullscreenViewer): Promise<void> {
    return this.enqueue(async () => {
      if (this.pending === viewer) this.clearConfirmation();
      if (this.viewer === viewer) await this.exit();
    });
  }

  dispose(): Promise<void> {
    this.disposed = true;
    this.events.dispose();
    return this.enqueue(async () => {
      this.clearConfirmation();
      await this.exit();
    });
  }

  private enqueue(action: () => Promise<void>): Promise<void> {
    this.queue = this.queue.then(action).catch(this.report);
    return this.queue;
  }

  private clearConfirmation(): void {
    this.pending?.post({ type: 'fullscreenConfirm', pending: false });
    this.pending = undefined;
  }

  private async reconcile(): Promise<void> {
    const active = this.workbench.activeViewer();
    if (this.pending && this.pending !== active) this.clearConfirmation();
    if (!this.snapshot || active === undefined || active === this.viewer) return;
    if (!active) {
      await this.exit();
      return;
    }
    this.viewer?.post({ type: 'fullscreen', active: false });
    this.viewer = active;
    this.tab = this.workbench.activeTab();
    active.post({ type: 'fullscreen', active: true });
  }

  private async enter(viewer: FullscreenViewer): Promise<void> {
    await this.restoreSavedSnapshot();
    if (this.disposed || this.workbench.activeViewer() !== viewer) return;
    const tab = this.workbench.activeTab();
    const snapshot: Snapshot = {};
    for (const key of SETTINGS) snapshot[key] = this.workbench.getGlobal(key);
    await this.workbench.updateState(SNAPSHOT, snapshot);
    this.snapshot = snapshot;
    this.viewer = viewer;
    this.tab = tab;
    try {
      for (const key of SETTINGS) {
        if (snapshot[key] !== OVERRIDES[key]) await this.workbench.updateGlobal(key, OVERRIDES[key]);
      }
      for (const command of ['closeSidebar', 'closeAuxiliaryBar', 'closePanel', 'maximizeEditorHideSidebar']) {
        await this.workbench.executeCommand(`workbench.action.${command}`);
      }
    } catch (error) {
      await this.exit();
      throw error;
    }
    if (this.workbench.activeViewer() === viewer) viewer.post({ type: 'fullscreen', active: true });
    else await this.reconcile();
  }

  private async exit(): Promise<void> {
    if (!this.snapshot) return;
    await this.restore(this.snapshot);
    this.snapshot = undefined;
    this.viewer?.post({ type: 'fullscreen', active: false });
    this.viewer = undefined;
    this.tab = undefined;
  }

  private async restoreSavedSnapshot(): Promise<void> {
    const snapshot = this.workbench.getState(SNAPSHOT);
    if (snapshot) await this.restore(snapshot);
  }

  private async restore(snapshot: Snapshot): Promise<void> {
    for (const key of SETTINGS) {
      if (snapshot[key] !== OVERRIDES[key] && this.workbench.getGlobal(key) === OVERRIDES[key]) {
        await this.workbench.updateGlobal(key, snapshot[key]);
      }
    }
    await this.workbench.updateState(SNAPSHOT, undefined);
  }
}
