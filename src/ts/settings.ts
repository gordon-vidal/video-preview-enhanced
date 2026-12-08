import * as os from 'node:os';
import { limitOf as gpuSessionsLimit } from './gpu-session-arbiter';
import type { TranscodeMode, TranscodeSettings } from './transcode_policy';

export type OnEnd = 'off' | 'next' | 'loop';

export interface ConfigurationInspect {
  readonly globalValue?: unknown;
  readonly workspaceValue?: unknown;
  readonly workspaceFolderValue?: unknown;
}

/** The part of vscode.WorkspaceConfiguration the settings read and write. */
export interface WorkspaceConfiguration {
  get<T>(section: string): T | undefined;
  get<T>(section: string, defaultValue: T): T;
  inspect(section: string): ConfigurationInspect | undefined;
  update(section: string, value: unknown, target?: unknown): PromiseLike<void>;
}

export interface SettingsVscode {
  readonly ConfigurationTarget: { readonly Global: number; readonly Workspace: number };
  readonly workspace: { getConfiguration(section: string): WorkspaceConfiguration };
}

/** The part of vscode.Memento (globalState) the settings use. */
export interface Memento {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void>;
}

export interface PageTarget {
  post(msg: unknown): void;
}

export interface TranscodePolicyPort {
  resolveSetting(o: TranscodeSettings): TranscodeMode;
  resolutionOf(v: unknown): number;
}

export interface SettingsDeps {
  readonly vscode: SettingsVscode;
  readonly getState: () => Memento | undefined;
  readonly log: (msg: string) => void;
  readonly transcodePolicy: TranscodePolicyPort;
  readonly pages?: Iterable<PageTarget>;
}

export type StepSize = 'frame' | 'frames5' | 1 | 5 | 10;
export type SubBg = 'outline' | 'box';

export interface PlaybackPrefs {
  volume: number;
  rate: number;
  timeMode: number;
  stepSize: StepSize | null;
  muted: boolean;
  subSize: number;
  subBg: SubBg;
}

/** A base for sanitizing: older stored records may lack the later fields. */
export type PlaybackPrefsBase = Omit<PlaybackPrefs, 'muted' | 'subSize' | 'subBg'> & Partial<Pick<PlaybackPrefs, 'muted' | 'subSize' | 'subBg'>>;

export type PrefValue = string | number | boolean;

export interface PrefSpec {
  readonly values: readonly PrefValue[];
  readonly dflt: PrefValue;
}

/** What the folder rail module (still JavaScript) gives the settings. */
interface FolderRail {
  readonly LAYOUTS: readonly string[];
  resolveOnEnd(onEnd: ConfigurationInspect | undefined, loop: ConfigurationInspect | undefined): OnEnd;
}

const folderRail = require('../folder-rail') as FolderRail;

// Must match the values package.json declares.
const JUMPS: readonly PrefValue[] = ['frame', 1, 5, 10, 30];
const PREF_SPECS = {
  autoplay: { values: [true, false], dflt: true },
  'jump.arrow': { values: JUMPS, dflt: 5 }, 'jump.shift': { values: JUMPS, dflt: 1 }, 'jump.ctrl': { values: JUMPS, dflt: 'frame' },
  'jump.wheel': { values: JUMPS, dflt: 'frame' }, 'jump.wheelShift': { values: JUMPS, dflt: 1 },
  stepButtons: { values: ['frame', 'jump'], dflt: 'frame' },
} satisfies Record<string, PrefSpec>;
export type PrefKey = keyof typeof PREF_SPECS;
export const PREFS: Readonly<Record<PrefKey, PrefSpec>> = PREF_SPECS;
const isPrefKey = (key: string): key is PrefKey => key in PREFS;

const PLAYBACK_PREFS_KEY = 'videoPreviewEnhanced.playbackPrefs';
const FALLBACK_KEY = 'videoPreviewEnhanced.settingFallback';
const DEFAULT_PLAYBACK_PREFS: PlaybackPrefs = { volume: 1, rate: 1, timeMode: 0, stepSize: null, muted: false, subSize: 100, subBg: 'outline' };
// A null step size follows the stepButtons setting.
const STEP_SIZES: readonly StepSize[] = ['frame', 'frames5', 1, 5, 10];
const SHARED_KEYS = ['volume', 'rate', 'timeMode', 'stepSize', 'subSize', 'subBg'] as const;
const PICTURE_SIZES = ['fit', 'fill', 'stretch', 'actual'];

const FRAME_CACHE_MIN_MB = 64;
const FRAME_CACHE_MAX_MB = 4096;

const isStepSize = (v: unknown): v is StepSize => (STEP_SIZES as readonly unknown[]).includes(v);
const isTimeMode = (n: number): boolean => n === 0 || n === 1 || n === 2;
const includes = (list: readonly unknown[], v: unknown): boolean => list.includes(v);
const isExplicit = (i: ConfigurationInspect): boolean =>
  i.globalValue !== undefined || i.workspaceValue !== undefined || i.workspaceFolderValue !== undefined;
const errorText = (e: unknown): unknown => (e && typeof e === 'object' && 'message' in e && e.message) || e;

/** videoPreviewEnhanced.frameCacheMB: 'auto', or MB clamped to 64-4096, then to a quarter of `totalBytes` (this machine's memory, when known). */
export function frameCacheMBOf(v: unknown, totalBytes?: number): number | 'auto' {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n) || n <= 0) return 'auto';
  const quarter = totalBytes && totalBytes > 0 ? Math.max(1, Math.floor(totalBytes / 4 / 1e6)) : Infinity;
  return Math.min(quarter, FRAME_CACHE_MAX_MB, Math.max(FRAME_CACHE_MIN_MB, Math.round(n)));
}

function recordOf(raw: unknown): Readonly<Record<string, unknown>> {
  return raw && typeof raw === 'object' ? raw as Readonly<Record<string, unknown>> : {};
}

export function sanitizePlaybackPrefs(raw: unknown, base: PlaybackPrefsBase = DEFAULT_PLAYBACK_PREFS): PlaybackPrefs {
  const src = recordOf(raw);
  const vol = Number(src.volume);
  const volume = Number.isFinite(vol) && vol >= 0 && vol <= 1 ? Math.round(vol * 100) / 100 : base.volume;
  const r = Number(src.rate);
  const rate = Number.isFinite(r) && r >= 0.25 && r <= 4 ? Math.round(r * 100) / 100 : base.rate;
  const tm = Number(src.timeMode);
  const timeMode = isTimeMode(tm) ? tm : base.timeMode;
  const stepSize = src.stepSize === null || isStepSize(src.stepSize) ? src.stepSize : base.stepSize;
  const muted = typeof src.muted === 'boolean' ? src.muted : base.muted === true;
  const sub = Number(src.subSize);
  const subSize = src.subSize !== undefined && src.subSize !== null && Number.isFinite(sub) && sub >= 50 && sub <= 250
    ? Math.round(sub / 10) * 10 : base.subSize ?? DEFAULT_PLAYBACK_PREFS.subSize;
  const subBg = src.subBg === 'outline' || src.subBg === 'box' ? src.subBg : base.subBg ?? DEFAULT_PLAYBACK_PREFS.subBg;
  return { volume, rate, timeMode, stepSize, muted, subSize, subBg };
}

export interface SettingsConfig {
  readonly autoplay: boolean;
  readonly onEnd: OnEnd;
  readonly railLayout: string;
  readonly jumps: Readonly<Record<string, PrefValue>>;
  readonly sequenceFps: number;
  readonly decoder: string;
  readonly whenSlow: string;
  readonly fastWhenBehind: boolean;
  readonly ffmpegPath: string;
  readonly nativeMaxHeight: number;
  readonly nativeMaxAuto: boolean;
  readonly sizeFramesToView: boolean;
  readonly gpuDecoding: boolean;
  readonly remoteStream: string;
  readonly transcode: TranscodeMode;
  readonly transcodeMaxBitrate: number;
  readonly transcodeSplitBitrate: boolean;
  readonly liveTranscodeCacheMB: number;
  readonly frameCacheMB: number | 'auto';
  readonly gpuEncoderSessions: number;
  readonly transcodeResolution: number;
  readonly hdrOutput: 'off' | 'auto';
  readonly pictureSize: string;
}

export type PrefsSource = Pick<SettingsConfig, 'jumps' | 'pictureSize' | 'transcode' | 'transcodeMaxBitrate' | 'transcodeSplitBitrate'
  | 'transcodeResolution' | 'autoplay' | 'onEnd'>;

export type SharedPlaybackPrefs = Omit<PlaybackPrefs, 'muted'>;

export interface PagePrefs extends SharedPlaybackPrefs {
  readonly jump: { readonly arrow: PrefValue; readonly shift: PrefValue; readonly ctrl: PrefValue; readonly wheel: PrefValue; readonly wheelShift: PrefValue };
  readonly stepButtons: PrefValue;
  readonly pictureSize: string;
  readonly transcode: TranscodeMode;
  readonly transcodeMaxBitrate: number;
  readonly transcodeSplitBitrate: boolean;
  readonly transcodeResolution: number;
  readonly autoplay: boolean;
  readonly onEnd: OnEnd;
  readonly muted?: boolean;
}

export interface Settings {
  prefTarget(key: string): number;
  rememberPlaybackPrefs(m: unknown, from?: unknown): PromiseLike<void> | undefined;
  prefsOf(c: PrefsSource, initial?: boolean): PagePrefs;
  settingOr<T>(c: WorkspaceConfiguration, key: string, dflt: T): T;
  config(): SettingsConfig;
  setSetting(key: string, value: unknown, target?: unknown): Promise<boolean>;
}

export function createSettings({ vscode, getState, log, transcodePolicy, pages }: SettingsDeps): Settings {
  const allPages = (): PageTarget[] => [...(pages || [])];
  const section = (): WorkspaceConfiguration => vscode.workspace.getConfiguration('videoPreviewEnhanced');

  // Write to the scope that sets it now, so a workspace value doesn't shadow the change.
  function prefTarget(key: string): number {
    const i = section().inspect(key) || {};
    if (i.workspaceValue !== undefined) return vscode.ConfigurationTarget.Workspace;
    return vscode.ConfigurationTarget.Global;
  }

  function storedPlaybackPrefs(): PlaybackPrefs {
    const gs = getState();
    return sanitizePlaybackPrefs(gs && gs.get(PLAYBACK_PREFS_KEY));
  }

  function rememberPlaybackPrefs(m: unknown, from?: unknown): PromiseLike<void> | undefined {
    const gs = getState();
    if (!gs || !m || typeof m !== 'object') return undefined;
    const prev = storedPlaybackPrefs();
    const next = sanitizePlaybackPrefs(m, prev);
    const { muted, ...shared } = next;
    const sharedChanged = SHARED_KEYS.some((k) => shared[k] !== prev[k]);
    if (!sharedChanged && muted === prev.muted) return undefined;
    if (sharedChanged) {
      for (const sess of allPages()) if (sess !== from) sess.post({ type: 'playbackPrefs', prefs: shared });
    }
    return gs.update(PLAYBACK_PREFS_KEY, next);
  }

  const cacheMB = (v: unknown): number => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(2048, Math.max(0, n)) : 64; };

  function prefsOf(c: PrefsSource, initial = true): PagePrefs {
    const { muted, ...shared } = storedPlaybackPrefs();
    const v = (k: PrefKey): PrefValue => {
      const set = c.jumps[k];
      return set !== undefined && includes(PREFS[k].values, set) ? set : PREFS[k].dflt;
    };
    return {
      jump: { arrow: v('jump.arrow'), shift: v('jump.shift'), ctrl: v('jump.ctrl'), wheel: v('jump.wheel'), wheelShift: v('jump.wheelShift') },
      stepButtons: v('stepButtons'),
      pictureSize: c.pictureSize,
      transcode: c.transcode,
      transcodeMaxBitrate: c.transcodeMaxBitrate,
      transcodeSplitBitrate: c.transcodeSplitBitrate,
      transcodeResolution: c.transcodeResolution || 0,
      autoplay: c.autoplay !== false,
      onEnd: c.onEnd || 'off',
      ...shared,
      ...(initial ? { muted } : {}),
    };
  }

  function fallbacks<T>(): Readonly<Record<string, T>> | undefined {
    const gs = getState();
    return gs && gs.get<Readonly<Record<string, T>>>(FALLBACK_KEY);
  }

  function settingOr<T>(c: WorkspaceConfiguration, key: string, dflt: T): T {
    const fb = fallbacks<T>();
    const kept = fb && fb[key];
    if (fb && kept !== undefined) {
      if (!isExplicit(c.inspect(key) || {})) return kept;
    }
    return c.get(key, dflt);
  }

  function transcodeOf(c: WorkspaceConfiguration): TranscodeMode {
    const ti = (c.inspect && c.inspect('transcode')) || {};
    const ri = (c.inspect && c.inspect('remoteStream')) || {};
    const fb = fallbacks<unknown>() || {};
    const rawTranscode = settingOr(c, 'transcode', 'auto');
    const rawRemote = c.get('remoteStream', 'auto');
    const tExp = isExplicit(ti) || fb.transcode !== undefined || (rawTranscode !== 'auto' && rawTranscode !== 'ask');
    const rExp = isExplicit(ri) || rawRemote !== 'auto';
    return transcodePolicy.resolveSetting({
      transcode: rawTranscode,
      transcodeExplicit: tExp,
      remoteStream: rawRemote,
      remoteStreamExplicit: rExp,
    });
  }

  function config(): SettingsConfig {
    const c = section();
    const railLayout = c.get<string>('folderRail.layout');
    const pictureSize = c.get<string>('pictureSize');
    const nativeMax = c.get('nativeMaxHeight', 0);
    return {
      autoplay: settingOr(c, 'autoplay', true),
      onEnd: folderRail.resolveOnEnd(c.inspect ? c.inspect('onEnd') : undefined, c.inspect ? c.inspect('loop') : undefined),
      railLayout: railLayout !== undefined && folderRail.LAYOUTS.includes(railLayout) ? railLayout : 'dock',
      jumps: Object.fromEntries(Object.entries(PREFS).map(([k, p]) => [k, settingOr(c, k, p.dflt)])),
      sequenceFps: c.get('sequenceFps', 30),
      decoder: c.get('decoder', 'auto'),
      whenSlow: settingOr(c, 'whenSlow', 'every'),
      fastWhenBehind: c.get('fastPreviewWhenBehind', false),
      ffmpegPath: c.get('ffmpegPath', ''),
      // 0 = automatic: nativeMaxHeight is then the postMessage size (1080).
      nativeMaxHeight: nativeMax > 0 ? nativeMax : 1080,
      nativeMaxAuto: !(nativeMax > 0),
      sizeFramesToView: c.get<boolean>('sizeFramesToView', true) !== false,
      gpuDecoding: c.get('gpuDecoding', true),
      remoteStream: c.get('remoteStream', 'auto'),
      transcode: transcodeOf(c),
      transcodeMaxBitrate: Math.max(0, Number(settingOr(c, 'transcodeMaxBitrate', 0)) || 0),
      transcodeSplitBitrate: settingOr(c, 'transcodeSplitBitrate', true),
      liveTranscodeCacheMB: cacheMB(settingOr(c, 'liveTranscodeCacheMB', 64)),
      frameCacheMB: frameCacheMBOf(settingOr(c, 'frameCacheMB', 0), os.totalmem()),
      gpuEncoderSessions: Math.min(64, gpuSessionsLimit(settingOr(c, 'gpuEncoderSessions', 8))),
      transcodeResolution: transcodePolicy.resolutionOf(settingOr(c, 'transcodeResolution', 0)),
      hdrOutput: c.get<string>('hdrOutput', 'auto') === 'off' ? 'off' : 'auto',
      pictureSize: pictureSize !== undefined && PICTURE_SIZES.includes(pictureSize) ? pictureSize : 'fit',
    };
  }

  // VS Code refuses writes while an older manifest is loaded ("not a registered configuration"): use globalState.
  async function setSetting(key: string, value: unknown, target?: unknown): Promise<boolean> {
    let ok = true;
    try {
      await section().update(key, value, target);
    } catch (e) {
      ok = false;
      log(`setting ${key}: write failed, kept in globalState: ${String(errorText(e))}`);
    }
    try {
      const gs = getState();
      if (!gs) throw new TypeError('no globalState');
      const fb = { ...gs.get<Readonly<Record<string, unknown>>>(FALLBACK_KEY) };
      if (ok) delete fb[key]; else fb[key] = value;
      await gs.update(FALLBACK_KEY, fb);
    } catch (e) { log(`setting ${key}: fallback save failed: ${String(errorText(e))}`); }
    if (!ok && (isPrefKey(key) || key.startsWith('transcode'))) {
      // No configuration-change event comes for a refused write, so the pages are told here.
      const prefs = prefsOf(config(), false);
      const msg = { type: 'prefs', prefs };
      for (const sess of allPages()) sess.post(msg);
    }
    return ok;
  }

  return { prefTarget, rememberPlaybackPrefs, prefsOf, settingOr, config, setSetting };
}
