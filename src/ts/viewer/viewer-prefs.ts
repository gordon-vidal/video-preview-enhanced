// The page's settings and actions: notices to hide, Live transcode mode, bitrate and resolution, URL quality.
import { HIDE_NOTICE_TYPES, type HideNoticeType } from '../host-wire';
import { resolutionOf } from '../transcode_policy';
import { sourceKindOf } from '../unified-session';
import type { ClipDecoders } from './clip-decoders';
import type { ClipLoader } from './clip-loader';
import { fileKey, isFileClip } from './clip-prepare';
import type { ViewerClip } from './ports';
import type { ViewerCore } from './viewer-core';

const SETTING_ACTIONS = new Map<string, string>([
  ['nativeResolutionSettings', '@id:videoPreviewEnhanced.nativeMaxHeight'],
  ['transcodeSettings', '@id:videoPreviewEnhanced.transcode'],
  ['whenSlowSettings', '@id:videoPreviewEnhanced.whenSlow'],
  ['fastPreviewSettings', '@id:videoPreviewEnhanced.fastPreviewWhenBehind'],
]);
const NOTICES: readonly HideNoticeType[] = HIDE_NOTICE_TYPES;
const isNotice = (id: unknown): id is HideNoticeType => NOTICES.some((type) => type === id);

export interface TranscodePref {
  readonly mode?: unknown;
  readonly maxBitrateMbps?: unknown;
  readonly [field: string]: unknown;
}

export class ViewerPrefs {
  constructor(
    private readonly core: ViewerCore,
    private readonly decoders: ClipDecoders,
    private readonly loader: ClipLoader,
  ) {}

  /** Every tile back to the built-in decoder at full resolution. */
  useFullRes(): void {
    let n = 0;
    for (const c of this.core.session.clips) if (this.decoders.toBuiltIn(c.id)) n++;
    if (n) this.core.log('full resolution: built-in decoder');
  }

  async action(id: string, m: { readonly value?: unknown; readonly [field: string]: unknown }): Promise<unknown> {
    const { core } = this;
    const { deps } = core;
    if (id === 'fullRes') {
      this.useFullRes();
      return undefined;
    }
    if (id === 'setupFfmpeg') return deps.setupFfmpeg ? deps.setupFfmpeg() : undefined;
    if (id === 'whenSlow') {
      return (m.value === 'every' || m.value === 'skip') && deps.setSetting
        ? deps.setSetting('whenSlow', m.value)
        : undefined;
    }
    const setting = SETTING_ACTIONS.get(id);
    if (setting) return core.vscode.commands.executeCommand('workbench.action.openSettings', setting);
    if (isNotice(id)) {
      if (deps.hideNotice) return deps.hideNotice(id);
      core.postAny({ type: id });
      return undefined;
    }
    return deps.onAction ? deps.onAction(id, m, core.viewer) : undefined;
  }

  /** A new page hears the notices the user hid before. */
  replayHiddenNotices(): void {
    const { core } = this;
    if (!core.deps.hiddenNotices) return;
    for (const id of core.deps.hiddenNotices() || []) if (isNotice(id)) core.postAny({ type: id });
  }

  async transcodePref(m: TranscodePref): Promise<void> {
    const { core, decoders } = this;
    if (core.deps.setTranscodePref) await core.deps.setTranscodePref(m, core.viewer);
    if (core.disposed) return;
    if (m.mode === 'off') {
      for (const c of core.session.clips) if (decoders.kindOf(c.id) === 'stream') decoders.toBuiltIn(c.id);
    } else if (m.mode === 'always') {
      for (const c of core.clips()) {
        if (decoders.kindOf(c.id) === 'stream' || !isFileClip(c)) continue;
        decoders.builtIn.delete(fileKey(c.uri));
        await this.loader.reprepare(
          c.id,
          'live transcode enabled',
          (fresh, old) => !!fresh.transcode && !old.transcode,
        );
      }
    }
    if (m.maxBitrateMbps !== undefined) {
      const mbps = Math.max(0, Number(m.maxBitrateMbps) || 0);
      const streams = core.session.clips.filter((c) => decoders.kindOf(c.id) === 'stream');
      const first = streams[0];
      if (streams.length === 1 && first) {
        const s = decoders.decoderOf(first.id);
        if (s && s.setMaxBitrateMbps) s.setMaxBitrateMbps(mbps);
      } else if (streams.length > 1) decoders.resize();
    }
  }

  transcodeResolution(c: ViewerClip | null, m: { readonly height?: unknown; readonly [field: string]: unknown }): void {
    const { core, decoders } = this;
    const h = resolutionOf(m.height);
    for (const x of c ? [c] : core.session.clips) {
      decoders.resolutions.set(x.id, h);
      const s = decoders.kindOf(x.id) === 'stream' ? decoders.decoderOf(x.id) : null;
      if (s && s.setResolution) s.setResolution(h);
    }
  }

  quality(c: ViewerClip, m: { readonly pick?: unknown; readonly [field: string]: unknown }): unknown {
    if (sourceKindOf(c) !== 'url') return undefined;
    const pick = m.pick === 'auto' ? 'auto' : Number(m.pick);
    if (pick !== 'auto' && !(Number.isSafeInteger(pick) && pick >= 0)) return undefined;
    const dec = this.decoders.decoderOf(c.id);
    if (dec && dec.setQuality) return dec.setQuality(pick);
    return this.core.deps.setQuality ? this.core.deps.setQuality(c, pick, this.core.viewer) : undefined;
  }
}
