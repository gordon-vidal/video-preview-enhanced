import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEBUG_COMMANDS, createDebugCommands } from '../../src/ts/debug-cmd';
import type {
  DebugChannel, DebugChannelOptions, DebugClip, DebugCommandDeps, DebugContext, DebugMemento, DebugUri, DebugViewer, PickEntry,
} from '../../src/ts/debug-cmd';

const sleeps = vi.hoisted(() => ({ pending: [] as Array<() => void> }));
vi.mock('node:timers/promises', () => ({
  setTimeout: (_ms: number, _value: unknown, options?: { signal?: AbortSignal }) => new Promise<void>((resolve, reject) => {
    if (options?.signal?.aborted) { reject(new Error('The operation was aborted')); return; }
    options?.signal?.addEventListener('abort', () => reject(new Error('The operation was aborted')), { once: true });
    sleeps.pending.push(resolve);
  }),
}));

const GLOBAL = Symbol('global target');
const fileUri = (path: string): DebugUri => ({ kind: 'file', path });
const parsedUri = (value: string): DebugUri => ({ kind: 'parsed', value });

class FakeMemento implements DebugMemento {
  readonly values: Map<string, unknown>;
  constructor(entries: Array<[string, unknown]> = []) { this.values = new Map(entries); }
  keys(): readonly string[] { return [...this.values.keys()]; }
  async update(key: string, value: unknown): Promise<void> { if (value === undefined) this.values.delete(key); else this.values.set(key, value); }
}

interface FakeViewer extends DebugViewer { readonly posted: Array<Readonly<Record<string, unknown>>> }

function makeViewer(init: {
  title?: string; clips?: DebugClip[]; disposed?: boolean; framePort?: unknown; webviewOrigin?: string;
  decoders?: Map<unknown, unknown>; addUri?: DebugViewer['addUri'];
} = {}): FakeViewer {
  const posted: Array<Readonly<Record<string, unknown>>> = [];
  return {
    posted,
    disposed: init.disposed ?? false,
    session: { title: init.title ?? 'clip.mp4', clips: init.clips ?? [{ id: 1, uri: fileUri('/v/clip.mp4'), kind: 'file' }] },
    framePort: init.framePort,
    webviewOrigin: init.webviewOrigin,
    benchChannels: init.framePort ? new Set<DebugChannel>() : undefined,
    post: (message) => { posted.push(message); },
    addUri: init.addUri ?? (async () => undefined),
    debugState: () => ({ title: init.title ?? 'clip.mp4' }),
    decoderOf: (id) => init.decoders?.get(id),
  };
}

class FakeChannel implements DebugChannel {
  static readonly made: FakeChannel[] = [];
  connected = false;
  buffered = 0;
  readonly frames: number[] = [];
  ended = 0;
  closed = 0;
  drain: (() => void) | undefined;
  constructor(readonly options: DebugChannelOptions) { FakeChannel.made.push(this); }
  urls() { return { http: 'http://127.0.0.1:1/f/x', ws: 'ws://127.0.0.1:1/f/x' }; }
  sendFrame(_kind: number, t: number): void { this.frames.push(t); }
  sendEnd(): void { this.ended++; }
  onDrain(callback: () => void): void { this.drain = callback; }
  close(): void { this.closed++; }
}

class FakeRemoteStream {
  proc: { signals: string[]; kill(signal: string): void } | null = { signals: [], kill(signal: string) { this.signals.push(signal); } };
}

interface Harness {
  readonly logs: string[];
  readonly executed: Array<{ command: string; args: unknown[] }>;
  readonly context: DebugContext;
  readonly globalState: FakeMemento;
  readonly workspaceState: FakeMemento;
  readonly settings: Map<string, unknown>;
  readonly settingWrites: Array<{ key: string; value: unknown; target: unknown }>;
  readonly hooks: Array<((items: PickEntry[]) => Promise<unknown>) | null>;
  readonly counters: { resetTools: number; resetLink: number; resetOffers: number };
  readonly compareFiles: Array<DebugUri[] | undefined>;
  readonly opened: Array<{ url: string; where: string }>;
  readonly links: DebugUri[];
  readonly fsCalls: string[];
  readonly clipboard: { text: string };
  readonly send: (...lines: unknown[]) => void;
  readonly commands: ReturnType<typeof createDebugCommands>;
  readonly rejecting: Set<string>;
  readonly tabGroups: Array<{ tabs: Array<{ label: string; isActive: boolean; input?: unknown }> }>;
  readonly editor: { text: string | undefined };
  readonly replaced: Array<{ viewer: DebugViewer; index: number; uri: DebugUri }>;
  readonly file: { readError: Error | null };
}

function harness(options: { logFile?: string; withoutOptional?: boolean; viewers?: FakeViewer[]; withoutWorkspaceState?: boolean } = {}): Harness {
  const logs: string[] = [];
  const executed: Harness['executed'] = [];
  const settings = new Map<string, unknown>();
  const settingWrites: Harness['settingWrites'] = [];
  const hooks: Harness['hooks'] = [];
  const counters = { resetTools: 0, resetLink: 0, resetOffers: 0 };
  const compareFiles: Harness['compareFiles'] = [];
  const opened: Harness['opened'] = [];
  const links: DebugUri[] = [];
  const fsCalls: string[] = [];
  const clipboard = { text: 'private clipboard fixture' };
  const rejecting = new Set<string>();
  const tabGroups: Harness['tabGroups'] = [];
  const editor: Harness['editor'] = { text: undefined };
  const replaced: Harness['replaced'] = [];
  const file: Harness['file'] = { readError: null };
  let text = '';
  let listener: (() => void) | undefined;
  const logFile = options.logFile ?? '/tmp/vpe.log';
  const globalState = new FakeMemento([['g', 1]]);
  const workspaceState = new FakeMemento([['w', 1]]);
  const context: DebugContext = options.withoutWorkspaceState
    ? { globalState, subscriptions: [] }
    : { globalState, workspaceState, subscriptions: [] };

  const deps: DebugCommandDeps = {
    vscode: {
      Uri: { file: fileUri, parse: parsedUri },
      ConfigurationTarget: { Global: GLOBAL },
      commands: {
        executeCommand: async (command, ...args) => {
          executed.push({ command, args });
          if (rejecting.has(command)) throw new Error(`${command} refused`);
          return undefined;
        },
      },
      workspace: {
        getConfiguration: () => ({
          inspect: (key) => (settings.has(key) ? { globalValue: settings.get(key) } : {}),
          update: async (key, value, target) => {
            settingWrites.push({ key, value, target });
            if (value === undefined) settings.delete(key); else settings.set(key, value);
          },
        }),
      },
      env: { clipboard: { readText: async () => clipboard.text, writeText: async (value) => { clipboard.text = value; } } },
      window: {
        tabGroups: { all: tabGroups },
        get activeTextEditor() { return editor.text === undefined ? undefined : { document: { getText: () => editor.text ?? '' } }; },
      },
    },
    fs: {
      watchFile: (path, _options, l) => { fsCalls.push(`watch ${path}`); listener = l; },
      unwatchFile: (path) => { fsCalls.push(`unwatch ${path}`); },
      readFile: (_path, _encoding, callback) => { if (file.readError) callback(file.readError, ''); else callback(null, text); },
      writeFileSync: (path, data) => { fsCalls.push(`write ${path} ${JSON.stringify(data)}`); text = data; },
    },
    log: (message) => { logs.push(message); },
    logFile,
    viewers: options.viewers ?? [],
    frameserver: { Channel: FakeChannel },
    remotestream: { RemoteStream: FakeRemoteStream },
    setPickHook: (hook) => { hooks.push(hook); },
    openUrl: async (_context, url, where) => { opened.push({ url, where }); if (url === 'bad') throw new Error('open failed'); },
    openLink: async (uri) => { links.push(uri); },
    resetTools: () => { counters.resetTools++; },
    setCompareFiles: (list) => { compareFiles.push(list); },
    ...(options.withoutOptional ? {} : {
      popupShown: () => 2,
      onboardingDecisions: () => 3,
      onboardingPending: () => true,
      resetOffers: () => { counters.resetOffers++; },
      resetLinkSimulator: () => { counters.resetLink++; },
      linkStats: () => ({ sent: 9 }),
      replaceClip: async (viewer, index, uri) => { replaced.push({ viewer, index, uri }); return true; },
    }),
  };
  const commands = createDebugCommands(deps);
  commands.install(context);
  const send = (...lines: unknown[]): void => {
    text += `${lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n')}\n`;
    listener?.();
  };
  return {
    logs, executed, context, globalState, workspaceState, settings, settingWrites, hooks, counters, compareFiles, opened, links, fsCalls,
    clipboard, send, commands, rejecting, tabGroups, editor, replaced, file,
  };
}

const flush = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

afterEach(() => { sleeps.pending.length = 0; FakeChannel.made.length = 0; });

describe('install', () => {
  it('watches nothing without a log file', () => {
    const h = harness({ logFile: '' });
    expect(h.fsCalls).toEqual([]);
    expect(h.context.subscriptions).toEqual([]);
  });

  it('watches the .cmd file next to the log and unwatches on dispose', () => {
    const h = harness({ logFile: '/tmp/run.log' });
    expect(h.fsCalls).toEqual(['watch /tmp/run.log.cmd']);
    expect(h.context.subscriptions).toHaveLength(1);
    h.context.subscriptions[0]?.dispose();
    expect(h.fsCalls).toEqual(['watch /tmp/run.log.cmd', 'unwatch /tmp/run.log.cmd']);
  });

  it('runs each line once, even when the file grows', () => {
    const viewer = makeViewer();
    const h = harness({ viewers: [viewer] });
    h.send({ a: 1 });
    h.send({ a: 2 });
    h.send({ a: 3 });
    expect(viewer.posted.map((m) => m.a)).toEqual([1, 2, 3]);
  });

  it('skips blank lines and trims the rest', () => {
    const viewer = makeViewer();
    const h = harness({ viewers: [viewer] });
    h.send('', '   ', `  ${JSON.stringify({ a: 1 })}  `);
    expect(viewer.posted).toEqual([{ a: 1, type: 'debug' }]);
  });

  it('logs a line that is not JSON and carries on with the next', () => {
    const viewer = makeViewer();
    const h = harness({ viewers: [viewer] });
    h.send('{not json', { a: 1 });
    expect(h.logs).toEqual(['bad debug command: {not json']);
    expect(viewer.posted).toEqual([{ a: 1, type: 'debug' }]);
  });

  it('logs a line that is JSON but not an object', () => {
    const viewer = makeViewer();
    const h = harness({ viewers: [viewer] });
    h.send('5', 'null', '[1]', '"text"');
    expect(h.logs).toEqual(['bad debug command: 5', 'bad debug command: null', 'bad debug command: [1]', 'bad debug command: "text"']);
    expect(viewer.posted).toEqual([]);
  });

  it('does nothing when the file cannot be read, and runs the lines on the next change', () => {
    const viewer = makeViewer();
    const h = harness({ viewers: [viewer] });
    h.file.readError = new Error('EBUSY');
    h.send({ a: 1 });
    expect(viewer.posted).toEqual([]);
    expect(h.logs).toEqual([]);
    h.file.readError = null;
    h.send({ a: 2 });
    expect(viewer.posted.map((m) => m.a)).toEqual([1, 2]);
  });
});

describe('command allowlist', () => {
  it('lists only commands that open files or close editors', () => {
    for (const command of DEBUG_COMMANDS) expect(command).toMatch(/^(videoPreviewEnhanced|workbench|notifications)\./);
    expect(DEBUG_COMMANDS.has('videoPreviewEnhanced.makeDefault')).toBe(false);
    expect(DEBUG_COMMANDS.has('videoPreviewEnhanced.setupFfmpeg')).toBe(false);
    expect(DEBUG_COMMANDS.has('workbench.action.openSettings')).toBe(false);
  });

  it('runs an allowlisted command, with a file URI for arg', () => {
    const h = harness();
    h.send({ command: 'videoPreviewEnhanced.openWith', arg: '/v/a.mkv' }, { command: 'workbench.action.closeActiveEditor' });
    expect(h.executed).toEqual([
      { command: 'videoPreviewEnhanced.openWith', args: [fileUri('/v/a.mkv')] },
      { command: 'workbench.action.closeActiveEditor', args: [undefined] },
    ]);
  });

  it('refuses a command off the list and logs it', () => {
    const h = harness();
    h.send({ command: 'videoPreviewEnhanced.makeDefault' }, { command: 'workbench.action.openSettings' }, { command: 42 });
    expect(h.executed).toEqual([]);
    expect(h.logs).toEqual([
      'debug command not allowed: videoPreviewEnhanced.makeDefault',
      'debug command not allowed: workbench.action.openSettings',
      'debug command not allowed: 42',
    ]);
  });

  it('refuses a non-string arg for an allowed command as a bad line', () => {
    const h = harness();
    h.send({ command: 'videoPreviewEnhanced.openWith', arg: 5 });
    expect(h.executed).toEqual([]);
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]).toMatch(/^bad debug command: /);
  });

  it('empties the command file and reloads the window on resetAndReload', () => {
    const h = harness();
    h.send({ resetAndReload: true });
    expect(h.fsCalls).toContain('write /tmp/vpe.log.cmd ""');
    expect(h.executed).toEqual([{ command: 'workbench.action.reloadWindow', args: [] }]);
  });
});

describe('messages to the viewers', () => {
  it('posts an unknown line to every live viewer as type debug, with type last', () => {
    const a = makeViewer({ title: 'a.mp4' });
    const b = makeViewer({ title: 'b.mp4' });
    const dead = makeViewer({ title: 'c.mp4', disposed: true });
    const h = harness({ viewers: [a, b, dead] });
    h.send({ action: 'report', type: 'seek' });
    expect(a.posted).toEqual([{ action: 'report', type: 'debug' }]);
    expect(b.posted).toEqual([{ action: 'report', type: 'debug' }]);
    expect(dead.posted).toEqual([]);
    expect(Object.keys(a.posted[0] ?? {}).pop()).toBe('type');
  });

  it('narrows to viewers whose title contains name', () => {
    const a = makeViewer({ title: 'Alpha.mp4' });
    const b = makeViewer({ title: 'Beta.mp4' });
    const h = harness({ viewers: [a, b] });
    h.send({ action: 'x', name: 'Beta' });
    expect(a.posted).toEqual([]);
    expect(b.posted).toHaveLength(1);
  });

  it('posts compare lines only to viewers holding two or more clips', () => {
    const one = makeViewer();
    const two = makeViewer({ clips: [{ id: 1 }, { id: 2 }] });
    const h = harness({ viewers: [one, two] });
    h.send({ compare: 'mode', mode: 'grid' });
    expect(one.posted).toEqual([]);
    expect(two.posted).toEqual([{ compare: 'mode', mode: 'grid', type: 'debug' }]);
  });
});

describe('opening', () => {
  it('opens a URL where asked and defaults to the active group', async () => {
    const h = harness();
    h.send({ openUrl: 'https://example.com/a.mp4' }, { openUrl: 'u2', where: 'side' }, { openUrl: 'u3', where: 'window' }, { openUrl: 'u4', where: 'elsewhere' });
    await flush();
    expect(h.opened).toEqual([
      { url: 'https://example.com/a.mp4', where: 'active' },
      { url: 'u2', where: 'side' },
      { url: 'u3', where: 'window' },
      { url: 'u4', where: 'active' },
    ]);
  });

  it('logs a failed open without throwing', async () => {
    const h = harness();
    h.send({ openUrl: 'bad' });
    await flush();
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]).toMatch(/^debug openUrl: Error: open failed/);
  });

  it('opens a vscode:// link through the link handler', async () => {
    const h = harness();
    h.send({ openLink: 'vscode://publisher.ext/open?file=a' });
    await flush();
    expect(h.links).toEqual([parsedUri('vscode://publisher.ext/open?file=a')]);
  });

  it('opens a file as a preview without taking focus by default', async () => {
    const h = harness();
    h.send({ id: 'f1', openFile: '/v/a.mp4' }, { id: 'f2', openFile: '/v/b.mp4', preview: false, preserveFocus: false });
    await flush();
    expect(h.executed).toEqual([
      { command: 'vscode.open', args: [fileUri('/v/a.mp4'), { preview: true, preserveFocus: true }] },
      { command: 'vscode.open', args: [fileUri('/v/b.mp4'), { preview: false, preserveFocus: false }] },
    ]);
    expect(h.logs).toEqual(['debug done f1 openFile', 'debug done f2 openFile']);
  });

  it('logs a failed file open', async () => {
    const h = harness();
    h.rejecting.add('vscode.open');
    h.send({ openFile: '/v/a.mp4' });
    await flush();
    expect(h.logs).toEqual(['debug openFile failed: vscode.open refused']);
  });

  it('opens a burst of files with one view type, defaulting to the player', async () => {
    const h = harness();
    h.send({ openWithBurst: ['/v/a.mp4', '/v/b.mp4'] }, { openWithBurst: ['/v/c.mp4'], viewType: 'custom.viewer' });
    await flush();
    expect(h.executed.map((e) => [e.command, e.args[1]])).toEqual([
      ['vscode.openWith', 'videoPreviewEnhanced.player'],
      ['vscode.openWith', 'videoPreviewEnhanced.player'],
      ['vscode.openWith', 'custom.viewer'],
    ]);
    expect(h.executed[0]?.args[2]).toEqual({ preview: false, preserveFocus: true });
  });

  it('logs a burst open that fails', async () => {
    const h = harness();
    h.rejecting.add('vscode.openWith');
    h.send({ openWithBurst: ['/v/a.mp4'] });
    await flush();
    expect(h.logs).toEqual(['debug openWithBurst failed: vscode.openWith refused']);
  });
});

describe('compare', () => {
  it('starts a compare from a list of files', () => {
    const h = harness();
    h.send({ compareFiles: ['/v/a.mp4', '/v/b.mp4'] });
    expect(h.executed).toEqual([{ command: 'videoPreviewEnhanced.compare', args: [fileUri('/v/a.mp4'), [fileUri('/v/a.mp4'), fileUri('/v/b.mp4')]] }]);
  });

  it('runs startCompare and addToCompare with the first file and, for several, the list', async () => {
    const h = harness();
    h.send({ id: 's1', startCompare: ['/v/a.mp4'] }, { id: 's2', addToCompare: ['/v/a.mp4', '/v/b.mp4'] });
    await flush();
    expect(h.executed).toEqual([
      { command: 'videoPreviewEnhanced.startCompare', args: [fileUri('/v/a.mp4'), undefined] },
      { command: 'videoPreviewEnhanced.addToCompare', args: [fileUri('/v/a.mp4'), [fileUri('/v/a.mp4'), fileUri('/v/b.mp4')]] },
    ]);
    expect(h.logs).toEqual(['debug done s1 startCompare', 'debug done s2 addToCompare']);
  });

  it('logs a failed startCompare', async () => {
    const h = harness();
    h.rejecting.add('videoPreviewEnhanced.startCompare');
    h.send({ startCompare: ['/v/a.mp4'] });
    await flush();
    expect(h.logs).toEqual(['debug startCompare failed: videoPreviewEnhanced.startCompare refused']);
  });

  it('treats a compare list that is not a list as a bad line', () => {
    const h = harness();
    h.send({ compareFiles: '/v/a.mp4' });
    expect(h.executed).toEqual([]);
    expect(h.logs[0]).toMatch(/^bad debug command: /);
  });

  it('installs a picker hook that answers the item whose label matches, once', async () => {
    const h = harness();
    h.send({ pickCompare: 'second' });
    const hook = h.hooks[0];
    expect(hook).toBeTypeOf('function');
    const items: PickEntry[] = [{ label: 'first.mp4', uri: 'u1' }, { label: 'second.mp4', uri: 'u2' }, { label: 'second (browse)' }];
    await expect(hook?.(items)).resolves.toBe(items[1]);
    expect(h.hooks[1]).toBeNull();
    expect(h.logs).toEqual(['debug comparepick ["first.mp4","second.mp4","second (browse)"]']);
  });

  it('answers undefined when no item matches', async () => {
    const h = harness();
    h.send({ pickCompare: 'nope' });
    await expect(h.hooks[0]?.([{ label: 'a', uri: 'u' }])).resolves.toBeUndefined();
  });

  it('adds files to every comparing viewer, duplicates allowed', async () => {
    const calls: Array<{ uri: DebugUri; allowDuplicate: boolean }> = [];
    const comparing = makeViewer({ clips: [{ id: 1 }, { id: 2 }], addUri: async (uri, o) => { calls.push({ uri, allowDuplicate: o.allowDuplicate }); } });
    const single = makeViewer({ addUri: async () => { throw new Error('must not be called'); } });
    const h = harness({ viewers: [comparing, single] });
    h.send({ compareAdd: ['/v/a.mp4', '/v/b.mp4'] });
    await flush();
    expect(calls).toEqual([{ uri: fileUri('/v/a.mp4'), allowDuplicate: true }, { uri: fileUri('/v/b.mp4'), allowDuplicate: true }]);
  });

  it('logs an addUri failure', async () => {
    const comparing = makeViewer({ clips: [{ id: 1 }, { id: 2 }], addUri: async () => { throw new Error('too many'); } });
    const h = harness({ viewers: [comparing] });
    h.send({ compareAdd: ['/v/a.mp4'] });
    await flush();
    expect(h.logs).toEqual(['debug compareAdd failed: too many']);
  });

  it('replaces a clip in every comparing viewer', async () => {
    const comparing = makeViewer({ clips: [{ id: 1 }, { id: 2 }] });
    const single = makeViewer();
    const h = harness({ viewers: [comparing, single] });
    h.send({ compareReplace: { index: '1', file: '/v/new.mp4' } });
    await flush();
    expect(h.replaced).toEqual([{ viewer: comparing, index: 1, uri: fileUri('/v/new.mp4') }]);
  });

  it('does nothing for compareReplace when the host gave no replaceClip', async () => {
    const comparing = makeViewer({ clips: [{ id: 1 }, { id: 2 }] });
    const h = harness({ viewers: [comparing], withoutOptional: true });
    h.send({ compareReplace: { index: 0, file: '/v/new.mp4' } });
    await flush();
    expect(h.logs).toEqual([]);
    expect(h.replaced).toEqual([]);
  });

  it('compares with the first file-kind clip of the named viewer and remembers the picks', async () => {
    const viewer = makeViewer({ title: 'A.mp4', clips: [{ id: 1, kind: 'url', uri: fileUri('/skip') }, { id: 2, kind: 'file', uri: fileUri('/v/a.mp4') }] });
    const h = harness({ viewers: [viewer] });
    h.send({ compareWith: ['/v/b.mp4'], name: 'A', t: '2.5' });
    await flush();
    expect(h.compareFiles).toEqual([[fileUri('/v/b.mp4')]]);
    expect(h.executed).toEqual([{ command: 'videoPreviewEnhanced.compareWith', args: [fileUri('/v/a.mp4'), { t: 2.5 }] }]);
  });

  it('does nothing for compareWith when no viewer has a file clip', async () => {
    const viewer = makeViewer({ clips: [{ id: 1, kind: 'url', uri: fileUri('/x') }, { id: 2 }] });
    const h = harness({ viewers: [viewer] });
    h.send({ compareWith: ['/v/b.mp4'] });
    await flush();
    expect(h.compareFiles).toEqual([]);
    expect(h.executed).toEqual([]);
  });

  it('logs a failed compareWith and defaults t to 0', async () => {
    const h = harness({ viewers: [makeViewer()] });
    h.rejecting.add('videoPreviewEnhanced.compareWith');
    h.send({ compareWith: ['/v/b.mp4'], t: 'nope' });
    await flush();
    expect(h.executed[0]?.args[1]).toEqual({ t: 0 });
    expect(h.logs).toEqual(['debug compareWith failed: videoPreviewEnhanced.compareWith refused']);
  });

  it('hands subtitle picks to the viewers whose title contains name', () => {
    const a = makeViewer({ title: 'Alpha.mp4' });
    const b = makeViewer({ title: 'Beta.mp4' });
    const h = harness({ viewers: [a, b] });
    h.send({ pickSubtitles: ['/v/a.srt'], name: 'Alpha' });
    expect(a.testPickSubtitles).toEqual([fileUri('/v/a.srt')]);
    expect(b.testPickSubtitles).toBeUndefined();
    expect(h.logs).toEqual(['debug subtitles picker ready']);
  });

  it('gives subtitle picks to no viewer when no name is given', () => {
    const a = makeViewer({ title: 'Alpha.mp4' });
    const h = harness({ viewers: [a] });
    h.send({ pickSubtitles: ['/v/a.srt'] });
    expect(a.testPickSubtitles).toBeUndefined();
  });
});

describe('settings and environment', () => {
  it('writes settings at the user level and clears one set to null', async () => {
    const h = harness();
    h.settings.set('b', 'old');
    h.send({ id: 3, settings: { a: 1, b: null } });
    await flush();
    expect(h.settingWrites).toEqual([{ key: 'a', value: 1, target: GLOBAL }, { key: 'b', value: undefined, target: GLOBAL }]);
    expect(h.logs).toEqual(['debug done 3 settings']);
  });

  it('sets and removes environment variables and resets the tool locator', () => {
    vi.stubEnv('VPE_TEST_SET', 'old');
    vi.stubEnv('VPE_TEST_GONE', 'here');
    const h = harness();
    h.send({ id: 4, env: { VPE_TEST_SET: 5, VPE_TEST_GONE: null } });
    expect(process.env.VPE_TEST_SET).toBe('5');
    expect(process.env.VPE_TEST_GONE).toBeUndefined();
    expect(h.counters).toEqual({ resetTools: 1, resetLink: 0, resetOffers: 0 });
    expect(h.logs).toEqual(['debug done 4 env']);
  });

  it('resets the link simulator when VPE_SIMULATE_LINK is among the variables', () => {
    vi.stubEnv('VPE_SIMULATE_LINK', '');
    const h = harness();
    h.send({ id: 5, env: { VPE_SIMULATE_LINK: 'slow' } });
    expect(h.counters.resetLink).toBe(1);
  });

  it('copes with a host that has no link simulator', () => {
    vi.stubEnv('VPE_SIMULATE_LINK', '');
    const h = harness({ withoutOptional: true });
    h.send({ id: 5, env: { VPE_SIMULATE_LINK: 'slow' } });
    expect(h.logs).toEqual(['debug done 5 env']);
  });

  it('refuses an env or settings value that is not an object as a bad line', () => {
    const h = harness();
    h.send({ env: 'x' }, { settings: 'y' });
    expect(h.logs.map((l) => l.slice(0, 17))).toEqual(['bad debug command', 'bad debug command']);
  });
});

describe('resetState', () => {
  it('clears only the global state for a plain reset', async () => {
    const h = harness();
    h.settings.set('files.associations', { x: 1 });
    h.send({ id: 7, resetState: true });
    await flush();
    expect(h.globalState.keys()).toEqual([]);
    expect(h.workspaceState.keys()).toEqual(['w']);
    expect(h.settings.has('files.associations')).toBe(true);
    expect(h.counters.resetOffers).toBe(0);
    expect(h.logs).toEqual(['debug done 7 resetState']);
  });

  it('clears both stores, the offers and the named settings for a full reset', async () => {
    const h = harness();
    h.settings.set('files.associations', { x: 1 });
    h.settings.set('unrelated', true);
    h.send({ id: 8, resetState: { full: true, settingsKeys: ['files.associations', 'never.set'] } });
    await flush();
    expect(h.globalState.keys()).toEqual([]);
    expect(h.workspaceState.keys()).toEqual([]);
    expect(h.settings.has('files.associations')).toBe(false);
    expect(h.settings.get('unrelated')).toBe(true);
    expect(h.settingWrites).toEqual([{ key: 'files.associations', value: undefined, target: GLOBAL }]);
    expect(h.counters.resetOffers).toBe(1);
    expect(h.executed).toEqual([]);
  });

  it('closes the editors and clears notifications when asked', async () => {
    const h = harness();
    h.send({ id: 9, resetState: { full: true, closeEditors: true } });
    await flush();
    expect(h.executed.map((e) => e.command)).toEqual(['workbench.action.closeAllEditors', 'notifications.clearAll']);
  });

  it('restores a snapshotted clipboard on a full reset', async () => {
    const h = harness();
    h.send({ clipboard: 'snapshot', id: 'c1' });
    await flush();
    expect(h.clipboard.text).toBe('');
    h.send({ id: 10, resetState: { full: true } });
    await flush();
    expect(h.clipboard.text).toBe('private clipboard fixture');
  });

  it('ignores a settingsKeys list on a reset that is not full', async () => {
    const h = harness();
    h.settings.set('k', 1);
    h.send({ id: 11, resetState: { settingsKeys: ['k'] } });
    await flush();
    expect(h.settings.has('k')).toBe(true);
  });

  it('logs the failure when a step throws', async () => {
    const h = harness();
    h.rejecting.add('workbench.action.closeAllEditors');
    h.send({ id: 12, resetState: { full: true, closeEditors: true } });
    await flush();
    expect(h.logs).toEqual(['debug done 12 resetState failed: workbench.action.closeAllEditors refused']);
  });

  it('resets the global state of a host that has no workspace state', async () => {
    const h = harness({ withoutWorkspaceState: true });
    h.send({ id: 13, resetState: { full: true } });
    await flush();
    expect(h.globalState.keys()).toEqual([]);
    expect(h.logs).toEqual(['debug done 13 resetState']);
  });
});

describe('clipboard', () => {
  it('snapshots, verifies a vscode:// link carrying the expected file, and restores', async () => {
    const h = harness();
    h.send({ id: 'a', clipboard: 'snapshot' });
    await flush();
    expect(h.logs.at(-1)).toBe('debug clipboard {"id":"a","matched":true}');
    expect(h.clipboard.text).toBe('');
    h.send({ id: 'b', clipboard: 'verify', expected: 'sample clip.mp4' });
    await flush();
    expect(h.logs.at(-1)).toBe('debug clipboard {"id":"b","matched":false}');
    h.clipboard.text = `vscode://pub.ext/open?file=${encodeURIComponent('sample clip.mp4')}`;
    h.send({ id: 'c', clipboard: 'verify', expected: 'sample clip.mp4' });
    await flush();
    expect(h.logs.at(-1)).toBe('debug clipboard {"id":"c","matched":true}');
    h.send({ id: 'd', clipboard: 'restore' });
    await flush();
    expect(h.logs.at(-1)).toBe('debug clipboard {"id":"d","matched":true}');
    expect(h.clipboard.text).toBe('private clipboard fixture');
  });

  it('rejects a verify without a snapshot and an unknown check, without leaking clipboard text', async () => {
    const h = harness();
    h.send({ id: 'e', clipboard: 'verify', expected: 'x' }, { id: 'f', clipboard: 'bogus' });
    await flush();
    expect(h.logs).toEqual([
      'debug clipboard {"id":"e","error":"clipboard operation failed"}',
      'debug clipboard {"id":"f","error":"clipboard operation failed"}',
    ]);
    expect(h.logs.join('\n')).not.toContain('private clipboard fixture');
  });

  it('does not match a clipboard that is not a vscode:// link', async () => {
    const h = harness();
    h.send({ id: 'a', clipboard: 'snapshot' });
    await flush();
    h.clipboard.text = 'https://x/?file=sample.mp4';
    h.send({ id: 'b', clipboard: 'verify', expected: 'sample.mp4' });
    await flush();
    expect(h.logs.at(-1)).toBe('debug clipboard {"id":"b","matched":false}');
  });
});

describe('tabs and host state', () => {
  it('logs the tab labels, activity and view types, an empty one for a plain editor', () => {
    const h = harness();
    h.tabGroups.push(
      { tabs: [{ label: 'a.mp4', isActive: true, input: { viewType: 'mainThreadWebview-videoPreviewEnhanced.player' } }, { label: 'notes.md', isActive: false, input: {} }] },
      { tabs: [] },
    );
    h.send({ tabs: true });
    expect(h.logs).toEqual(['tabs [[{"label":"a.mp4","active":true,"viewType":"mainThreadWebview-videoPreviewEnhanced.player"},{"label":"notes.md","active":false,"viewType":""}],[]]']);
  });

  it('logs the flat tab list for action tabs, without the view type', () => {
    const h = harness();
    h.tabGroups.push({ tabs: [{ label: 'a', isActive: true }] }, { tabs: [{ label: 'b', isActive: false }] });
    h.send({ action: 'tabs' });
    expect(h.logs).toEqual(['debug tabs: [{"label":"a","active":true},{"label":"b","active":false}]']);
  });

  it('reports the host state: tabs, pid, onboarding, link stats and the viewers', () => {
    const h = harness({ viewers: [makeViewer({ title: 'a.mp4' }), makeViewer({ title: 'b.mp4' })] });
    h.tabGroups.push({ tabs: [
      { label: 'a.mp4', isActive: true, input: { viewType: 'videoPreviewEnhanced.player' } },
      { label: 'x', isActive: false, input: { viewType: 'other.viewer' } },
      { label: 'y', isActive: false },
    ] });
    h.send({ id: 'hs', hostState: true, name: 'a.mp' });
    const state = JSON.parse((h.logs[0] ?? '').slice('debug host '.length)) as Record<string, unknown>;
    expect(state).toMatchObject({
      id: 'hs', hostPid: process.pid, popupShown: 2, onboardingDecisions: 3, onboardingPending: true,
      restoredTabs: ['a.mp4'], link: { sent: 9 }, viewers: [{ title: 'a.mp4' }],
    });
    expect(state.tabs).toEqual([
      { label: 'a.mp4', active: true, viewType: 'videoPreviewEnhanced.player' },
      { label: 'x', active: false, viewType: 'other.viewer' },
      { label: 'y', active: false },
    ]);
  });

  it('falls back to zeros and null for a host without the optional probes', () => {
    const h = harness({ withoutOptional: true });
    h.send({ id: 'hs', hostState: true });
    expect(JSON.parse((h.logs[0] ?? '').slice('debug host '.length))).toMatchObject({
      popupShown: 0, onboardingDecisions: 0, onboardingPending: false, link: null, viewers: [], tabs: [], restoredTabs: [],
    });
  });
});

describe('bench', () => {
  it('posts a start message and count frames of the given size to each named viewer', () => {
    const a = makeViewer({ title: 'a.mp4' });
    const b = makeViewer({ title: 'b.mp4' });
    const h = harness({ viewers: [a, b] });
    h.send({ bench: true, name: 'a.mp4', count: 3, size: 4 });
    expect(a.posted.map((m) => m.type)).toEqual(['benchStart', 'bench', 'bench', 'bench']);
    expect(a.posted[0]).toEqual({ type: 'benchStart', count: 3, size: 4 });
    expect(a.posted[3]).toMatchObject({ type: 'bench', i: 2 });
    expect((a.posted[3]?.data as Uint8Array).byteLength).toBe(4);
    expect(b.posted).toEqual([]);
  });

  it('defaults to 60 frames of 1080p RGBA', () => {
    const a = makeViewer();
    const h = harness({ viewers: [a] });
    h.send({ bench: true });
    expect(a.posted).toHaveLength(61);
    expect(a.posted[0]).toEqual({ type: 'benchStart', count: 60, size: 3110400 });
  });

  it('ignores benchFs unless the mode is http or ws', () => {
    const a = makeViewer({ framePort: 1, webviewOrigin: 'vscode-webview://abc' });
    const h = harness({ viewers: [a] });
    h.send({ benchFs: 'tcp' }, { benchFs: true });
    h.commands.benchFrameServer({ benchFs: 'udp' });
    expect(FakeChannel.made).toEqual([]);
    expect(a.posted).toEqual([]);
  });

  it('skips a viewer without a frame port, an origin or bench channels', () => {
    const noPort = makeViewer({ webviewOrigin: 'vscode-webview://abc' });
    const noOrigin = makeViewer({ framePort: 1 });
    const h = harness({ viewers: [noPort, noOrigin] });
    h.send({ benchFs: 'ws' });
    expect(FakeChannel.made).toEqual([]);
  });

  it('opens a channel for the viewer, tells its page the URL and streams the frames then the end', () => {
    const a = makeViewer({ framePort: 1, webviewOrigin: 'vscode-webview://abc' });
    const h = harness({ viewers: [a] });
    h.send({ benchFs: 'ws', count: 3, size: 8 });
    const channel = FakeChannel.made[0] as FakeChannel;
    expect(channel.options).toMatchObject({ origin: 'vscode-webview://abc', expiresIn: 60000 });
    expect(a.benchChannels?.has(channel)).toBe(true);
    expect(a.posted).toEqual([{ type: 'benchFs', mode: 'ws', url: 'ws://127.0.0.1:1/f/x', count: 3, size: 8 }]);
    channel.connected = true;
    channel.options.onConnect();
    expect(channel.frames).toEqual([0, 1 / 30, 2 / 30]);
    expect(channel.ended).toBe(1);
    channel.options.onLost();
    expect(channel.closed).toBe(1);
    channel.options.onClose();
    expect(a.benchChannels?.size).toBe(0);
  });

  it('uses the http URL for mode http', () => {
    const a = makeViewer({ framePort: 1, webviewOrigin: 'vscode-webview://abc' });
    const h = harness({ viewers: [a] });
    h.send({ benchFs: 'http' });
    expect(a.posted[0]).toMatchObject({ mode: 'http', url: 'http://127.0.0.1:1/f/x', count: 60, size: 3110400 });
  });

  it('pauses while the socket is backed up and resumes on drain', () => {
    const a = makeViewer({ framePort: 1, webviewOrigin: 'vscode-webview://abc' });
    const h = harness({ viewers: [a] });
    h.send({ benchFs: 'ws', count: 4, size: 10 });
    const channel = FakeChannel.made[0] as FakeChannel;
    channel.connected = true;
    channel.buffered = 100;
    channel.options.onConnect();
    expect(channel.frames).toHaveLength(1);
    expect(channel.ended).toBe(0);
    channel.buffered = 0;
    channel.drain?.();
    expect(channel.frames).toHaveLength(4);
    expect(channel.ended).toBe(1);
  });

  it('stops sending when the connection drops', () => {
    const a = makeViewer({ framePort: 1, webviewOrigin: 'vscode-webview://abc' });
    const h = harness({ viewers: [a] });
    h.send({ benchFs: 'ws', count: 4, size: 10 });
    const channel = FakeChannel.made[0] as FakeChannel;
    channel.connected = false;
    channel.options.onConnect();
    expect(channel.frames).toEqual([]);
    expect(channel.ended).toBe(0);
  });
});

describe('remoteStreamKill', () => {
  it('kills the process of every remote-stream decoder of the named viewers', () => {
    const remote = new FakeRemoteStream();
    const local = { proc: { kill: vi.fn() } };
    const other = new FakeRemoteStream();
    const viewer = makeViewer({ title: 'a.mp4', clips: [{ id: 1 }, { id: 2 }, { id: 3 }], decoders: new Map<unknown, unknown>([[1, remote], [2, local]]) });
    const otherViewer = makeViewer({ title: 'b.mp4', clips: [{ id: 1 }], decoders: new Map<unknown, unknown>([[1, other]]) });
    const h = harness({ viewers: [viewer, otherViewer] });
    h.send({ action: 'remoteStreamKill', name: 'a.mp4' });
    expect(remote.proc?.signals).toEqual(['SIGKILL']);
    expect(local.proc.kill).not.toHaveBeenCalled();
    expect(other.proc?.signals).toEqual([]);
  });

  it('copes with a remote stream that has no process', () => {
    const stream = new FakeRemoteStream();
    stream.proc = null;
    const viewer = makeViewer({ decoders: new Map<unknown, unknown>([[1, stream]]) });
    const h = harness({ viewers: [viewer] });
    h.send({ action: 'remoteStreamKill' });
    expect(h.logs).toEqual([]);
  });
});

describe('defaultKeybindings', () => {
  const file = [
    '[{ "key": "ctrl+shift+v", "command": "markdown.showPreview", "when": "editorLangId == \'markdown\'" },',
    '{ "key": "space", "command": "videoPreviewEnhanced.toggle" },',
    '{ "key": "ctrl+k ctrl+s", "command": "workbench.action.openGlobalKeybindings", "when": "a \\"quoted\\" b" },',
    '{ "key": "alt+x", "command": "other" }]',
  ].join('\n');

  it('opens the default keybindings, reads the requested keys, logs them and closes the editor', async () => {
    const h = harness();
    h.editor.text = file;
    h.send({ id: 'kb', action: 'defaultKeybindings', keys: ['SPACE', 'ctrl+k'] });
    await vi.waitFor(() => { expect(sleeps.pending).toHaveLength(1); });
    sleeps.pending.shift()?.();
    await vi.waitFor(() => { expect(h.logs).toHaveLength(1); });
    const report = JSON.parse((h.logs[0] ?? '').slice('debug keybindings '.length)) as { id: string; size: number; found: unknown[] };
    expect(report.id).toBe('kb');
    expect(report.size).toBe(file.length);
    expect(report.found).toEqual([
      { key: 'space', command: 'videoPreviewEnhanced.toggle', when: '' },
      { key: 'ctrl+k ctrl+s', command: 'workbench.action.openGlobalKeybindings', when: 'a \\"quoted\\" b' },
    ]);
    expect(h.executed.map((e) => e.command)).toEqual(['workbench.action.openDefaultKeybindingsFile', 'workbench.action.closeActiveEditor']);
  });

  it('reports an empty list when no editor is open', async () => {
    const h = harness();
    h.send({ id: 'kb2', action: 'defaultKeybindings' });
    await vi.waitFor(() => { expect(sleeps.pending).toHaveLength(1); });
    sleeps.pending.shift()?.();
    await vi.waitFor(() => { expect(h.logs).toHaveLength(1); });
    expect(h.logs[0]).toBe('debug keybindings {"id":"kb2","size":0,"found":[]}');
  });

  it('logs the failure when the keybindings file cannot be opened', async () => {
    const h = harness();
    h.rejecting.add('workbench.action.openDefaultKeybindingsFile');
    h.send({ action: 'defaultKeybindings' });
    await vi.waitFor(() => { expect(h.logs).toHaveLength(1); });
    expect(h.logs[0]).toBe('debug keybindings failed: workbench.action.openDefaultKeybindingsFile refused');
  });

  it('gives up waiting when the extension is disposed mid-command', async () => {
    const h = harness();
    h.send({ action: 'defaultKeybindings' });
    await vi.waitFor(() => { expect(sleeps.pending).toHaveLength(1); });
    h.context.subscriptions[0]?.dispose();
    await vi.waitFor(() => { expect(h.logs).toHaveLength(1); });
    expect(h.logs[0]).toBe('debug keybindings failed: The operation was aborted');
    expect(h.executed.map((e) => e.command)).toEqual(['workbench.action.openDefaultKeybindingsFile']);
  });
});
