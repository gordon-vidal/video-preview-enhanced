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

/** The bar's time display (time / timecode / frame number): the page keeps it, so "Copy tile time" copies what the bar shows. */
export interface TimeDisplayControls {
  readonly state: ReadonlySignal<0 | 1 | 2>;
  set(mode: 0 | 1 | 2): void;
}

/** "Play when opened": the extension's `autoplay` setting, which the session has no command for; the page lends it. */
export interface AutoplayControls {
  readonly state: ReadonlySignal<boolean>;
  set(on: boolean): void;
}
