import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { HostContext } from '../host-context';
import { awaitToast, type NoticeHold } from '../notices/coordinator';
import type { NvencDriverFacts } from '../notices/driver-notice';
import type { Place } from '../ffmpeg-places';
import type { Build, InstalledBuild } from '../setup';
import type { Core } from './core';
import { messageOf, stackOf } from './errors';
import type { MachineState } from './machine';
import type { Notices } from './notices';
import { toolsName, type ToolsLookup } from './tools';
import type { ViewerRegistry } from './viewer-registry';
import { fireAndLog } from '../best-effort';

export interface SetupOptions {
  readonly driverNotice?: NvencDriverFacts;
  readonly fromGuide?: boolean;
}

export interface SetupFlowDeps {
  readonly tools: ToolsLookup;
  readonly machine: MachineState;
  readonly viewers: ViewerRegistry;
  readonly notices: () => Notices;
}

const OFFERED_USE = 'Use';
const OFFERED_DOWNLOAD = 'Download instead';

/** "Set up ffmpeg": find, download or pick a native ffmpeg for this host, local or remote. */
export class SetupFlow {
  constructor(
    private readonly core: Core,
    private readonly deps: SetupFlowDeps,
  ) {}

  private proxyAgent(): ReturnType<Core['modules']['proxy']['agentFactory']> {
    const {
      vscode,
      modules: { proxy },
    } = this.core;
    const h = vscode.workspace.getConfiguration('http');
    return proxy.agentFactory({
      proxy: h.get<string>('proxy') || '',
      strictSSL: h.get('proxyStrictSSL', true),
      env: process.env,
    });
  }

  // Every toast awaited under this unbounded hold goes through awaitToast: a toast parked in the centre never settles.
  async setupFfmpeg(opts: SetupOptions = {}): Promise<void> {
    const hold = this.deps.notices().center.hold('ffmpeg setup', { budgeted: false });
    try {
      await this.runSetup(opts, hold);
    } finally {
      hold.dispose();
    }
  }

  downloadMB(here: HostContext): number | null {
    const {
      switches,
      modules: { setup, remoteff },
    } = this.core;
    if (here.kind !== 'remote') return setup.downloadSizeMB(switches.hostPlatform(), switches.hostArch());
    return remoteff.supported(switches.hostPlatform(), switches.hostArch())
      ? setup.downloadSizeMB('linux', switches.hostArch())
      : null;
  }

  async ffmpegState(): Promise<{ installed: boolean; offer: boolean; mb: number | null }> {
    const { vscode } = this.core;
    const t = vscode.workspace.isTrusted ? await this.deps.tools.tools() : null;
    const here = this.core.host();
    const offer =
      !t && here.kind !== 'remote' && !!vscode.workspace.isTrusted && !this.deps.notices().ffmpegPrompt.declined();
    return { installed: !!t, offer, mb: this.downloadMB(here) };
  }

  private async runSetup(opts: SetupOptions, hold: NoticeHold): Promise<void> {
    const {
      vscode,
      switches,
      log,
      state: globalState,
      modules: { setup, setupList, remoteff, transcodeProbe, proxy },
    } = this.core;
    const { tools, machine } = this.deps;
    const here = this.core.host();
    const remote = here.kind === 'remote';
    const platform = switches.hostPlatform();
    const arch = switches.hostArch();
    const found = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Video Preview: checking ${here.label}…` },
      async () => {
        machine.forget();
        const info = await machine.machine();
        tools.refresh();
        const t = await tools.settled();
        const broken = tools.state.kind === 'missing' ? tools.state.broken : undefined;
        let build: Build | null = null;
        let buildError = '';
        setup.setAgentFor(this.proxyAgent());
        try {
          if (!remote) build = await setup.chooseBuild(info);
          else if (remoteff.supported(platform, arch))
            build = await remoteff.chooseRemoteBuild(arch, { base: switches.buildBase(), detect: async () => info });
          else buildError = setupList.noRemoteDownload(here, platform, arch);
        } catch (e) {
          buildError = messageOf(e);
        }
        const offered = t ? null : await tools.locator.offered().catch(() => null);
        return { info, t, broken, build, buildError, offered };
      },
    );
    const { info, t, broken, build, buildError, offered } = found;
    const installCommand = setupList.installCommand(
      platform,
      switches.emulatedPlatform() ? null : (f) => fs.existsSync(f),
    );
    const driverNotice = build
      ? opts.driverNotice || transcodeProbe.knownDriverNotice(t, globalState, info.nvidiaDriver, here.machineTag)
      : null;
    const download = build
      ? setup.downloadItem({
          build,
          found: t,
          nvidiaDriver: info.nvidiaDriver,
          driverNotice,
          host: remote ? here.label : null,
        })
      : null;
    if (opts.fromGuide && t && (!download || !download.recommended)) {
      fireAndLog(
        vscode.window.showInformationMessage(
          `Video Preview: using ffmpeg already ${setupList.where(here)} (${toolsName(t)}).`,
        ),
        'toast',
        this.core.log,
      );
      return;
    }
    const list = setupList.setupList({
      host: here,
      platform,
      arch,
      tools: t,
      broken,
      offered,
      download,
      buildError,
      blocked: !!buildError && proxy.looksBlocked({ message: buildError }),
      gpus: info.gpus || [],
      installCommand,
    });
    const pick = await vscode.window.showQuickPick(list.items, {
      title: list.title,
      placeHolder: list.placeHolder,
      matchOnDetail: true,
      ignoreFocusOut: true,
    });
    if (!pick || pick.id === 'keep' || pick.id === 'none') return;
    if (pick.id === 'retest') {
      fireAndLog(machine.retestFfmpeg(), 'ffmpeg retest', log);
      return;
    }
    try {
      if (pick.id === 'build') {
        if (!build || !(await this.confirmDownload(build)) || !(await this.downloadManaged(build, hold))) return;
      } else if (pick.id === 'offered') {
        if (!offered || !(await this.useOffered(offered, build, hold))) return;
      } else if (pick.id === 'pm' && remote) {
        await vscode.env.clipboard.writeText(installCommand);
        log(`setup: copied the install command for ${here.label}: ${installCommand}`);
        this.checkAgainLater(
          `Video Preview: install command copied. Run it in a terminal on ${here.label}, then choose Check Again.`,
        );
        return;
      } else if (pick.id === 'pm') {
        const term = vscode.window.createTerminal('Install ffmpeg');
        term.show();
        term.sendText(installCommand, false);
        this.checkAgainLater('Video Preview: press Enter in the terminal to install ffmpeg, then choose Check Again.');
        return;
      } else if (pick.id === 'pickFile' || pick.id === 'pickFolder') {
        if (!(await this.pickLocalFfmpeg(pick.id === 'pickFolder' ? 'folder' : 'file', hold))) return;
      } else if (pick.id === 'remove') {
        await this.core.records().set('managed', undefined);
        await fs.promises
          .rm(path.join(this.core.storageDir, 'ffmpeg-builds'), { recursive: true, force: true })
          .catch(() => {});
      }
    } catch (e) {
      fireAndLog(vscode.window.showErrorMessage(`Video Preview setup failed: ${messageOf(e)}`), 'toast', this.core.log);
      log(`setup failed: ${stackOf(e)}`);
      return;
    }
    await this.finishSetup();
  }

  /** Not awaited: the user installs in a terminal first, and the toast may park in the notification centre. */
  private checkAgainLater(text: string): void {
    const hold = this.deps.notices().center.hold('Check Again', { budgeted: true });
    this.core.vscode.window.showInformationMessage(text, 'Check Again').then(
      (again) => {
        hold.dispose();
        return again ? this.finishSetup() : undefined;
      },
      () => hold.dispose(),
    );
  }

  private async finishSetup(): Promise<void> {
    const { vscode } = this.core;
    this.deps.tools.refresh();
    const nt = await this.deps.tools.settled();
    const here = this.core.host();
    fireAndLog(
      vscode.window.showInformationMessage(
        here.kind === 'remote'
          ? nt
            ? `Video Preview: ffmpeg ready on ${here.label} (${toolsName(nt)}). Live transcode uses it from now on.`
            : `Video Preview: ffmpeg not found on ${here.label} yet; see the output log.`
          : nt
            ? `Video Preview: ffmpeg is set up (${toolsName(nt)}).`
            : 'Video Preview: ffmpeg not found yet',
      ),
      'toast',
      this.core.log,
    );
    this.deps.viewers.reloadAll('ffmpeg changed');
    // No automatic GPU test after setup: "Re-test ffmpeg" runs it on request.
  }

  private async pickLocalFfmpeg(kind: 'file' | 'folder', hold: NoticeHold | null): Promise<boolean> {
    const {
      vscode,
      log,
      storageDir,
      modules: { localff },
    } = this.core;
    const win = process.platform === 'win32';
    // A remote extension host's file: URI opens the dialog on that host's file system.
    const defaultUri = this.core.host().kind === 'local' ? undefined : vscode.Uri.file(os.homedir());
    const f = await vscode.window.showOpenDialog(
      kind === 'folder'
        ? {
            defaultUri,
            canSelectFolders: true,
            canSelectFiles: false,
            canSelectMany: false,
            openLabel: 'Use the ffmpeg in this folder',
          }
        : {
            defaultUri,
            canSelectFiles: true,
            canSelectMany: false,
            openLabel: 'Use this ffmpeg',
            filters: win ? { 'ffmpeg or archive': ['exe', 'zip', '7z'], 'All files': ['*'] } : undefined,
          },
    );
    const chosen = f && f[0];
    if (!chosen) return false;
    let picked;
    try {
      picked = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Video Preview: checking that ffmpeg…' },
        () => localff.resolveLocal(chosen.fsPath, { storageDir }),
      );
    } catch (e) {
      const again = await awaitToast(
        hold,
        vscode.window.showErrorMessage(`Video Preview: can't use that ffmpeg: ${messageOf(e)}`, 'Choose Another…'),
      );
      return again ? this.pickLocalFfmpeg(kind, hold) : false;
    }
    log(
      `local ffmpeg: ${picked.version} at ${picked.ffmpeg}${picked.unpackedTo ? ` (unpacked to ${picked.unpackedTo})` : ''}`,
    );
    await this.core.settings.setSetting('ffmpegPath', picked.ffmpeg, vscode.ConfigurationTarget.Global);
    if (picked.unpackedTo)
      await localff
        .pruneUnpacked(storageDir, picked.unpackedTo)
        .catch((e: unknown) => log(`local ffmpeg: earlier unpacked copies kept: ${messageOf(e)}`));
    return true;
  }

  private async downloadManaged(build: Build, hold: NoticeHold | null): Promise<InstalledBuild | 'picked' | null> {
    const {
      vscode,
      log,
      storageDir,
      modules: { setup, remoteff, proxy },
    } = this.core;
    const remote = this.core.host().remoteName;
    const abort = new AbortController();
    let res: InstalledBuild;
    try {
      res = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Downloading ${build.label}${remote ? ` on ${this.core.host().label}` : ''}`,
          cancellable: true,
        },
        async (progress, token) => {
          let last = 0;
          token.onCancellationRequested(() => abort.abort());
          const onProgress = (fr: number): void => {
            const pct = Math.round(fr * 100);
            if (pct > last) {
              progress.report({ increment: pct - last, message: `${pct}%` });
              last = pct;
            }
          };
          return remote
            ? remoteff.installRemoteBuild(build, storageDir, onProgress, abort.signal)
            : setup.installBuild(build, storageDir, onProgress, abort.signal);
        },
      );
    } catch (e) {
      if (abort.signal.aborted) {
        fireAndLog(
          vscode.window.showInformationMessage('Video Preview: ffmpeg download cancelled.'),
          'toast',
          this.core.log,
        );
        return null;
      }
      if (!proxy.looksBlocked(e)) throw e;
      log(`download blocked: ${stackOf(e)}`);
      const next = await awaitToast(
        hold,
        vscode.window.showErrorMessage(
          `Video Preview: the ffmpeg download didn't get through (${messageOf(e)}). Behind a proxy, set "http.proxy"; or download the build in a browser and choose it here.`,
          'Use an ffmpeg I already have…',
          'Copy Download Link',
        ),
      );
      if (next === 'Copy Download Link') {
        await vscode.env.clipboard.writeText(build.files[0]?.url ?? '');
        return null;
      }
      if (!next || !(await this.pickLocalFfmpeg('file', hold))) return null;
      return 'picked';
    }
    await this.core.records().set('managed', { ffmpeg: res.ffmpeg, ffprobe: res.ffprobe, label: build.label });
    log(`downloaded ${build.label} to ${res.dir}`);
    return res;
  }

  private async confirmDownload(build: Build): Promise<boolean> {
    const { vscode, storageDir } = this.core;
    const f: Partial<Build['files'][number]> = build.files[0] || {};
    const SHOW = 'Show source';
    const DL = 'Download';
    for (;;) {
      const detail = [
        `${build.label}, about ${build.sizeMB} MB, licence ${build.licence}, from ${build.source}.`,
        '',
        `File: ${f.url || f.name}`,
        f.sha256
          ? `SHA-256: ${f.sha256} (checked after the download)`
          : 'Checked against the SHA-256 published next to it after the download.',
        build.page ? `Release page: ${build.page}` : '',
        '',
        `It goes into the extension's own folder (${path.join(storageDir, 'ffmpeg-builds')}): nothing is installed system-wide and no admin rights are needed. "Remove the downloaded ffmpeg" in the setup menu deletes it again.`,
      ]
        .filter((l, i, a) => l || a[i - 1])
        .join('\n');
      const pick = await vscode.window.showInformationMessage(
        'Download portable ffmpeg?',
        { modal: true, detail },
        DL,
        ...(build.page ? [SHOW] : []),
      );
      if (pick === SHOW && build.page) {
        await vscode.env.openExternal(vscode.Uri.parse(build.page));
        continue;
      }
      return pick === DL;
    }
  }

  private askToUseOffered(place: Place): Thenable<string | undefined> {
    return this.core.vscode.window.showInformationMessage(
      `Use the ffmpeg in ${place.dir}?`,
      {
        modal: true,
        detail:
          'Another user of this PC could have put it there, so Video Preview does not use it by itself. Choose Use if you ' +
          'or your administrator installed it: it is saved as the ffmpeg path in Settings (all windows). Otherwise download ' +
          "a portable build into the extension's own folder.",
      },
      OFFERED_USE,
      OFFERED_DOWNLOAD,
    );
  }

  private async useOffered(place: Place, build: Build | null, hold: NoticeHold | null): Promise<boolean> {
    const {
      vscode,
      log,
      storageDir,
      modules: { localff },
    } = this.core;
    const answer = await this.askToUseOffered(place);
    if (answer === OFFERED_USE) {
      const r = await localff.resolveLocal(place.ffmpeg, { storageDir });
      await this.core.settings.setSetting('ffmpegPath', r.ffmpeg, vscode.ConfigurationTarget.Global);
      log(`setup: using ffmpeg ${r.version} at ${r.ffmpeg}`);
      return true;
    }
    return (
      answer === OFFERED_DOWNLOAD &&
      !!build &&
      (await this.confirmDownload(build)) &&
      !!(await this.downloadManaged(build, hold))
    );
  }
}
