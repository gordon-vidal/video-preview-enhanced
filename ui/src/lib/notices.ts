import type { ReadonlySignal } from '@preact/signals-core';
import type { ShownButton, ShownNotice } from './session';

/** The page's own notices (fullscreen, slow playback, reduced resolution...); `IPageNotices` from NoticeCenter fits. */
export interface PageNoticeSource {
  readonly current: ReadonlySignal<ShownNotice | null>;
  press(button: ShownButton): void;
  /** × : the notice's own answer to a close (fullscreen says no), then the next one. */
  closeByUser(): boolean;
}
