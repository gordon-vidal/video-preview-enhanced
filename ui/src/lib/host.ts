import type { ReadonlySignal } from '@preact/signals-core';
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

/** "Play when opened": the extension's `autoplay` setting, which the session has no command for; the page lends it. */
export interface AutoplayControls {
  readonly state: ReadonlySignal<boolean>;
  set(on: boolean): void;
}
