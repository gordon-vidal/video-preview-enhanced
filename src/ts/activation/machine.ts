import * as fs from 'node:fs';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import * as decide from '../decide';
import * as hardware from '../hardware';
import { systemClock, type TimerHandle } from '../platform/clock';
import type { BenchRecord } from '../probe';
import type { SettingsConfig } from '../settings';
import type { Core } from './core';
import { messageOf, stackOf } from './errors';
import type { Tools } from './tools';
import type { ViewerRegistry } from './viewer-registry';
import { fireAndLog } from '../best-effort';

export interface KnownGpus {
  readonly os: string;
  readonly gpus: readonly { readonly vendor: string; readonly name: string }[];
  readonly at?: number;
}

/** What a finished GPU test may reopen: the slow video's viewer. */
export interface Reloadable {
  readonly disposed: boolean;
  reload(why: string): unknown;
}

export interface MachineDeps {
  readonly viewers: ViewerRegistry;
  readonly settledTools: () => Promise<Tools | null>;
  readonly refreshTools: () => void;
  readonly setupFfmpeg: () => unknown;
}

// One PowerShell start costs ~0.3-1 s of CPU.
const HW_MAX_AGE_MS = 30 * 24 * 3600e3;
const HW_WAIT_MS = 2500;
const SPEED_FLUSH_MS = 15000;

/** This machine's GPUs, its ffmpeg test (probe) and the built-in decoder's measured speeds. */
export class MachineState {
  private hwPromise: Promise<hardware.HardwareInfo> | null = null;
  private known: KnownGpus | null;
  private stale: boolean;
  // Linux: VA-API needs a DRM render node (hardware.detect() checks the same; the stored GPU record does not keep it).
  private vaapiNode: boolean | null = null;
  private probeRun: Promise<BenchRecord | null> | null = null;
  private speedsMem: decide.SpeedTable | null = null;
  private speedsTimer: TimerHandle | null = null;

  constructor(
    private readonly core: Core,
    private readonly deps: MachineDeps,
  ) {
    this.known = (core.records().get('gpus') as KnownGpus | null | undefined) || null;
    // Linux without lspci / nvidia-smi on an older detection stored no GPUs: detect again rather than wait 30 days.
    this.stale = !!(this.known && this.known.os === 'linux' && !(this.known.gpus || []).length);
  }

  get hw(): KnownGpus | null {
    return this.known;
  }
  get probing(): boolean {
    return !!this.probeRun;
  }

  /** A native decoder's guessed method failed: detect again. */
  guessFailed(): void {
    this.stale = true;
    this.hwPromise = null;
  }

  forget(): void {
    this.hwPromise = null;
  }

  machine(): Promise<hardware.HardwareInfo> {
    if (!this.hwPromise) {
      const detecting = hardware.detect();
      this.hwPromise = detecting;
      detecting.then(
        (hw) => {
          // A failed detection is no "no GPU": not stored, so the next window detects again.
          if (!hw || hw.status === 'unknown') return;
          this.known = { os: hw.os, gpus: hw.gpus.map((g) => ({ vendor: g.vendor, name: g.name })), at: Date.now() };
          this.stale = false;
          fireAndLog(this.core.records().set('gpus', this.known), 'records write', this.core.log);
        },
        () => {},
      );
    }
    return this.hwPromise;
  }

  previewGpu(): (KnownGpus & { readonly vaapi: boolean }) | null {
    if (!this.core.config().gpuDecoding) return null;
    if (!this.known) {
      fireAndLog(this.machine(), 'hardware probe', this.core.log);
      return null;
    }
    if (this.vaapiNode === null) this.vaapiNode = process.platform === 'linux' && fs.existsSync('/dev/dri/renderD128');
    return { ...this.known, vaapi: this.vaapiNode };
  }

  private fresh(): boolean {
    return !!this.known && !this.stale && Date.now() - (this.known.at || 0) < HW_MAX_AGE_MS;
  }

  gpusForMethod(t: Tools | null, c: SettingsConfig = this.core.config()): Promise<KnownGpus | null> {
    if (!t || !c.gpuDecoding || this.probeRecordFor(t)) return Promise.resolve(null);
    if (this.fresh()) return Promise.resolve(this.known);
    const detecting = this.machine();
    if (this.known) return Promise.resolve(this.known);
    let timer: TimerHandle | undefined;
    return Promise.race([
      detecting.then(
        () => this.known,
        () => null,
      ),
      new Promise<null>((r) => {
        timer = systemClock.set(() => r(null), HW_WAIT_MS);
      }),
    ]).finally(() => systemClock.clear(timer));
  }

  probeRecordFor(t: Tools | null): BenchRecord | null {
    const r = this.core.modules.probe.latest(this.core.state);
    if (!r || !r.complete || !t) return null;
    if (r.ffmpeg !== t.version || r.ffmpegPath !== t.ffmpeg || !!r.cpuOnly !== !this.core.config().gpuDecoding)
      return null;
    return r;
  }

  runProbeUi(
    t: Tools,
    hw: hardware.HardwareInfo,
    { userAsked = false, reload = null }: { userAsked?: boolean; reload?: Reloadable | null } = {},
  ): Promise<BenchRecord | null> {
    if (this.probeRun) return this.probeRun;
    const {
      vscode,
      log,
      modules: { probe },
    } = this.core;
    const gpu = this.core.config().gpuDecoding;
    const abort = new AbortController();
    const run = Promise.resolve(
      vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'Video Preview: testing ffmpeg on this computer',
          cancellable: true,
        },
        async (progress, token) => {
          token.onCancellationRequested(() => abort.abort());
          let last = 0;
          return probe.runProbe({
            tools: t,
            hw,
            clipDir: path.join(this.core.extensionDir, 'media', 'probe'),
            maxHeight: this.core.config().nativeMaxHeight,
            methods: gpu ? undefined : ['none'],
            signal: abort.signal,
            log,
            // Not while native ffmpeg plays: 4K HEVC fell from 15 to 6 fps under a probe, and its timings read too low.
            idle: async () => {
              for (
                let said = false;
                !abort.signal.aborted && this.deps.viewers.list().some((v) => v.busy());
                said = true
              ) {
                if (!said) {
                  log('ffmpeg probe: waiting while native playback runs');
                  progress.report({ message: 'waiting while a video plays' });
                }
                await delay(1000);
              }
            },
            onProgress: (fr, text) => {
              const pct = Math.round(fr * 100);
              progress.report({ increment: Math.max(0, pct - last), message: text });
              last = Math.max(last, pct);
            },
          });
        },
      ),
    )
      .then(
        async (found) => {
          if (!found || !found.complete) {
            log('ffmpeg probe cancelled; results not stored');
            return null;
          }
          const rec: BenchRecord = { ...found, cpuOnly: !gpu };
          await probe.save(this.core.state, rec);
          log(probe.table(rec));
          if (userAsked) this.reportProbe(rec, reload);
          return rec;
        },
        (e: unknown) => {
          log(`ffmpeg probe failed: ${stackOf(e)}`);
          if (userAsked)
            fireAndLog(
              vscode.window.showErrorMessage(`Video Preview: the ffmpeg test failed: ${messageOf(e)}`),
              'toast',
              this.core.log,
            );
          return null;
        },
      )
      .finally(() => {
        this.probeRun = null;
      });
    this.probeRun = run;
    return run;
  }

  private reportProbe(rec: BenchRecord, reload: Reloadable | null): void {
    const { vscode, out } = this.core;
    const again = reload && !reload.disposed ? 'Reopen video' : null;
    const summary = this.core.links.probeSummary(rec);
    fireAndLog(
      vscode.window
        .showInformationMessage(
          `Video Preview: ${summary}${again ? ' The new method applies when a video opens.' : ''}`,
          ...(again ? [again] : []),
          'Show Details',
        )
        .then((p) => {
          if (p === 'Show Details') out.show();
          else if (p && p === again && reload && !reload.disposed) reload.reload('GPU test done');
        }),
      'toast',
      this.core.log,
    );
  }

  async retestFfmpeg(): Promise<BenchRecord | null> {
    this.deps.refreshTools();
    this.hwPromise = null;
    const t = await this.deps.settledTools();
    if (!t) {
      const p = await this.core.vscode.window.showInformationMessage(
        'Video Preview: no ffmpeg found to test.',
        'Set Up ffmpeg…',
      );
      if (p) this.deps.setupFfmpeg();
      return null;
    }
    return this.runProbeUi(t, await this.machine(), { userAsked: true });
  }

  speeds(): decide.SpeedTable {
    return this.speedsMem || this.core.state.get<decide.SpeedTable>(decide.SPEED_KEY) || {};
  }

  recordSpeed(sample: decide.SpeedSample): void {
    this.speedsMem = decide.recordSpeed(this.speeds(), sample);
    if (!this.speedsTimer) {
      this.speedsTimer = systemClock.set(() => {
        this.speedsTimer = null;
        fireAndLog(this.core.state.update(decide.SPEED_KEY, this.speedsMem), 'state update', this.core.log);
      }, SPEED_FLUSH_MS);
    }
  }

  flushSpeeds(): void {
    if (this.speedsTimer) {
      systemClock.clear(this.speedsTimer);
      this.speedsTimer = null;
    }
    if (this.speedsMem)
      fireAndLog(this.core.state.update(decide.SPEED_KEY, this.speedsMem), 'state update', this.core.log);
  }
}
