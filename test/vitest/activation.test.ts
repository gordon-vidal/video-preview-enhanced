import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type * as vs from 'vscode';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as agentInstructions from '../../src/ts/agent-instructions';
import * as clipExport from '../../src/ts/clipexport';
import { getPickHook, setPickHook } from '../../src/ts/comparepick';
import * as exclusiveWrite from '../../src/ts/exclusivewrite';
import * as gpuSessions from '../../src/ts/gpu-session-arbiter';
import * as localff from '../../src/ts/localff';
import * as probe from '../../src/ts/probe';
import * as proxy from '../../src/ts/proxy';
import * as rangecmd from '../../src/ts/rangecmd';
import * as remoteff from '../../src/ts/remoteff';
import * as remotestream from '../../src/ts/remotestream';
import * as setup from '../../src/ts/setup';
import * as setupList from '../../src/ts/setup-list';
import * as transcodeArgs from '../../src/ts/transcode_args';
import * as transcodePolicy from '../../src/ts/transcode_policy';
import * as transcodeProbe from '../../src/ts/transcode_probe';
import * as urlsource from '../../src/ts/urlsource';
import * as walkthrough from '../../src/ts/walkthrough';
import { activateExtension, type Activation } from '../../src/ts/activation/compose';
import { readLoadTimeEnv } from '../../src/ts/activation/debug-switches';
import { lazy, type LazyModules } from '../../src/ts/activation/lazy-modules';
import type { Vscode } from '../../src/ts/vscode/api';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(import.meta.url);
const pkg = require('../../package.json') as { contributes: { commands: Array<{ command: string }> } };

interface MockOutput {
  readonly lines: string[];
  show(): void;
}
interface MockVscode {
  readonly Uri: { file(p: string): vs.Uri; from(c: { scheme: string; path: string }): vs.Uri };
  readonly window: { createOutputChannel(name: string): MockOutput };
  readonly _commands: Record<string, (...args: unknown[]) => unknown>;
  readonly _providers: Record<string, vs.CustomReadonlyEditorProvider>;
  uriHandler?: vs.UriHandler;
}
const { makeVscode } = require('../host/mock_vscode.js') as {
  makeVscode(settings: Record<string, unknown>): MockVscode;
};

const REAL: LazyModules = {
  setup,
  setupList,
  remotestream,
  transcodePolicy,
  transcodeProbe,
  transcodeArgs,
  probe,
  localff,
  remoteff,
  walkthrough,
  agentInstructions,
  proxy,
  rangecmd,
  exclusiveWrite,
  clipExport,
  urlsource,
  gpuSessions,
};

/** The real modules behind lazy proxies that note which ones activation actually reads. */
function trackedModules(): { modules: LazyModules; loaded: Set<string> } {
  const loaded = new Set<string>();
  const entries = Object.entries(REAL).map(([name, mod]) => [
    name,
    lazy(() => {
      loaded.add(name);
      return mod as object;
    }),
  ]);
  return { modules: Object.fromEntries(entries) as unknown as LazyModules, loaded };
}

interface Started {
  readonly api: MockVscode;
  readonly activation: Activation;
  readonly context: vs.ExtensionContext;
  readonly loaded: Set<string>;
  readonly outputs: MockOutput[];
  stop(): Promise<void>;
}

const running: Started[] = [];

function start(): Started {
  const api = makeVscode({
    'videoPreviewEnhanced.decoder': 'builtin',
    'workbench.welcomePage.walkthroughs.openOnInstall': false,
  });
  const outputs: MockOutput[] = [];
  const makeOutput = api.window.createOutputChannel.bind(api.window);
  api.window.createOutputChannel = (name: string) => {
    const o = makeOutput(name);
    outputs.push(o);
    return o;
  };
  const state = new Map<string, unknown>();
  const subscriptions: Array<{ dispose(): unknown }> = [];
  const context = {
    subscriptions,
    extensionUri: api.Uri.file(ROOT),
    extension: { id: 'gordon-vidal.video-preview-enhanced', packageJSON: pkg },
    globalStorageUri: api.Uri.file(path.join(os.tmpdir(), 'vpe_vitest_activation')),
    globalState: {
      get: (k: string) => state.get(k),
      update: async (k: string, v: unknown) => {
        state.set(k, v);
      },
      keys: () => [...state.keys()],
    },
  } as unknown as vs.ExtensionContext;
  const { modules, loaded } = trackedModules();
  const activation = activateExtension({
    vscode: api as unknown as Vscode,
    context,
    modules,
    env: readLoadTimeEnv({}, Date.now()),
  });
  const started: Started = {
    api,
    activation,
    context,
    loaded,
    outputs,
    async stop() {
      for (const s of subscriptions.splice(0)) s.dispose();
      await activation.deactivate();
    },
  };
  running.push(started);
  return started;
}

afterEach(async () => {
  for (const s of running.splice(0)) await s.stop();
});

const contributed = (): string[] => pkg.contributes.commands.map((c) => c.command);

describe('activation', () => {
  it('registers every contributed command, both custom editors and the link handler', () => {
    const { api } = start();
    for (const id of contributed()) expect(api._commands[id], id).toBeTypeOf('function');
    expect(Object.keys(api._providers).sort()).toEqual([
      'videoPreviewEnhanced.player',
      'videoPreviewEnhanced.playerOptional',
    ]);
    expect(api.uriHandler).toBeDefined();
  });

  it('loads setup, probe and urlsource only when used', () => {
    const { loaded } = start();
    for (const name of [
      'setup',
      'setupList',
      'probe',
      'urlsource',
      'remotestream',
      'localff',
      'remoteff',
      'proxy',
      'clipExport',
      'rangecmd',
    ]) {
      expect(loaded.has(name), `${name} loaded at activation`).toBe(false);
    }
  });

  it('activate -> dispose -> activate with another API shares nothing', async () => {
    const first = start();
    const firstOut = first.outputs[0];
    setPickHook(async () => undefined);
    await first.stop();
    running.splice(running.indexOf(first), 1);
    expect(Object.keys(first.api._commands)).toEqual([]);

    const second = start();
    for (const id of contributed()) expect(second.api._commands[id], id).toBeTypeOf('function');
    expect(second.activation.viewers).not.toBe(first.activation.viewers);
    expect(second.activation.core).not.toBe(first.activation.core);
    expect(second.activation.viewers.list()).toEqual([]);

    expect(getPickHook()).toBeNull();

    const before = firstOut?.lines.length;
    second.activation.core.log('second activation only');
    expect(firstOut?.lines.length).toBe(before);
    expect(second.outputs[0]?.lines).toContain('second activation only');
  });

  it("showLog shows this activation's output channel", async () => {
    const { api, outputs } = start();
    let shown = 0;
    const out = outputs[0];
    if (out)
      out.show = () => {
        shown++;
      };
    await api._commands['videoPreviewEnhanced.showLog']?.();
    expect(shown).toBe(1);
  });

  it('commands read their arguments through the schemas: a malformed argument runs nothing', async () => {
    const { api } = start();
    const executed = (): unknown[][] => (api as unknown as { executed?: unknown[][] }).executed ?? [];
    const run = async (id: string, ...args: unknown[]): Promise<void> => {
      await api._commands[id]?.(...args);
    };

    await run('videoPreviewEnhanced.openWith', 'file:///clip.mp4');
    await run('videoPreviewEnhanced.openWith', { scheme: 'file', path: '/clip.mp4' });
    await run('videoPreviewEnhanced.setupNext', '../not-a-step');
    await run('videoPreviewEnhanced.setupNext', { id: 'ffmpeg' });
    expect(executed()).toEqual([]);

    const clip = api.Uri.file(path.join(ROOT, 'clip.mp4'));
    await run('videoPreviewEnhanced.openWith', clip);
    expect(executed().some(([id, target]) => id === 'vscode.openWith' && target === clip)).toBe(true);
    await run('videoPreviewEnhanced.setupNext', 'open');
    expect(executed().some(([id]) => id === 'setContext')).toBe(true);
  });

  it("the custom editor closes a virtual file's tab and tracks no viewer for it", async () => {
    const { api, activation } = start();
    let disposed = false;
    const panel = {
      title: '',
      active: true,
      visible: true,
      viewColumn: 1,
      webview: {
        options: {},
        html: '',
        cspSource: '',
        asWebviewUri: (u: unknown) => u,
        postMessage: async () => true,
        onDidReceiveMessage: () => ({ dispose() {} }),
      },
      onDidDispose: () => ({ dispose() {} }),
      onDidChangeViewState: () => ({ dispose() {} }),
      reveal() {},
      dispose() {
        disposed = true;
      },
    } as unknown as vs.WebviewPanel;
    const uri = api.Uri.from({ scheme: 'git', path: '/repo/clip.mp4' });
    const provider = api._providers['videoPreviewEnhanced.player'];
    await provider?.resolveCustomEditor({ uri, dispose() {} }, panel, {} as vs.CancellationToken);
    await vi.waitFor(() => expect(disposed).toBe(true));
    expect(activation.viewers.list()).toEqual([]);
    expect(activation.viewers.hasPanel(panel)).toBe(false);
  });
});
