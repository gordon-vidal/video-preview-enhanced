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

/** The step buttons' size: `frame`, `frames5`, or seconds. */
export type StepSizeValue = 'frame' | 'frames5' | number;

/** The step buttons beside Play: the page keeps the choice (shared by every tab); `null` follows the `stepButtons` setting. */
export interface StepSizeControls {
  readonly state: ReadonlySignal<StepSizeValue | null>;
  /** The `stepButtons` setting: `jump` makes the unset size the Ctrl+arrow size. */
  readonly mode: ReadonlySignal<'frame' | 'jump'>;
  /** The Ctrl+arrow seek size (setting `jump.ctrl`). */
  readonly ctrlJump: ReadonlySignal<'frame' | number>;
  set(size: StepSizeValue): void;
}

/** "Play when opened": the extension's `autoplay` setting, which the session has no command for; the page lends it. */
export interface AutoplayControls {
  readonly state: ReadonlySignal<boolean>;
  set(on: boolean): void;
}
