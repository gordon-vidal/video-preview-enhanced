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
interface TheaterRecord {
  readonly snapshot: Snapshot;
  readonly owners: Readonly<Record<string, number>>;
}
export interface TheaterStore {
  read(): TheaterRecord | Partial<Record<Setting, Value>> | undefined;
  write(value: TheaterRecord | undefined): PromiseLike<void>;
}
interface TheaterClock {
  readonly ownerId: string;
  now(): number;
  every(callback: () => Promise<void>, ms: number): { dispose(): void };
}
const HEARTBEAT_MS = 10_000;
const STALE_MS = 30_000;
const SETTINGS = Object.keys(OVERRIDES) as Setting[];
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
  withTheaterState(action: (store: TheaterStore) => Promise<void>): PromiseLike<void>;
  getState(key: typeof REMEMBER): boolean | undefined;
  updateState(key: typeof REMEMBER, value: boolean): PromiseLike<void>;
  executeCommand(command: string): PromiseLike<unknown>;
}

export class FullscreenController {
  private queue = Promise.resolve();
  private tab: object | undefined;
  private viewer: FullscreenViewer | undefined;
  private pending: FullscreenViewer | undefined;
  private heartbeat: { dispose(): void } | undefined;
  private disposed = false;
  private readonly events: { dispose(): void };

  constructor(
    private readonly workbench: WorkbenchPort,
    private readonly report: (error: unknown) => void,
    private readonly clock: TheaterClock,
  ) {
    this.events = workbench.onChange((closed) => this.enqueue(async () => {
      if (this.tab && closed?.includes(this.tab)) await this.exit();
      else await this.reconcile();
    }));
  }

  recover(): Promise<void> {
    return this.enqueue(() => this.refresh());
  }

  toggle(viewer: FullscreenViewer): Promise<void> {
    return this.enqueue(async () => {
      if (this.disposed || this.workbench.activeViewer() !== viewer) return;
      if (this.viewer) {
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
    this.stopHeartbeat();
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
    if (!this.viewer || active === undefined || active === this.viewer) return;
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
    const tab = this.workbench.activeTab();
    await this.workbench.withTheaterState(async (store) => {
      if (this.disposed || this.workbench.activeViewer() !== viewer) return;
      const record = this.read(store);
      const owners = this.liveOwners(record);
      const joining = record && Object.keys(owners).length > 0;
      if (record && !joining && !(await this.restore(store, record.snapshot))) return;

      const snapshot = joining ? record.snapshot : this.capture();
      await store.write({ snapshot, owners: { ...owners, [this.clock.ownerId]: this.clock.now() } });
      this.viewer = viewer;
      this.tab = tab;
      try {
        if (!joining) {
          for (const key of SETTINGS) {
            if (snapshot[key] !== OVERRIDES[key]) await this.workbench.updateGlobal(key, OVERRIDES[key]);
          }
        }
      } catch (error) {
        this.clearViewer();
        await this.restore(store, snapshot);
        throw error;
      }
    });
    if (this.viewer !== viewer) return;
    this.startHeartbeat();
    try {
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
    if (!this.viewer) return;
    await this.workbench.withTheaterState(async (store) => {
      const record = this.read(store);
      if (!record || !(this.clock.ownerId in record.owners)) return;
      const owners = this.liveOwners(record);
      delete owners[this.clock.ownerId];
      if (Object.keys(owners).length) await store.write({ snapshot: record.snapshot, owners });
      else await this.restore(store, record.snapshot);
    });
    this.clearViewer();
    this.stopHeartbeat();
  }

  private clearViewer(): void {
    this.viewer?.post({ type: 'fullscreen', active: false });
    this.viewer = undefined;
    this.tab = undefined;
  }

  private startHeartbeat(): void {
    if (!this.heartbeat && !this.disposed) {
      this.heartbeat = this.clock.every(() => this.enqueue(() => this.refresh()), HEARTBEAT_MS);
    }
  }

  private stopHeartbeat(): void {
    this.heartbeat?.dispose();
    this.heartbeat = undefined;
  }

  private async refresh(): Promise<void> {
    if (this.disposed) return;
    await this.workbench.withTheaterState(async (store) => {
      const record = this.read(store);
      const owners = this.liveOwners(record);
      if (record && owners[this.clock.ownerId] !== undefined && this.viewer) {
        owners[this.clock.ownerId] = this.clock.now();
        await store.write({ snapshot: record.snapshot, owners });
      } else {
        if (this.viewer) this.clearViewer();
        if (record && Object.keys(owners).length === 0) await this.restore(store, record.snapshot);
      }
      if (Object.keys(owners).length) this.startHeartbeat();
      else this.stopHeartbeat();
    });
  }

  private read(store: TheaterStore): TheaterRecord | undefined {
    const saved = store.read();
    if (!saved || 'snapshot' in saved) return saved;
    return { snapshot: Object.fromEntries(SETTINGS.map((key) => [key, saved[key] ?? null])), owners: {} };
  }

  private liveOwners(record: TheaterRecord | undefined): Record<string, number> {
    const cutoff = this.clock.now() - STALE_MS;
    return Object.fromEntries(Object.entries(record?.owners ?? {}).filter(([, lastSeen]) => lastSeen > cutoff));
  }

  private capture(): Snapshot {
    return Object.fromEntries(SETTINGS.map((key) => [key, this.workbench.getGlobal(key) ?? null]));
  }

  private async restore(store: TheaterStore, snapshot: Snapshot): Promise<boolean> {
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
    const restored = Object.keys(failed).length === 0;
    await store.write(restored ? undefined : { snapshot: failed, owners: {} });
    return restored;
  }
}
