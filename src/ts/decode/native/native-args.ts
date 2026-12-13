// The native decode's ffmpeg command line, and what each ffmpeg installation has shown it cannot do.
import * as ffmpeg from '../../ffmpeg';
import * as hw from '../../hwaccel';
import * as stamps from '../../nativepts';
import type { TimeBase } from '../../nativepts';
import { stillRunning } from '../../platform/process/media-process-host';
import type { ExitState, MediaStdioSlot } from '../../platform/process/media-process-host';
import type { DecoderInput, DecoderTools, ProbedAudio, ProbedVideo } from '../contracts';

export const STAMP_FAILURE =
  /metadata|No such filter|No option name|Error (?:parsing|initializing|reinitializing) (?:a )?filter|Bad file descriptor|pipe:4/i;

interface KeyedVideo {
  readonly codec?: string | undefined;
  readonly pixFmt?: string | undefined;
  readonly width: number;
  readonly height: number;
}

/** Per filter or method, codec, pixel format and size class; small inputs apart (hardware decoders have minimums). */
export function gpuFilterKey(filter: string, v: KeyedVideo): string {
  return `${filter}/${v.codec}/${v.pixFmt}/${v.height < 144 ? 'small' : hw.classOf(v.codec, hw.depthOf(v.pixFmt, v.codec), v.width, v.height)}`;
}

type GuessFailed = (method: string) => void;

/** Failures remembered per ffmpeg installation (the tools object) for this Extension Host's lifetime. */
class ToolMemory {
  private readonly failedGpuFilters = new WeakMap<DecoderTools, Set<string>>();
  private readonly failedMethods = new WeakMap<DecoderTools, Set<string>>();
  private readonly noStampTools = new WeakSet<DecoderTools>();
  private guessFailed: GuessFailed = () => {};

  onGuessFailed(fn: unknown): void {
    this.guessFailed = typeof fn === 'function' ? (fn as GuessFailed) : () => {};
  }

  gpuFilterFailed(tools: DecoderTools, key: string): boolean {
    return !!this.failedGpuFilters.get(tools)?.has(key);
  }
  methodFailed(tools: DecoderTools, key: string): boolean {
    return !!this.failedMethods.get(tools)?.has(key);
  }
  stampsFailed(tools: DecoderTools): boolean {
    return this.noStampTools.has(tools);
  }

  failGpuFilter(tools: DecoderTools, key: string): void {
    setOf(this.failedGpuFilters, tools).add(key);
  }
  failStamps(tools: DecoderTools): void {
    this.noStampTools.add(tools);
  }

  /** A guessed method failed: later files of this class start with ffmpeg's own pick, and the guess's owner hears. */
  failGuessedMethod(tools: DecoderTools, method: string, v: ProbedVideo): void {
    setOf(this.failedMethods, tools).add(gpuFilterKey(method, v));
    try {
      this.guessFailed(method);
    } catch {
      /* the listener's fault is not the decode's */
    }
  }
}

function setOf(map: WeakMap<DecoderTools, Set<string>>, tools: DecoderTools): Set<string> {
  let set = map.get(tools);
  if (!set) map.set(tools, (set = new Set()));
  return set;
}

export const toolMemory = new ToolMemory();

export function onGuessFailed(fn: unknown): void {
  toolMemory.onGuessFailed(fn);
}

export interface LaunchPlan {
  readonly tools: DecoderTools;
  readonly input: DecoderInput;
  readonly video: ProbedVideo | null | undefined;
  readonly audio: ProbedAudio | null | undefined;
  readonly method: string;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly rate: number;
  readonly deep: boolean;
  readonly seekAt: number;
  /** Source timestamps refused earlier on this decoder. */
  readonly noStamps: boolean;
}

export interface LaunchCommand {
  readonly args: string[];
  readonly stdio: MediaStdioSlot[];
  readonly stamped: boolean;
  readonly timeBase: TimeBase | null;
  readonly gpuFilter: string;
  readonly gpuFilterKey: string;
}

/** ffmpeg writes raw pictures to fd 1, f32le stereo to fd 3 and, stamped, each picture's timestamp to fd 4. */
export function launchCommand(p: LaunchPlan, memory: ToolMemory = toolMemory): LaunchCommand {
  const v = p.video;
  const a = p.audio;
  const modern = !p.tools.legacy;
  const filter = v ? hw.gpuFilter(p.method, p.tools.gpuFilters, v) : '';
  const filterKey = filter && v ? gpuFilterKey(filter, v) : '';
  // HDR output (10-bit): the CPU scaler; the GPU filters here only produce 8-bit.
  const gpuFilter = p.deep || memory.gpuFilterFailed(p.tools, filterKey) ? '' : filter;
  const args = ['-hide_banner', '-nostdin', '-v', 'error'];
  // Old ffmpeg builds (no -fps_mode) keep ffmpeg's own resampling.
  const timeBase = v ? stamps.parseTimeBase(v.timeBase) : null;
  const stamped = !!timeBase && modern && !p.noStamps && !memory.stampsFailed(p.tools);
  if (stamped) args.push('-copyts');
  if (v) args.push(...hw.inputArgs(p.method, gpuFilter));
  // Also from 0: else the cfr output fills a sound-only start with a repeat and every frame comes one late.
  const lead = v?.lead || 0;
  if (p.seekAt > 0 || lead > 0) args.push('-ss', Math.max(0, p.seekAt + lead - 0.0005).toFixed(4));
  // Frames stay as stored (the webview turns them in its shader): autorotate before scale=w:h squashed them.
  if (v) args.push('-noautorotate');
  args.push(...ffmpeg.inputArgs(p.input));
  if (v) {
    const filters = hw.videoFilter(
      p.method,
      p.width,
      p.height,
      gpuFilter,
      hw.depthOf(v.pixFmt, v.codec),
      p.deep ? 'yuv420p10le' : 'yuv420p',
    );
    args.push(
      '-map',
      `0:${v.index}`,
      '-vf',
      stamped ? `${filters},${stamps.STAMP_FILTER}` : filters,
      ...(stamped ? ['-fps_mode', 'passthrough'] : modern ? ['-fps_mode', 'cfr'] : ['-vsync', 'cfr']),
      ...(stamped ? [] : ['-r', String(p.fps)]),
      '-f',
      'rawvideo',
      'pipe:1',
    );
  }
  if (a) args.push('-map', `0:${a.index}`, '-ac', '2', '-ar', String(p.rate), '-f', 'f32le', 'pipe:3');
  const stdio: MediaStdioSlot[] = ['ignore', 'pipe', 'pipe', 'pipe', ...(stamped ? ['pipe' as const] : [])];
  return { args, stdio, stamped, timeBase, gpuFilter, gpuFilterKey: filterKey };
}

/** What a prepared (standby) ffmpeg was started for. */
export interface PreparedRun extends ExitState {
  readonly t: number;
  readonly method: string;
  readonly w: number;
  readonly h: number;
  readonly deep: boolean;
  readonly rate: number;
  readonly gpuFilter: string;
  readonly gpuFilterKey: string;
}

export interface RunWanted {
  readonly t: number;
  readonly method: string;
  readonly w: number;
  readonly h: number;
  readonly deep: boolean;
  readonly rate: number;
  readonly tools: DecoderTools;
}

/** A prepared ffmpeg is adopted only when still running and started for exactly this decode. */
export function canAdopt(sb: PreparedRun, want: RunWanted, memory: ToolMemory = toolMemory): boolean {
  return (
    sb.t === want.t &&
    sb.method === want.method &&
    sb.w === want.w &&
    sb.h === want.h &&
    sb.deep === want.deep &&
    sb.rate === want.rate &&
    stillRunning(sb) &&
    !(sb.gpuFilter && memory.gpuFilterFailed(want.tools, sb.gpuFilterKey))
  );
}
