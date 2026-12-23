// Single frames out of a running viewer: seek-bar thumbnails, exact frames, export grabs and frame links.
import * as thumbhost from '../thumbhost'; // through the module: a test can stand in for nativeThumb
import type { ThumbDecoder, ThumbRequest } from '../thumb-decode';
import { sourceKindOf } from '../unified-session';
import type { ClipDecoders } from './clip-decoders';
import { isFileClip } from './clip-prepare';
import type { ExportReply, ViewerClip } from './ports';
import type { ViewerCore } from './viewer-core';
import { messageOf } from '../activation/errors';

const EXPORT_FRAME_MS = 30000;
const EXACT_NOT_ELIGIBLE = 'exact frames are for Live transcode or downscaled native ffmpeg of a video file';

export interface ThumbAsk {
  readonly id?: unknown;
  readonly cancel?: unknown;
  readonly [field: string]: unknown;
}
export interface ExactAsk {
  readonly reqId?: unknown;
  readonly t?: unknown;
  readonly [field: string]: unknown;
}
export interface LinkAsk {
  readonly frame?: unknown;
  readonly t?: unknown;
  readonly [field: string]: unknown;
}

export class FrameRequests {
  private thumbJob: { id: unknown; clipId: string; controller: AbortController } | null = null;
  private readonly exportWait = new Map<number, (reply: ExportReply) => void>();
  private exportSeq = 0;

  constructor(
    private readonly core: ViewerCore,
    private readonly decoders: ClipDecoders,
  ) {}

  async thumb(c: ViewerClip, m: ThumbAsk): Promise<void> {
    const { core } = this;
    if (m.cancel) {
      if (this.thumbJob && this.thumbJob.clipId === c.id && this.thumbJob.id === m.id) this.thumbJob.controller.abort();
      return;
    }
    if (this.thumbJob) this.thumbJob.controller.abort();
    const job = { id: m.id, clipId: c.id, controller: new AbortController() };
    this.thumbJob = job;
    const kind = this.decoders.kindOf(c.id);
    const own = isFileClip(c) && (kind === 'native' || kind === 'stream') ? this.decoders.decoderOf(c.id) : null;
    const decoder =
      own ?? (isFileClip(c) && c.previews ? { tools: c.previews.tools, file: c.fsPath, pr: c.previews.probed } : null);
    let result: object | null = null;
    try {
      if (decoder && core.panel.visible !== false) {
        result = await thumbhost.nativeThumb(
          decoder as unknown as ThumbDecoder,
          m as unknown as ThumbRequest,
          core.log,
          job.controller.signal,
          (core.deps.previewGpu ? core.deps.previewGpu() : null) as Parameters<typeof thumbhost.nativeThumb>[4],
        );
      }
    } catch (e) {
      core.log(`thumbnail: ${messageOf(e)}`);
    } finally {
      if (this.thumbJob === job) {
        this.thumbJob = null;
        if (!job.controller.signal.aborted)
          core.postAny({ type: 'thumb', key: c.id, clipId: c.id, id: m.id as number, ...result });
      }
    }
  }

  /** Stops the thumbnail in flight (hidden panel, reload, dispose). */
  abortThumb(): void {
    if (this.thumbJob) this.thumbJob.controller.abort();
  }

  async exactFrame(c: ViewerClip, m: ExactAsk): Promise<undefined> {
    const { core } = this;
    const reqId = Number(m.reqId);
    const t = Number(m.t);
    if (!Number.isSafeInteger(reqId)) return undefined;
    const isCurrent = core.currentFor(c.id);
    const reply = (r: object): void => {
      if (isCurrent()) core.postAny({ type: 'exactFrame', clipId: c.id, key: c.id, reqId, t, ...r });
    };
    const decoder = this.decoders.decoderOf(c.id);
    const kind = this.decoders.kindOf(c.id);
    const eligible =
      !!decoder &&
      isFileClip(c) &&
      (kind === 'stream' || (kind === 'native' && typeof decoder.lossy === 'function' && decoder.lossy()));
    if (!decoder || !eligible || !core.deps.grabExactFrame || !(t >= 0)) {
      reply({ error: EXACT_NOT_ELIGIBLE });
      return undefined;
    }
    const r = await core.deps.grabExactFrame({ clip: c, decoder, t, reqId, isCurrent });
    if (!r || r.cancelled || r.stale) return undefined; // superseded or replaced: the newer request answers
    reply(
      r.png
        ? { png: new Uint8Array(r.png.buffer, r.png.byteOffset, r.png.length), w: r.w, h: r.h, matrix: r.matrix }
        : { error: r.error || 'failed' },
    );
    return undefined;
  }

  exportAb(
    kind: string,
    c: ViewerClip | null,
    m: { readonly id?: unknown; readonly [field: string]: unknown },
  ): unknown {
    const { deps } = this.core;
    if (kind === 'exportFrame') {
      const finish = this.exportWait.get(Number(m.id));
      if (finish) {
        finish(m as ExportReply);
        return undefined;
      }
      return deps.exportAb ? deps.exportAb(kind, c, m, this.core.viewer) : undefined;
    }
    if (!c) return undefined;
    return deps.exportAb ? deps.exportAb(kind, c, m, this.core.viewer) : undefined;
  }

  // Hiding the panel interrupts the pending grab so the exporter can retry the same frame when shown.
  grabFrame(frame: number, signal?: AbortSignal, clipId?: string): Promise<ExportReply> {
    const { core } = this;
    if (core.disposed || (signal && signal.aborted)) return Promise.resolve({ error: 'export cancelled' });
    if (core.panel.visible === false) return Promise.resolve({ hidden: true });
    const id = ++this.exportSeq;
    return new Promise((resolve) => {
      const finish = (reply: ExportReply): void => {
        if (!this.exportWait.delete(id)) return;
        core.clock.clear(timer);
        if (signal) signal.removeEventListener('abort', cancel);
        resolve(reply);
      };
      const cancel = (): void => finish({ error: 'export cancelled' });
      this.exportWait.set(id, finish);
      if (signal) signal.addEventListener('abort', cancel, { once: true });
      const timer = core.clock.set(() => finish({ error: 'the player did not answer within 30 s' }), EXPORT_FRAME_MS);
      core.postAny(clipId ? { type: 'exportGrab', id, frame, clipId } : { type: 'exportGrab', id, frame });
    });
  }

  cancelExports(reason: ExportReply = { error: 'export cancelled' }): void {
    for (const finish of [...this.exportWait.values()]) finish(reason);
  }

  async copyLink(c: ViewerClip, m: LinkAsk): Promise<void> {
    const { core } = this;
    const frame = m.frame;
    if (typeof frame !== 'number' || !Number.isSafeInteger(frame) || frame < 0) return;
    const kind = sourceKindOf(c);
    if (kind === 'url') {
      core.toast('Frame links work for video files only, not URLs', 3000);
      return;
    }
    if (kind === 'sequence') {
      core.toast('Links work for video files only');
      return;
    }
    if (!core.deps.copyLink) return;
    const text = await core.deps.copyLink(c, { frame, t: Number(m.t) || 0 }, core.viewer);
    if (core.disposed || typeof text !== 'string' || !text) return;
    await core.vscode.env.clipboard.writeText(text);
    core.toast(`Link to frame ${frame} copied`);
  }
}
