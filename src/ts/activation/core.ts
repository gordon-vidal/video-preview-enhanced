import * as fs from 'node:fs';
import * as os from 'node:os';
import type * as vs from 'vscode';
import { createAssociations, type Associations } from '../associations';
import * as decide from '../decide';
import { createFrameLink, type FrameLink } from '../framelink';
import { HostContext, MachineStore } from '../host-context';
import { effectiveRemoteName } from '../link-sim';
import { machineId, nodeMachineIdSources } from '../machine-id';
import { createSettings, type PageTarget, type Settings, type SettingsConfig } from '../settings';
import { linkApi, type Vscode } from '../vscode/api';
import type { DebugSwitches } from './debug-switches';
import type { LazyModules } from './lazy-modules';
import { parseFragment } from './media-js';

export const EXT_ID = 'gordon-vidal.video-preview-enhanced'; // must match publisher.name in package.json

/** What every part of one activation shares: the API, the extension's state, its log, settings and host facts. */
export interface Core {
  readonly vscode: Vscode;
  readonly context: vs.ExtensionContext;
  readonly modules: LazyModules;
  readonly switches: DebugSwitches;
  readonly state: vs.Memento;
  readonly out: vs.OutputChannel;
  readonly storageDir: string;
  readonly extensionDir: string;
  readonly settings: Settings;
  readonly links: FrameLink;
  readonly associations: Associations;
  log(msg: string): void;
  config(): SettingsConfig;
  host(): HostContext;
  records(): MachineStore;
  /** Policy view (a simulated link can make a local window act remote); real paths use host().remoteName. */
  remoteName(): string | undefined;
}

export interface CoreInput {
  readonly vscode: Vscode;
  readonly context: vs.ExtensionContext;
  readonly modules: LazyModules;
  readonly switches: DebugSwitches;
  readonly pages: Iterable<PageTarget>;
  readonly nativeTransport: () => string;
}

export function createCore({ vscode, context, modules, switches, pages, nativeTransport }: CoreInput): Core {
  const out = vscode.window.createOutputChannel('Video Preview Enhanced');
  const state = context.globalState;
  const logFile = switches.logFile;
  const log = (msg: string): void => {
    out.appendLine(msg);
    if (logFile) fs.appendFile(logFile, `${new Date().toISOString()} ${msg}\n`, () => {});
  };
  let machineIdRead: { readonly id: string | undefined } | null = null;
  const thisMachineId = (): string | undefined => (machineIdRead ??= { id: machineId(nodeMachineIdSources()) }).id;
  let hostContext: HostContext | null = null;
  const host = (): HostContext => {
    const facts = {
      remoteName: vscode.env.remoteName,
      policyRemoteName: effectiveRemoteName(vscode),
      platform: process.platform,
      arch: process.arch,
      hostname: os.hostname(),
      machineId: thisMachineId(),
    };
    if (!hostContext || !hostContext.describes(facts)) hostContext = new HostContext(facts);
    return hostContext;
  };
  const settings = createSettings({
    vscode,
    getState: () => state,
    log,
    transcodePolicy: modules.transcodePolicy,
    pages,
  });
  const config = (): SettingsConfig => settings.config();
  const links = createFrameLink({
    vscode: linkApi(vscode),
    config,
    decide,
    nativeTransport,
    probe: modules.probe,
    urlsource: modules.urlsource,
    parseFragment,
  });
  return {
    vscode,
    context,
    modules,
    switches,
    state,
    out,
    log,
    settings,
    links,
    config,
    host,
    storageDir: context.globalStorageUri.fsPath,
    extensionDir: context.extensionUri.fsPath,
    associations: createAssociations({ vscode, getState: () => state, log }),
    records: () => new MachineStore(state, host),
    remoteName: () => host().policyRemoteName,
  };
}
