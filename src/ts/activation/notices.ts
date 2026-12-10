import type { HostContext } from '../host-context';
import { NoticeCoordinator, VsCodeNotificationPort, scaledTimers } from '../notices/coordinator';
import { DRIVER_PAGE, DriverNotice, type NvencDriverFacts } from '../notices/driver-notice';
import { FfmpegPrompt, type DecoderSetting } from '../notices/ffmpeg-prompt';
import { GpuTestOffer, type SlowSession } from '../notices/gpu-test-offer';
import type { Core } from './core';
import type { MachineState, Reloadable } from './machine';
import type { Tools, ToolsLookup } from './tools';
import type { ViewerRegistry } from './viewer-registry';
import { fireAndLog } from '../best-effort';

export interface NoticesDeps {
  readonly tools: ToolsLookup;
  readonly machine: MachineState;
  readonly viewers: ViewerRegistry;
  readonly setupFfmpeg: (opts?: { readonly driverNotice?: NvencDriverFacts }) => Promise<unknown>;
  readonly downloadMB: (here: HostContext) => number | null;
}

/** The notice centre and the notices it queues: one popup at a time, never a pile of toasts. */
export class Notices {
  readonly center: NoticeCoordinator;
  readonly gpuTestOffer: GpuTestOffer<Tools>;
  readonly driverNotice: DriverNotice;
  readonly ffmpegPrompt: FfmpegPrompt;

  constructor(core: Core, deps: NoticesDeps) {
    const { vscode, state: store, host, log } = core;
    const { tools, machine, viewers } = deps;
    this.center = new NoticeCoordinator(
      new VsCodeNotificationPort(vscode.window),
      log,
      scaledTimers(core.switches.load.noticeSpeed),
    );
    this.gpuTestOffer = new GpuTestOffer<Tools>({
      store,
      host,
      log,
      settledTools: () => tools.settled(),
      probeRunning: () => machine.probing,
      trusted: () => !!vscode.workspace.isTrusted,
      gpuDecoding: () => core.config().gpuDecoding !== false,
      hasProbeRecord: (t) => !!machine.probeRecordFor(t),
      openSettings: (id) => {
        fireAndLog(vscode.commands.executeCommand('workbench.action.openSettings', id), 'command', log);
      },
      runTest: async (t, session) => {
        for (const v of viewers.list()) {
          if (!v.disposed && v.session.clips.some((c) => v.decoderKind(c.id) === 'native'))
            v.post({ type: 'pauseForTest' });
        }
        return machine.runProbeUi(t, await machine.machine(), { userAsked: true, reload: reloadableOf(session) });
      },
    });
    this.driverNotice = new DriverNotice({
      store,
      host,
      log,
      currentTools: () => {
        const s = tools.state;
        return s.kind === 'found' ? s.tools : s.kind === 'missing' ? null : undefined;
      },
      setupFfmpeg: (notice) => deps.setupFfmpeg({ driverNotice: notice }),
      openDriverPage: () => vscode.env.openExternal(vscode.Uri.parse(DRIVER_PAGE)),
    });
    this.ffmpegPrompt = new FfmpegPrompt({
      store,
      host,
      lookup: {
        get state() {
          return tools.state;
        },
        refresh: () => {
          tools.refresh();
          tools.settled().then(
            (t) => {
              if (t) viewers.reloadAll('ffmpeg found');
            },
            () => {},
          );
        },
        settled: () => tools.settled(),
        tools: () => tools.tools(),
      },
      settings: () => {
        const c = core.config();
        return { trusted: !!vscode.workspace.isTrusted, decoder: c.decoder as DecoderSetting, transcode: c.transcode };
      },
      downloadMB: deps.downloadMB,
      setUp: () => deps.setupFfmpeg(),
      log,
    });
  }

  dispose(): void {
    this.center.dispose();
  }
}

/** The offer hands back the session it was asked for: our speed state, which can reopen its viewer. */
function reloadableOf(session: SlowSession): Reloadable | null {
  const s = session as SlowSession & Partial<Reloadable>;
  return typeof s.reload === 'function'
    ? {
        get disposed() {
          return !!s.disposed;
        },
        reload: (why) => s.reload?.(why),
      }
    : null;
}
