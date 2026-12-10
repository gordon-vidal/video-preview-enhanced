import type { HostToPage } from '../../media/wire/hostToPage';
import type { Disposable } from './disposable';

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
type Snapshot = Partial<Record<Setting, Exclude<Value, undefined> | null>>;
const SETTINGS = Object.keys(OVERRIDES) as Setting[];
export const SAVED = 'videoPreviewEnhanced.fullscreen.saved';
const REMEMBER = 'theater.confirmed';

type FullscreenEvent = HostToPage<'fullscreen' | 'fullscreenConfirm' | 'toast'>;

export interface FullscreenViewer {
  post(event: FullscreenEvent): void;
}

export interface WorkbenchPort {
  activeViewer(): FullscreenViewer | null | undefined;
  onChange(listener: () => Promise<void>): Disposable;
  onSavedChange(listener: () => Promise<void>): Disposable;
  getGlobal(key: Setting): Value;
  getGlobal(key: typeof SAVED): Snapshot | undefined;
  updateGlobal(key: Setting, value: Value): PromiseLike<void>;
  updateGlobal(key: typeof SAVED, value: Snapshot | undefined): PromiseLike<void>;
  getState(key: typeof REMEMBER): boolean | undefined;
  updateState(key: typeof REMEMBER, value: boolean): PromiseLike<void>;
  executeCommand(command: string): PromiseLike<unknown>;
  warn(text: string): void;
}

export class FullscreenController {
  private queue = Promise.resolve();
  private viewer: FullscreenViewer | undefined;
  private pending: FullscreenViewer | undefined;
  private disposed = false;
  private readonly events: Disposable[];

  constructor(
    private readonly workbench: WorkbenchPort,
    private readonly report: (error: unknown) => void,
  ) {
    this.events = [
      workbench.onChange(() => this.enqueue(() => this.reconcile())),
      workbench.onSavedChange(() =>
        this.enqueue(async () => {
          if (!workbench.getGlobal(SAVED)) this.setViewer(undefined);
        }),
      ),
    ];
  }

  toggle(viewer: FullscreenViewer): Promise<void> {
    return this.enqueue(async () => {
      if (this.workbench.activeViewer() !== viewer) return;
      if (this.viewer) {
        await this.restore(viewer);
      } else if (this.pending === viewer) {
        this.clearConfirmation();
      } else if (this.workbench.getGlobal(SAVED) || this.workbench.getState(REMEMBER)) {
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
      if (answer === 'cancel' || this.workbench.activeViewer() !== viewer) return;
      await this.enter(viewer);
      if (answer === 'remember') await this.workbench.updateState(REMEMBER, true);
    });
  }

  sync(viewer: FullscreenViewer | null | undefined): Promise<void> {
    return this.enqueue(async () => {
      if (!viewer || this.workbench.activeViewer() !== viewer) return;
      if (this.workbench.getGlobal(SAVED)) {
        this.clearConfirmation();
        if (this.viewer === viewer) viewer.post({ type: 'fullscreen', active: true });
        else this.setViewer(viewer);
      }
      if (this.pending === viewer) viewer.post({ type: 'fullscreenConfirm', pending: true });
    });
  }

  viewerClosed(viewer: FullscreenViewer): Promise<void> {
    return this.enqueue(async () => {
      if (this.pending === viewer) this.clearConfirmation();
      if (this.viewer === viewer) await this.reconcile();
    });
  }

  exit(): Promise<void> {
    return this.enqueue(() => this.restore(this.workbench.activeViewer() ?? this.viewer));
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const event of this.events) event.dispose();
    await this.queue;
  }

  private enqueue(action: () => Promise<void>): Promise<void> {
    this.queue = this.queue
      .then(async () => {
        if (!this.disposed) await action();
      })
      .catch(this.report);
    return this.queue;
  }

  private clearConfirmation(): void {
    this.pending?.post({ type: 'fullscreenConfirm', pending: false });
    this.pending = undefined;
  }

  private setViewer(viewer: FullscreenViewer | undefined): void {
    if (this.viewer === viewer) return;
    this.viewer?.post({ type: 'fullscreen', active: false });
    this.viewer = viewer;
    viewer?.post({ type: 'fullscreen', active: true });
  }

  private async reconcile(): Promise<void> {
    const active = this.workbench.activeViewer();
    if (this.pending && this.pending !== active) this.clearConfirmation();
    if (!this.viewer || active === undefined || active === this.viewer) return;
    if (active) {
      this.setViewer(active);
    } else {
      const prev = this.viewer;
      this.setViewer(undefined);
      await this.restore(prev);
    }
  }

  private async enter(viewer: FullscreenViewer): Promise<void> {
    try {
      const saved = this.workbench.getGlobal(SAVED);
      if (saved && SETTINGS.some((key) => saved[key] === undefined)) {
        await this.restore(viewer);
        if (this.workbench.getGlobal(SAVED)) return;
      }
      if (!this.workbench.getGlobal(SAVED)) {
        const snapshot: Snapshot = Object.fromEntries(
          SETTINGS.map((key) => [key, this.workbench.getGlobal(key) ?? null]),
        );
        await this.workbench.updateGlobal(SAVED, snapshot);
      }
      for (const key of SETTINGS) {
        if (!this.workbench.getGlobal(SAVED)) return;
        if (this.workbench.getGlobal(key) !== OVERRIDES[key]) await this.workbench.updateGlobal(key, OVERRIDES[key]);
      }
      for (const command of ['closeSidebar', 'closeAuxiliaryBar', 'closePanel', 'maximizeEditorHideSidebar']) {
        if (!this.workbench.getGlobal(SAVED)) return;
        await this.workbench.executeCommand(`workbench.action.${command}`);
      }
    } catch (error) {
      this.report(error);
      this.warn(viewer, 'Could not apply all fullscreen settings.');
    }
    if (this.workbench.getGlobal(SAVED)) {
      this.setViewer(viewer);
      await this.reconcile();
    }
  }

  private async restore(viewer: FullscreenViewer | undefined): Promise<void> {
    const snapshot = this.workbench.getGlobal(SAVED);
    if (!snapshot) {
      this.setViewer(undefined);
      return;
    }
    const failed: Snapshot = {};
    for (const key of SETTINGS) {
      const original = snapshot[key];
      if (original === undefined || original === OVERRIDES[key]) continue;
      try {
        if (this.workbench.getGlobal(key) === OVERRIDES[key]) {
          await this.workbench.updateGlobal(key, original ?? undefined);
        }
      } catch (error) {
        failed[key] = original;
        this.report(new Error(`restore ${key}: ${error}`));
      }
    }
    const retry = Object.keys(failed).length > 0;
    try {
      await this.workbench.updateGlobal(SAVED, retry ? failed : undefined);
      if (!retry) {
        this.setViewer(undefined);
        return;
      }
    } catch (error) {
      this.report(error);
    }
    this.warn(viewer, 'Could not restore all fullscreen settings. Run Exit Fullscreen to retry.');
  }

  private warn(viewer: FullscreenViewer | undefined, text: string): void {
    if (viewer) viewer.post({ type: 'toast', text, ms: 6500 });
    if (!viewer || this.workbench.activeViewer() !== viewer) this.workbench.warn(text);
  }
}
