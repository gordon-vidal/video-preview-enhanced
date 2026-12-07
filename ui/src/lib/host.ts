export type { HostActions } from '../../../media/session/HostPorts';

/** The sidebar, bar and folder choices that outlive a reload of the webview. */
export interface UiPrefValues {
  readonly barMode: 'dock' | 'float';
  readonly railSide: 'left' | 'right';
  readonly railDock: 'dock' | 'float';
}

export interface UiPrefsStore {
  read(): Partial<UiPrefValues>;
  write(patch: Partial<UiPrefValues>): void;
}
