import * as fs from 'node:fs';
import * as decide from '../decide';
import { PREFS, type PrefKey } from '../settings';
import { MAX_BYTES as MAX_SUB_BYTES } from '../sidecars';
import type { SavedPos } from '../unified-session';
import { asViewerClip, type UnifiedViewer, type ViewerClip, type ViewerUri } from '../viewer/ports';
import { toUri } from '../vscode/api';
import type { Core } from './core';
import { messageOf } from './errors';
import type { MachineState } from './machine';
import type { Notices } from './notices';

const POSITIONS_KEY = 'videoPreviewEnhanced.positions';

interface StoredPos { readonly t: number; readonly d: number; readonly size: number; readonly mtime: number; readonly at: number }

/** A slow video's state for the GPU test offer: how long it has been slow, and how to reopen it. */
interface SpeedState {
  slowRun: number;
  readonly name: string;
  readonly disposed: boolean;
  reload(why: string): Promise<void>;
  useOriginalVideo(): boolean;
}

/** What a page posts that is not its viewer's own business. */
interface PageMessage {
  readonly type?: unknown;
  readonly [field: string]: unknown;
}

export interface SubtitleFileData { readonly id: string; readonly name: string | undefined; readonly data: Uint8Array }

export interface PageMessagesDeps {
  readonly machine: MachineState;
  readonly notices: () => Notices;
  readonly wcFailed: Set<string>;
  readonly addDropped: (viewer: UnifiedViewer, uris: unknown[]) => Promise<unknown>;
  readonly workspaceFolder: () => ViewerUri | undefined;
}

/** The page messages, subtitles, saved positions and decode speeds the extension (not the viewer) handles. */
export class PageMessages {
  private readonly speedStates = new WeakMap<UnifiedViewer, SpeedState>();

  constructor(private readonly core: Core, private readonly deps: PageMessagesDeps) {}

  onPageMessage(raw: unknown, viewer: UnifiedViewer): unknown {
    const m = (raw && typeof raw === 'object' ? raw : {}) as PageMessage;
    switch (m.type) {
      case 'wcFailed':
        if (typeof m.codec === 'string' && /^[\w-]{1,16}$/.test(m.codec)) {
          this.deps.wcFailed.add(m.codec);
          this.core.log(`[${viewer.session.title}] WebCodecs failed for ${m.codec}: ${String(m.reason || '').slice(0, 200)}`);
        }
        return undefined;
      case 'decodeSpeed': return this.onSpeed(m, viewer);
      // Jump sizes and speed step from the panels: only declared values.
      case 'pref': {
        const key = m.key as PrefKey;
        const spec = typeof m.key === 'string' && Object.prototype.hasOwnProperty.call(PREFS, m.key) ? PREFS[key] : undefined;
        return spec && spec.values.includes(m.value as never) ? this.core.settings.setSetting(key, m.value, this.core.settings.prefTarget(key)) : undefined;
      }
      case 'compareDrop': return Array.isArray(m.uris) ? this.deps.addDropped(viewer, m.uris) : undefined;
      case 'addMode': return viewer.session.setCapture(!viewer.session.capture);
      case 'stopAddMode': return viewer.session.setCapture(false);
      default: return undefined;
    }
  }

  private speedStateOf(viewer: UnifiedViewer): SpeedState {
    let st = this.speedStates.get(viewer);
    if (!st) {
      st = {
        slowRun: 0,
        get name() { return viewer.session.title; },
        get disposed() { return viewer.disposed; },
        reload: (why) => viewer.reloadAll(why),
        useOriginalVideo: () => viewer.useOriginalVideo(),
      };
      this.speedStates.set(viewer, st);
    }
    return st;
  }

  private onSpeed(m: PageMessage, viewer: UnifiedViewer): void {
    if (m.remoteStream) return;
    const found = typeof m.clipId === 'string' ? viewer.session.clipOf(m.clipId) : viewer.session.clips[0];
    if (!found) return;
    const clip = asViewerClip(found);
    if (clip.transcode || viewer.decoderKind(clip.id) === 'stream') return;
    const nd = viewer.decoderKind(clip.id) === 'native' ? viewer.decoderOf(clip.id) as (ReturnType<UnifiedViewer['decoderOf']> & {
      readonly method?: string; hostKeepsUp?(): boolean;
    }) | null : null;
    const native = !!nd || !!(clip.native && clip.decision && clip.decision.tools);
    const method = nd ? nd.method : native ? clip.decision?.method : '';
    if (!!m.native !== native) return;
    const sample = {
      codec: String(m.codec || ''), depth: Number(m.depth) || 8, width: Number(m.width) || 0, height: Number(m.height) || 0,
      fps: Number(m.fps) || 0, ratio: Number(m.ratio) || 0, realtime: !!m.realtime, native,
    };
    if (!sample.codec || !sample.width || !sample.height || !(sample.ratio > 0)) return;
    const st = this.speedStateOf(viewer);
    const was = st.slowRun;
    st.slowRun = sample.realtime ? 0 : was + 1;
    const name = viewer.session.title;
    const { log } = this.core;
    if (native) {
      if (!sample.realtime && was === 0) log(`[${name}] native ffmpeg below real time: ${sample.ratio.toFixed(2)}x (${decide.describe(sample)}, ${String(method)})`);
      // A transfer bottleneck (the host keeps up, the page does not) is no reason for a GPU decode test.
      const hostKeepsUp = nd && typeof nd.hostKeepsUp === 'function' ? nd.hostKeepsUp() : false;
      if (!sample.realtime && !hostKeepsUp) this.offerGpuTest(viewer, st, sample);
      return;
    }
    this.deps.machine.recordSpeed(sample);
    if (!sample.realtime && was === 0) log(`[${name}] built-in decoder below real time: ${sample.ratio.toFixed(2)}x (${decide.describe(sample)})`);
    if (sample.realtime && was > 0) log(`[${name}] built-in decoder back to real time`);
    if (!sample.realtime) this.offerGpuTest(viewer, st, sample);
  }

  private offerGpuTest(viewer: UnifiedViewer, st: SpeedState, sample: { readonly ratio: number; readonly native: boolean }): void {
    const { center, gpuTestOffer } = this.deps.notices();
    center.request(gpuTestOffer.request(st, sample, () => !viewer.disposed))
      .catch((e: unknown) => this.core.log(`GPU test offer failed: ${messageOf(e)}`));
  }

  async loadSubtitles(c: ViewerClip | null, viewer: UnifiedViewer & { testPickSubtitles?: unknown }): Promise<SubtitleFileData[] | undefined> {
    const { vscode } = this.core;
    const kind = c ? c.kind || 'file' : 'file';
    const source = c?.source as { readonly dir?: string } | undefined;
    const folder = !c ? this.deps.workspaceFolder() : kind === 'sequence' ? vscode.Uri.file(source?.dir ?? '')
      : kind === 'url' ? this.deps.workspaceFolder() : c.uri ? vscode.Uri.joinPath(toUri(c.uri), '..') : undefined;
    const testPicked = viewer.testPickSubtitles as readonly ViewerUri[] | undefined;
    viewer.testPickSubtitles = undefined;
    const picked = testPicked || await vscode.window.showOpenDialog({
      defaultUri: folder ? toUri(folder) : undefined, canSelectMany: true, openLabel: 'Load subtitles',
      filters: { Subtitles: ['srt', 'vtt', 'ass', 'ssa'], 'All files': ['*'] },
    });
    if (!picked || viewer.disposed) return undefined;
    const files: SubtitleFileData[] = [];
    for (const raw of picked) {
      const uri = toUri(raw);
      const name = uri.path.split('/').pop();
      try {
        const st = await vscode.workspace.fs.stat(uri);
        if (st.size > MAX_SUB_BYTES) throw new Error('file is larger than 20 MB');
        files.push({ id: uri.toString(), name, data: new Uint8Array(await vscode.workspace.fs.readFile(uri)) });
      } catch (e) {
        void vscode.window.showWarningMessage(`Video Preview: cannot load ${String(name)}: ${messageOf(e)}`);
      }
    }
    return files;
  }

  openExternal(c: ViewerClip | null, viewer: UnifiedViewer): unknown {
    const { vscode } = this.core;
    if (!c || this.core.host().remoteName || c.kind === 'url') {
      viewer.post({ type: 'toast', text: 'The system player opens files on this computer only', ms: 3000 });
      return undefined;
    }
    if (c.kind === 'sequence') {
      const files = (c.source as { readonly files?: readonly string[] } | undefined)?.files ?? [];
      return vscode.env.openExternal(vscode.Uri.file(files[0] ?? ''));
    }
    return c.uri && c.uri.scheme === 'file' ? vscode.env.openExternal(toUri(c.uri)) : undefined;
  }

  resumeAt(file: string): SavedPos | null {
    if (!file) return null;
    const e = (this.core.state.get<Readonly<Record<string, StoredPos>>>(POSITIONS_KEY) || {})[file];
    try {
      const st = fs.statSync(file);
      if (!e || e.size !== st.size || e.mtime !== st.mtimeMs) return null;
    } catch { return null; }
    return e.t > 5 && e.d - e.t > 5 ? { t: e.t, d: e.d } : null;
  }

  savePos(file: string, pos: SavedPos): void {
    if (!file || !(pos.t >= 0)) return;
    let st: fs.Stats;
    try { st = fs.statSync(file); } catch { return; }
    const all: Record<string, StoredPos> = { ...(this.core.state.get<Readonly<Record<string, StoredPos>>>(POSITIONS_KEY) || {}) };
    all[file] = { t: pos.t, d: pos.d, size: st.size, mtime: st.mtimeMs, at: Date.now() };
    const keys = Object.keys(all).sort((x, y) => (all[y]?.at ?? 0) - (all[x]?.at ?? 0));
    for (const k of keys.slice(200)) delete all[k];
    void this.core.state.update(POSITIONS_KEY, all);
  }

  async setTranscodePref(raw: unknown): Promise<void> {
    const { vscode, settings, modules: { transcodePolicy } } = this.core;
    const m = (raw && typeof raw === 'object' ? raw : {}) as PageMessage;
    const global = vscode.ConfigurationTarget.Global;
    if (m.mode !== undefined && transcodePolicy.MODES.includes(m.mode as never)) await settings.setSetting('transcode', m.mode, global);
    if (m.maxBitrateMbps !== undefined) await settings.setSetting('transcodeMaxBitrate', Math.max(0, Number(m.maxBitrateMbps) || 0), global);
    if (m.resolution !== undefined) await settings.setSetting('transcodeResolution', transcodePolicy.resolutionOf(m.resolution), global);
  }
}
