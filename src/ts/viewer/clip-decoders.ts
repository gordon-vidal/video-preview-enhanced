// Each clip's host decoder: started on the page's first request, routed by kind, closed when its tile leaves.
import type { DecoderRequest, DecoderReply, StreamRequest } from '../decode/contracts';
import { viewOf } from '../decode/native/native-size';
import type { ViewSize } from '../geometry';
import type { NativeReply } from '../unified-session';
import { sourceKindOf } from '../unified-session';
import { clipIdOf, fileKey, isFileClip } from './clip-prepare';
import { pictureView, resizeDecoders, streamOutput, type SizingState } from './decoder-sizing';
import { isLargeGrid, nativeHeightFor, nativeQueuePerTile } from './native-budget';
import type {
  ClipDecision,
  DecoderEntry,
  DecoderFactory,
  DecoderKind,
  FileClip,
  ViewerClip,
  ViewerDecoder,
} from './ports';
import type { ViewerCore } from './viewer-core';
import { messageOf } from '../activation/errors';

type NativeDecision = ClipDecision & { readonly tools: NonNullable<ClipDecision['tools']> };

/** The page's decoder request inside its envelope ({ type: 'nd', m }). */
interface PageRequest {
  readonly type?: unknown;
  readonly t?: unknown;
  readonly view?: unknown;
}

const forPage = (msg: DecoderReply): NativeReply => msg as NativeReply;

interface HeldRequest {
  readonly c: ViewerClip;
  readonly envelope: { readonly m?: unknown };
}

export class ClipDecoders implements SizingState {
  private readonly running = new Map<string, DecoderEntry>();
  /** Files the user (or a failure) sent back to the built-in decoder. */
  readonly builtIn = new Set<string>();
  /** The user's Live transcode resolution per clip. */
  readonly resolutions = new Map<string, number>();
  readonly lazyShrink = new Set<string>();
  private reloads = 0;
  /** Requests of Live transcode clips that came before the link was measured, in order. */
  private held: HeldRequest[] | null = null;

  constructor(
    private readonly core: ViewerCore,
    private readonly factory: DecoderFactory,
  ) {}

  /** A fresh id suffix number for a reloaded clip (the page treats it as a new video). */
  nextReload(): number {
    return ++this.reloads;
  }

  entry(id: string): DecoderEntry | undefined {
    return this.running.get(id);
  }
  entries(): IterableIterator<DecoderEntry> {
    return this.running.values();
  }
  ids(): string[] {
    return [...this.running.keys()];
  }
  decoderOf(id: string): ViewerDecoder | null {
    return this.running.get(id)?.decoder || null;
  }
  kindOf(id: string): DecoderKind | null {
    return this.running.get(id)?.kind || null;
  }
  decoders(): ViewerDecoder[] {
    return [...this.running.values()].map((e) => e.decoder);
  }

  close(id: string): void {
    const e = this.running.get(id);
    this.running.delete(id);
    if (e) e.decoder.dispose();
  }

  closeAll(): void {
    this.held = null;
    for (const id of this.ids()) this.close(id);
  }

  /** A page decoder request: started on the first one, then handed to the decoder in the protocol its kind speaks. */
  route(c: ViewerClip, envelope: { readonly m?: unknown }): unknown {
    const m = envelope.m as PageRequest | null | undefined;
    if (!m || (m.type === 'seek' && !(typeof m.t === 'number' && Number.isFinite(m.t) && m.t >= 0))) return undefined;
    if (this.holdBack(c, envelope)) return undefined;
    const e = this.running.get(c.id) || this.start(c, m.type === 'open' ? viewOf(m.view) : null);
    if (!e) return undefined;
    switch (e.kind) {
      case 'native':
        return e.decoder.handle(m as DecoderRequest);
      case 'stream':
        // The panel can hide after the page was told it is visible.
        if (m.type === 'open' && this.core.panel.visible === false && e.decoder.setHidden) e.decoder.setHidden(true);
        return e.decoder.handle(m as StreamRequest);
      case 'source':
        return e.decoder.handle(m);
    }
  }

  private holdBack(c: ViewerClip, envelope: { readonly m?: unknown }): boolean {
    if (!c.transcode || this.running.has(c.id)) return false;
    if (!this.held) {
      const held: HeldRequest[] = [];
      if (!this.core.whenLinkMeasured(() => this.release(held))) return false;
      this.held = held;
    }
    this.held.push({ c, envelope });
    return true;
  }

  private release(held: readonly HeldRequest[]): void {
    if (this.held !== held) return;
    this.held = null;
    const { core } = this;
    for (const { c, envelope } of held) {
      if (core.disposed || !core.clipOf(c.id)) continue;
      const failed = (e: unknown): void => core.clipLog(c, `request failed: ${messageOf(e)}`);
      try {
        Promise.resolve(this.route(c, envelope)).catch(failed);
      } catch (e) {
        failed(e);
      }
    }
  }

  /** `opening`: the picture the page asked from, for a decoder whose tile has not reported its size yet. */
  start(c: ViewerClip, opening: ViewSize | null = null): DecoderEntry | null {
    if (!c.native) return null;
    if (!isFileClip(c)) return this.startSource(c);
    const d = c.decision;
    if (!d) return null;
    if (c.transcode) return this.factory.stream ? this.startStream(c, d, opening) : null;
    return d.tools ? this.startNative(c, { ...d, tools: d.tools }) : null;
  }

  private add(c: ViewerClip, e: DecoderEntry): DecoderEntry {
    this.running.set(c.id, e);
    return e;
  }

  private startNative(c: FileClip, d: NativeDecision): DecoderEntry {
    const { core } = this;
    const { session, deps } = core;
    const n = Math.max(1, session.clips.length);
    const chosen = core.transport();
    // Chromium opens only 6 HTTP streams per origin: a large grid's tiles take WebSockets.
    const transport = chosen === 'http' && isLargeGrid(n) ? 'ws' : chosen;
    // A tile size the page already reported: ffmpeg starts at it (no restart once the first frames show).
    const own = session.tileSize(c.id);
    const size = core.fitTiles() ? own || session.lastTileSize : null;
    const singleReal = n < 2 && this.factory.fitsOwnView && !(size && (Number(size.cols) > 1 || Number(size.rows) > 1));
    const fit = !singleReal && size ? nativeHeightFor(c, size, !!own) : 0;
    const maxHeight = fit > 0 ? Math.min(d.maxHeight, fit) : d.maxHeight;
    core.clipLog(c, `native ffmpeg (${d.method}) at up to ${maxHeight}p: ${d.reason}`);
    let decoder: ViewerDecoder | undefined;
    // Before the decoder is registered, as the legacy viewer: nothing else is running for this clip yet.
    const mine = (): boolean => this.running.get(c.id)?.decoder === decoder;
    const native = this.factory.native({
      tools: d.tools,
      file: c.fsPath,
      maxHeight,
      messageMaxHeight: Math.min(maxHeight, d.messageMaxHeight ?? maxHeight),
      method: d.method ?? undefined,
      methodGuessed: !!d.methodGuessed,
      probed: d.probed ?? null,
      transport,
      origin: core.origin,
      fitView: singleReal && core.fitTiles(),
      view: singleReal && size ? pictureView(size) : undefined,
      maxQueued: nativeQueuePerTile(deps.nativeQueue ? deps.nativeQueue() : 8, n),
      largeGrid: isLargeGrid(n),
      post: (msg) => {
        if (mine()) session.postNativeReply(c.id, forPage(msg));
      },
      postRaw: (msg) => {
        if (mine()) this.forwardRaw(c.id, msg);
      },
      log: (msg) => core.clipLog(c, msg),
      onFail: (err, rejectedMedia) => {
        if (core.disposed || !mine()) return;
        core.clipLog(c, `native ffmpeg failed (${messageOf(err)}); built-in decoder from now on`);
        if (deps.nativeFailed) {
          try {
            deps.nativeFailed(c, err, !!rejectedMedia);
          } catch (e) {
            core.log(`${c.label}: ${messageOf(e)}`);
          }
        }
        this.toBuiltIn(c.id);
      },
    });
    decoder = native;
    return this.add(c, { kind: 'native', decoder: native });
  }

  private forwardRaw(id: string, msg: DecoderReply): void {
    this.core.postAny({ ...msg, key: id, clipId: id } as Parameters<ViewerCore['postAny']>[0]);
  }

  private startStream(c: FileClip, d: ClipDecision, opening: ViewSize | null): DecoderEntry | null {
    const { core, factory } = this;
    const create = factory.stream;
    if (!create) return null;
    const multi = core.session.clips.length >= 2;
    // Compare only: one video's height and cap stay for its whole run, so the opening view must not limit them.
    const out = streamOutput(core, c, multi ? opening : null);
    const budgeted = out?.linkHeight !== undefined;
    core.clipLog(c, `live transcode (${d.stream?.encoder || 'stream'})`);
    let stream: ViewerDecoder | undefined;
    const current = (): boolean => !core.disposed && this.running.get(c.id)?.decoder === stream;
    const own = (d.stream?.maxHeight ?? 0) > 0 ? Number(d.stream?.maxHeight) : out ? out.height : d.maxHeight;
    const created = create(c, {
      decision: d,
      maxHeight: multi ? (out ? out.height : d.maxHeight) : own,
      maxKbps: out ? out.kbps : undefined,
      fitView: !multi && core.fitTiles(),
      resolution: this.resolutions.get(c.id),
      rotation: c.rotation || 0,
      hidden: core.panel.visible === false,
      warm: !multi,
      linkHeight: out?.linkHeight,
      group: budgeted ? core.budget : null,
      pipe: core.deps.pipe,
      post: (msg) => {
        if (!current()) return;
        if (msg.type === 'remoteNotice') core.toast(String(msg['text'] || ''), 6000);
        else core.session.postNativeReply(c.id, forPage(msg));
      },
      log: (msg) => core.clipLog(c, msg),
      onFail: (err) => {
        if (!current()) return;
        core.clipLog(c, `remote stream failed (${messageOf(err)}); using the built-in decoder`);
        this.toBuiltIn(c.id, 'Live transcode failed. Using the original video.');
      },
    });
    stream = created;
    return this.add(c, { kind: 'stream', decoder: created, budgeted });
  }

  private startSource(c: ViewerClip): DecoderEntry | null {
    const { core } = this;
    const { deps } = core;
    const open = sourceKindOf(c) === 'url' ? deps.openUrlStream : deps.openSequence;
    if (!open) return null;
    let decoder: ViewerDecoder | null = null;
    const current = (): boolean => !core.disposed && !!decoder && this.running.get(c.id)?.decoder === decoder;
    decoder = open(c, {
      hidden: core.panel.visible === false,
      origin: core.origin,
      transport: core.transport(),
      post: (msg) => {
        if (current()) core.session.postNativeReply(c.id, forPage(msg));
      },
      postRaw: (msg) => {
        if (current()) this.forwardRaw(c.id, msg);
      },
      log: (msg) => core.clipLog(c, msg),
      onFail: (err) => {
        if (!current()) return;
        core.clipLog(c, `cannot play (${messageOf(err)})`);
        this.close(c.id);
        core.toast(`${c.label} cannot be played.`, 4000);
      },
    });
    return decoder ? this.add(c, { kind: 'source', decoder }) : null;
  }

  /** Back to the page's own decoder for this file (a failure, Full resolution, Original video). */
  toBuiltIn(id: string, notice?: string): boolean {
    const { core } = this;
    const c = core.clipOf(id);
    if (core.disposed || !c || !c.native || !isFileClip(c)) return false;
    this.builtIn.add(fileKey(c.uri));
    this.close(c.id);
    const done = !!core.session.reloadClip(c.id, {
      ...c,
      id: clipIdOf(c.uri, `b${this.nextReload()}`),
      native: false,
      transcode: false,
      decision: null,
    });
    if (done && notice) core.toast(notice, 4000);
    return done;
  }

  /**
   * One budget and one ladder never both cut a video: it follows the Compare's budget while there is one, and its own
   * measurements when it is the only one left. The page's next tile sizes bring a joined video its share.
   */
  regroup(): void {
    const { core } = this;
    if (core.disposed) return;
    const single = core.session.clips.length < 2;
    for (const c of core.clips()) {
      const e = this.running.get(c.id);
      if (e?.kind !== 'stream') continue;
      const out = streamOutput(core, c, null, single);
      const budgeted = out?.linkHeight !== undefined;
      if (!out || budgeted === e.budgeted) continue;
      if (budgeted && core.budget) e.decoder.joinGroup?.(core.budget);
      else e.decoder.leaveGroup?.({ height: out.height, kbps: out.kbps, fitView: single && core.fitTiles() });
      this.running.set(c.id, { ...e, budgeted });
    }
  }

  /** Applies the page's tile sizes; the tiles whose decoder restarts at a new size are told to seek ('resize'). */
  resize(): void {
    if (this.core.disposed) return;
    this.regroup();
    for (const id of resizeDecoders(this.core, this))
      this.core.postAny({ type: 'resize', clipId: id, key: id, tiles: [id] });
  }

  /** The link's budget changed: every playing tile goes on at its new share, the others start with it next time. */
  applyBudget(): void {
    const { core } = this;
    if (core.disposed || core.session.clips.length < 2) return;
    for (const c of core.clips()) {
      const e = this.running.get(c.id);
      if (e?.kind !== 'stream' || !e.decoder.setCompareOutput) continue;
      const out = streamOutput(core, c);
      if (out) e.decoder.setCompareOutput(out.height, out.kbps, { linkHeight: out.linkHeight, onlyPlaying: true });
    }
  }

  /** A hidden panel stops its file decoders until the page seeks again. */
  setHidden(hidden: boolean): void {
    for (const e of this.running.values()) {
      if ((e.kind === 'stream' || e.kind === 'native') && e.decoder.setHidden) e.decoder.setHidden(hidden);
    }
  }
}
