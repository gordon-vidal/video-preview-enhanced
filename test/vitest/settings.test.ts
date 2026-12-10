import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PREFS, createSettings, frameCacheMBOf, sanitizePlaybackPrefs } from '../../src/ts/settings';
import type {
  ConfigurationInspect,
  Memento,
  PageTarget,
  PlaybackPrefs,
  Settings,
  SettingsConfig,
  SettingsVscode,
  WorkspaceConfiguration,
} from '../../src/ts/settings';
import { resolutionOf, resolveSetting } from '../../src/ts/transcode_policy';

const FB = 'videoPreviewEnhanced.settingFallback';
const PB = 'videoPreviewEnhanced.playbackPrefs';
const GLOBAL = 1;
const WORKSPACE = 2;
const DEFAULTS: PlaybackPrefs = {
  volume: 1,
  rate: 1,
  timeMode: 0,
  stepSize: null,
  muted: false,
  subSize: 100,
  subBg: 'outline',
};

class FakeConfig implements WorkspaceConfiguration {
  readonly written: Array<[string, unknown, unknown]> = [];
  failWrites: Error | null = null;

  constructor(
    readonly values: Record<string, unknown> = {},
    readonly inspected: Record<string, ConfigurationInspect> = {},
  ) {}

  get<T>(section: string): T | undefined;
  get<T>(section: string, defaultValue: T): T;
  get(section: string, defaultValue?: unknown): unknown {
    return section in this.values ? this.values[section] : defaultValue;
  }

  inspect(section: string): ConfigurationInspect | undefined {
    return this.inspected[section] ?? (section in this.values ? { globalValue: this.values[section] } : {});
  }

  update(section: string, value: unknown, target?: unknown): Promise<void> {
    if (this.failWrites) return Promise.reject(this.failWrites);
    this.written.push([section, value, target]);
    return Promise.resolve();
  }
}

class FakeMemento implements Memento {
  readonly store = new Map<string, unknown>();
  failReads: Error | null = null;

  get<T>(key: string): T | undefined;
  get(key: string): unknown {
    if (this.failReads) throw this.failReads;
    return this.store.get(key);
  }

  update(key: string, value: unknown): Promise<void> {
    if (value === undefined) this.store.delete(key);
    else this.store.set(key, value);
    return Promise.resolve();
  }
}

class FakePage implements PageTarget {
  readonly posts: unknown[] = [];
  post(msg: unknown): void {
    this.posts.push(msg);
  }
}

interface Rig {
  readonly s: Settings;
  readonly cfg: FakeConfig;
  readonly state: FakeMemento;
  readonly logs: string[];
  readonly pages: Set<FakePage>;
}

function rig(
  values: Record<string, unknown> = {},
  inspected: Record<string, ConfigurationInspect> = {},
  { noState = false } = {},
): Rig {
  const cfg = new FakeConfig(values, inspected);
  const state = new FakeMemento();
  const logs: string[] = [];
  const pages = new Set<FakePage>();
  const vscode: SettingsVscode = {
    ConfigurationTarget: { Global: GLOBAL, Workspace: WORKSPACE },
    workspace: {
      getConfiguration: (section) => {
        expect(section).toBe('videoPreviewEnhanced');
        return cfg;
      },
    },
  };
  const s = createSettings({
    vscode,
    getState: () => (noState ? undefined : state),
    log: (m) => logs.push(m),
    transcodePolicy: { resolveSetting, resolutionOf },
    pages,
  });
  return { s, cfg, state, logs, pages };
}

const postsOf = (page: FakePage) => page.posts as Array<{ type: string; prefs: Record<string, unknown> }>;

describe('sanitizePlaybackPrefs', () => {
  it('fills defaults for anything that is not an object', () => {
    for (const raw of [undefined, null, 'junk', 7, true]) expect(sanitizePlaybackPrefs(raw)).toEqual(DEFAULTS);
  });

  it('rounds volume and rate to two decimals inside their ranges', () => {
    expect(sanitizePlaybackPrefs({ volume: 0.456, rate: 2.555 })).toMatchObject({ volume: 0.46, rate: 2.56 });
    expect(sanitizePlaybackPrefs({ volume: '0.5', rate: '0.25' })).toMatchObject({ volume: 0.5, rate: 0.25 });
    expect(sanitizePlaybackPrefs({ volume: 0, rate: 4 })).toMatchObject({ volume: 0, rate: 4 });
  });

  it('keeps the base for out-of-range or unreadable values', () => {
    const base: PlaybackPrefs = {
      volume: 0.5,
      rate: 1.5,
      timeMode: 1,
      stepSize: 10,
      muted: true,
      subSize: 120,
      subBg: 'box',
    };
    expect(
      sanitizePlaybackPrefs(
        { volume: 2, rate: 9, timeMode: 7, stepSize: 'x', muted: 'yes', subSize: 300, subBg: 'none' },
        base,
      ),
    ).toEqual(base);
    expect(sanitizePlaybackPrefs({ volume: -0.1, rate: 0.2, timeMode: NaN, subSize: 40 }, base)).toEqual(base);
    expect(sanitizePlaybackPrefs({ volume: NaN, rate: Infinity }, base)).toMatchObject({ volume: 0.5, rate: 1.5 });
  });

  it('takes time modes 0-2 and the known step sizes, null meaning the stepButtons setting', () => {
    for (const timeMode of [0, 1, 2]) expect(sanitizePlaybackPrefs({ timeMode }).timeMode).toBe(timeMode);
    expect(sanitizePlaybackPrefs({ timeMode: '2' }).timeMode).toBe(2);
    for (const stepSize of ['frame', 'frames5', 1, 5, 10, null])
      expect(sanitizePlaybackPrefs({ stepSize }).stepSize).toBe(stepSize);
    expect(sanitizePlaybackPrefs({ stepSize: '5' }).stepSize).toBeNull();
    expect(sanitizePlaybackPrefs({ stepSize: null }, { ...DEFAULTS, stepSize: 5 }).stepSize).toBeNull();
    expect(sanitizePlaybackPrefs({}, { ...DEFAULTS, stepSize: 5 }).stepSize).toBe(5);
  });

  it('reads subtitle size in steps of 10 between 50 and 250, and the two backgrounds', () => {
    expect(sanitizePlaybackPrefs({ subSize: 134 }).subSize).toBe(130);
    expect(sanitizePlaybackPrefs({ subSize: '250' }).subSize).toBe(250);
    expect(sanitizePlaybackPrefs({ subSize: 50 }).subSize).toBe(50);
    expect(sanitizePlaybackPrefs({ subSize: null }).subSize).toBe(100);
    expect(sanitizePlaybackPrefs({ subSize: 251 }).subSize).toBe(100);
    expect(sanitizePlaybackPrefs({ subBg: 'box' }).subBg).toBe('box');
    expect(sanitizePlaybackPrefs({ subBg: 'BOX' }).subBg).toBe('outline');
  });

  it('accepts an older base without muted or subtitle fields', () => {
    const old = { volume: 0.7, rate: 1, timeMode: 0, stepSize: null };
    expect(sanitizePlaybackPrefs({}, old)).toEqual({ ...old, muted: false, subSize: 100, subBg: 'outline' });
    expect(sanitizePlaybackPrefs({ muted: true }, old).muted).toBe(true);
  });
});

describe('frameCacheMBOf', () => {
  const GB = 1e9;
  it.each([
    ['auto', 32 * GB, 'auto'],
    [512, 32 * GB, 512],
    ['768', 32 * GB, 768],
    [' 900 ', 32 * GB, 900],
    [10, 32 * GB, 64],
    [99999, 64 * GB, 4096],
    [8000, 16 * GB, 4000],
    [3000, 4 * GB, 1000],
    [100, 0.1 * GB, 25],
    [10, 0.2 * GB, 50],
    [300.6, undefined, 301],
    [300.6, 0, 301],
    [0, 32 * GB, 'auto'],
    [-5, 32 * GB, 'auto'],
    ['', 32 * GB, 'auto'],
    ['  ', 32 * GB, 'auto'],
    ['x', 32 * GB, 'auto'],
    [NaN, 32 * GB, 'auto'],
    [Infinity, 32 * GB, 'auto'],
    [null, 32 * GB, 'auto'],
    [{}, 32 * GB, 'auto'],
    [true, 32 * GB, 'auto'],
  ] as Array<[unknown, number | undefined, number | 'auto']>)('%j on %d bytes is %j', (v, mem, want) => {
    expect(frameCacheMBOf(v, mem)).toBe(want);
  });

  it('never goes below 1 MB on a machine with almost no memory', () => {
    expect(frameCacheMBOf(64, 1e6)).toBe(1);
  });
});

describe('PREFS', () => {
  it('lists the playback preferences with their package.json values and defaults', () => {
    expect(Object.keys(PREFS)).toEqual([
      'autoplay',
      'jump.arrow',
      'jump.shift',
      'jump.ctrl',
      'jump.wheel',
      'jump.wheelShift',
      'stepButtons',
    ]);
    expect(PREFS['jump.arrow']).toEqual({ values: ['frame', 1, 5, 10, 30], dflt: 5 });
    expect(PREFS.stepButtons).toEqual({ values: ['frame', 'jump'], dflt: 'frame' });
    expect(PREFS.autoplay.dflt).toBe(true);
  });
});

describe('prefTarget', () => {
  it('writes back to the workspace when the workspace sets it, else globally', () => {
    const t = rig({}, { 'jump.arrow': { workspaceValue: 10 }, 'jump.ctrl': { workspaceFolderValue: 1 } });
    expect(t.s.prefTarget('jump.arrow')).toBe(WORKSPACE);
    expect(t.s.prefTarget('jump.shift')).toBe(GLOBAL);
    expect(t.s.prefTarget('jump.ctrl')).toBe(GLOBAL);
  });

  it('treats a missing inspection as global', () => {
    const t = rig();
    t.cfg.inspect = () => undefined;
    expect(t.s.prefTarget('autoplay')).toBe(GLOBAL);
  });
});

describe('settingOr', () => {
  it('uses the globalState fallback only while no scope sets the setting', () => {
    const t = rig();
    t.state.store.set(FB, { whenSlow: 'skip' });
    const unset = new FakeConfig();
    expect(t.s.settingOr(unset, 'whenSlow', 'every')).toBe('skip');
    for (const scope of ['globalValue', 'workspaceValue', 'workspaceFolderValue']) {
      const set = new FakeConfig({ whenSlow: 'every' }, { whenSlow: { [scope]: 'every' } });
      expect(t.s.settingOr(set, 'whenSlow', 'all')).toBe('every');
    }
    expect(t.s.settingOr(unset, 'sequenceFps', 30)).toBe(30);
  });

  it('reads the setting without globalState or a fallback record', () => {
    const t = rig({}, {}, { noState: true });
    expect(t.s.settingOr(new FakeConfig({ autoplay: false }), 'autoplay', true)).toBe(false);
    const u = rig();
    u.state.store.set(FB, null);
    expect(u.s.settingOr(new FakeConfig(), 'autoplay', true)).toBe(true);
  });
});

describe('config', () => {
  it('has the documented defaults', () => {
    const c = rig().s.config();
    expect(c).toMatchObject({
      autoplay: true,
      onEnd: 'off',
      railLayout: 'dock',
      sequenceFps: 30,
      decoder: 'auto',
      whenSlow: 'every',
      fastWhenBehind: false,
      ffmpegPath: '',
      nativeMaxHeight: 1080,
      nativeMaxAuto: true,
      sizeFramesToView: true,
      gpuDecoding: true,
      remoteStream: 'auto',
      transcode: 'auto',
      transcodeMaxBitrate: 0,
      transcodeSplitBitrate: true,
      liveTranscodeCacheMB: 64,
      frameCacheMB: 'auto',
      gpuEncoderSessions: 8,
      transcodeResolution: 0,
      hdrOutput: 'auto',
      pictureSize: 'fit',
    });
    expect(c.jumps).toEqual({
      autoplay: true,
      'jump.arrow': 5,
      'jump.shift': 1,
      'jump.ctrl': 'frame',
      'jump.wheel': 'frame',
      'jump.wheelShift': 1,
      stepButtons: 'frame',
    });
  });

  it('reads and clamps what the user set', () => {
    const c = rig({
      nativeMaxHeight: 720,
      pictureSize: 'fill',
      hdrOutput: 'off',
      transcodeMaxBitrate: '7.5',
      'jump.ctrl': 30,
      'folderRail.layout': 'overlay',
      sizeFramesToView: false,
      gpuEncoderSessions: 200,
      transcodeResolution: 1440,
      frameCacheMB: 128,
      liveTranscodeCacheMB: 99999,
    }).s.config();
    expect(c).toMatchObject({
      nativeMaxHeight: 720,
      nativeMaxAuto: false,
      pictureSize: 'fill',
      hdrOutput: 'off',
      transcodeMaxBitrate: 7.5,
      railLayout: 'overlay',
      sizeFramesToView: false,
      gpuEncoderSessions: 64,
      transcodeResolution: 1440,
      liveTranscodeCacheMB: 2048,
    });
    expect(c.jumps['jump.ctrl']).toBe(30);
    expect(c.frameCacheMB === 128 || c.frameCacheMB === 64).toBe(true);
  });

  it('falls back on unknown or broken values', () => {
    const c = rig({
      nativeMaxHeight: -1,
      pictureSize: 'bogus',
      hdrOutput: 'on',
      transcodeMaxBitrate: -3,
      'folderRail.layout': 'float',
      sizeFramesToView: 0,
      gpuEncoderSessions: 0,
      transcodeResolution: 999,
      liveTranscodeCacheMB: 'x',
    }).s.config();
    expect(c).toMatchObject({
      nativeMaxHeight: 1080,
      nativeMaxAuto: true,
      pictureSize: 'fit',
      hdrOutput: 'auto',
      transcodeMaxBitrate: 0,
      railLayout: 'dock',
      sizeFramesToView: true,
      gpuEncoderSessions: 8,
      transcodeResolution: 0,
      liveTranscodeCacheMB: 64,
    });
    for (const [v, want] of [
      [0, 0],
      [256.4, 256],
      [-5, 0],
    ] as const) {
      expect(rig({ liveTranscodeCacheMB: v }).s.config().liveTranscodeCacheMB).toBe(want);
    }
  });

  it('resolves onEnd from the explicit onEnd, then the older loop setting', () => {
    expect(rig({}, { onEnd: { globalValue: 'next' } }).s.config().onEnd).toBe('next');
    expect(rig({}, { onEnd: { globalValue: 'next', workspaceValue: 'loop' } }).s.config().onEnd).toBe('loop');
    expect(rig({}, { loop: { globalValue: true } }).s.config().onEnd).toBe('loop');
    expect(rig({}, { loop: { globalValue: false } }).s.config().onEnd).toBe('off');
    expect(rig({}, { onEnd: { globalValue: 'bogus' }, loop: { globalValue: true } }).s.config().onEnd).toBe('loop');
  });

  it('takes Live transcode from an explicit transcode, then an explicit remoteStream, else auto', () => {
    expect(rig({ remoteStream: 'on' }).s.config().transcode).toBe('always');
    expect(rig({ remoteStream: 'off' }).s.config().transcode).toBe('off');
    expect(rig({ remoteStream: 'on', transcode: 'off' }).s.config().transcode).toBe('off');
    expect(rig({ transcode: 'ask' }).s.config().transcode).toBe('auto');
    expect(rig({ transcode: 'always' }).s.config().transcode).toBe('always');
    const viaInspect = rig({}, { remoteStream: { workspaceValue: 'auto' }, transcode: {} });
    viaInspect.cfg.values.remoteStream = 'auto';
    expect(viaInspect.s.config().transcode).toBe('auto');
    const fallback = rig({ remoteStream: 'on' });
    fallback.state.store.set(FB, { transcode: 'auto' });
    expect(fallback.s.config().transcode).toBe('auto');
  });

  it('applies globalState fallbacks to the settings that have one', () => {
    const t = rig();
    t.state.store.set(FB, {
      autoplay: false,
      whenSlow: 'skip',
      'jump.arrow': 30,
      transcodeMaxBitrate: 5,
      gpuEncoderSessions: 2,
    });
    expect(t.s.config()).toMatchObject({
      autoplay: false,
      whenSlow: 'skip',
      transcodeMaxBitrate: 5,
      gpuEncoderSessions: 2,
    });
    expect(t.s.config().jumps['jump.arrow']).toBe(30);
  });
});

describe('prefsOf', () => {
  it('sends valid jumps, defaults for invalid ones, and the remembered playback prefs', () => {
    const t = rig({ 'jump.arrow': 7, 'jump.shift': 10, stepButtons: 'jump', autoplay: false });
    t.state.store.set(PB, { volume: 0.3, rate: 2, timeMode: 1, stepSize: 5, muted: true });
    const prefs = t.s.prefsOf(t.s.config());
    expect(prefs.jump).toEqual({ arrow: 5, shift: 10, ctrl: 'frame', wheel: 'frame', wheelShift: 1 });
    expect(prefs).toMatchObject({
      stepButtons: 'jump',
      autoplay: false,
      onEnd: 'off',
      pictureSize: 'fit',
      transcode: 'auto',
      transcodeResolution: 0,
      volume: 0.3,
      rate: 2,
      timeMode: 1,
      stepSize: 5,
      subSize: 100,
      subBg: 'outline',
      muted: true,
    });
  });

  it('leaves muted out after the first prefs', () => {
    const t = rig();
    t.state.store.set(PB, { muted: true });
    expect('muted' in t.s.prefsOf(t.s.config(), false)).toBe(false);
    expect(t.s.prefsOf(t.s.config(), true).muted).toBe(true);
  });

  it('sends a resolution that is no number as Auto (0)', () => {
    const t = rig();
    expect(t.s.prefsOf({ ...t.s.config(), transcodeResolution: NaN }).transcodeResolution).toBe(0);
  });
});

describe('rememberPlaybackPrefs', () => {
  it('stores changes and tells the other pages about shared ones', async () => {
    const t = rig();
    const from = new FakePage();
    const other = new FakePage();
    t.pages.add(from).add(other);
    await t.s.rememberPlaybackPrefs({ volume: 0.4 }, from);
    expect(t.state.store.get(PB)).toEqual({ ...DEFAULTS, volume: 0.4 });
    expect(from.posts).toEqual([]);
    expect(postsOf(other)).toEqual([
      {
        type: 'playbackPrefs',
        prefs: { volume: 0.4, rate: 1, timeMode: 0, stepSize: null, subSize: 100, subBg: 'outline' },
      },
    ]);
  });

  it('stores muted without telling anyone, and skips what did not change', async () => {
    const t = rig();
    const page = new FakePage();
    t.pages.add(page);
    await t.s.rememberPlaybackPrefs({ muted: true });
    expect(t.state.store.get(PB)).toMatchObject({ muted: true });
    expect(page.posts).toEqual([]);
    expect(t.s.rememberPlaybackPrefs({ muted: true })).toBeUndefined();
    expect(t.s.rememberPlaybackPrefs({ volume: 7 })).toBeUndefined();
  });

  it('merges over what was stored', async () => {
    const t = rig();
    t.state.store.set(PB, { volume: 0.2, rate: 1.5, muted: true });
    await t.s.rememberPlaybackPrefs({ rate: 2 });
    expect(t.state.store.get(PB)).toEqual({ ...DEFAULTS, volume: 0.2, rate: 2, muted: true });
  });

  it('does nothing without globalState or a message object', () => {
    expect(rig({}, {}, { noState: true }).s.rememberPlaybackPrefs({ volume: 0.5 })).toBeUndefined();
    const t = rig();
    for (const m of [null, undefined, 'x', 3]) expect(t.s.rememberPlaybackPrefs(m)).toBeUndefined();
    expect(t.state.store.has(PB)).toBe(false);
  });
});

describe('setSetting', () => {
  it('writes the setting and clears a stale fallback', async () => {
    const t = rig();
    t.state.store.set(FB, { whenSlow: 'skip', other: 1 });
    expect(await t.s.setSetting('whenSlow', 'every', GLOBAL)).toBe(true);
    expect(t.cfg.written).toEqual([['whenSlow', 'every', GLOBAL]]);
    expect(t.state.store.get(FB)).toEqual({ other: 1 });
    expect(t.logs).toEqual([]);
  });

  it('keeps a refused write in globalState and tells every page for prefs and transcode settings', async () => {
    const t = rig();
    t.cfg.failWrites = new Error('not a registered configuration');
    const a = new FakePage();
    const b = new FakePage();
    t.pages.add(a).add(b);
    expect(await t.s.setSetting('transcode', 'off', GLOBAL)).toBe(false);
    expect(t.state.store.get(FB)).toEqual({ transcode: 'off' });
    expect(t.logs[0]).toBe('setting transcode: write failed, kept in globalState: not a registered configuration');
    for (const p of [a, b]) {
      expect(postsOf(p)[0]?.type).toBe('prefs');
      expect(postsOf(p)[0]?.prefs.transcode).toBe('off');
      expect('muted' in (postsOf(p)[0]?.prefs ?? {})).toBe(false);
    }
    await t.s.setSetting('ffmpegPath', 'x', GLOBAL);
    expect(a.posts).toHaveLength(1);
    expect(t.state.store.get(FB)).toEqual({ transcode: 'off', ffmpegPath: 'x' });
    await t.s.setSetting('jump.arrow', 10, GLOBAL);
    expect(a.posts).toHaveLength(2);
    expect((postsOf(a)[1]?.prefs.jump as Record<string, unknown>).arrow).toBe(10);
  });

  it('logs a refused write by what was thrown when it is no Error', async () => {
    const t = rig();
    t.cfg.update = () => Promise.reject('plain text');
    expect(await t.s.setSetting('decoder', 'builtin')).toBe(false);
    expect(t.logs[0]).toBe('setting decoder: write failed, kept in globalState: plain text');
  });

  it('logs, never throws, when the fallback bookkeeping fails', async () => {
    const t = rig();
    t.state.failReads = new Error('boom');
    expect(await t.s.setSetting('whenSlow', 'skip', GLOBAL)).toBe(true);
    expect(t.logs).toEqual(['setting whenSlow: fallback save failed: boom']);
    const none = rig({}, {}, { noState: true });
    expect(await none.s.setSetting('whenSlow', 'skip')).toBe(true);
    expect(none.logs[0]).toMatch(/^setting whenSlow: fallback save failed: /);
  });
});

interface ManifestSection {
  readonly properties: Readonly<Record<string, { readonly default?: unknown }>>;
}

describe('settings defaults contract', () => {
  const SECTION = 'videoPreviewEnhanced.';
  const manifest = JSON.parse(readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8')) as {
    contributes: { configuration: ManifestSection | readonly ManifestSection[] };
  };
  const sections = ([] as ManifestSection[]).concat(
    manifest.contributes.configuration as ManifestSection | ManifestSection[],
  );
  const defaults = new Map(
    sections.flatMap(({ properties }) => Object.entries(properties).map(([key, spec]) => [key, spec.default] as const)),
  );
  const vscodeOver = (config: WorkspaceConfiguration): SettingsVscode => ({
    ConfigurationTarget: { Global: GLOBAL, Workspace: WORKSPACE },
    workspace: { getConfiguration: () => config },
  });
  const configOf = (config: WorkspaceConfiguration): SettingsConfig =>
    createSettings({
      vscode: vscodeOver(config),
      getState: () => undefined,
      log: () => undefined,
      pages: [],
      transcodePolicy: { resolveSetting, resolutionOf },
    }).config();

  const withManifestDefaults: WorkspaceConfiguration = {
    get: ((key: string, dflt?: unknown) =>
      defaults.has(SECTION + key) ? defaults.get(SECTION + key) : dflt) as WorkspaceConfiguration['get'],
    inspect: (key) => (defaults.has(SECTION + key) ? { globalValue: undefined } : undefined),
    update: () => Promise.resolve(),
  };
  const withoutAnything: WorkspaceConfiguration = {
    get: ((_key: string, dflt?: unknown) => dflt) as WorkspaceConfiguration['get'],
    inspect: () => undefined,
    update: () => Promise.resolve(),
  };

  const settingValues = (config: SettingsConfig): Record<string, unknown> => {
    const { fastWhenBehind, railLayout, jumps, nativeMaxAuto, nativeMaxHeight, ...rest } = config;
    return {
      ...rest,
      ...jumps,
      fastPreviewWhenBehind: fastWhenBehind,
      'folderRail.layout': railLayout,
      nativeMaxHeight: nativeMaxAuto ? 0 : nativeMaxHeight,
      frameCacheMB: config.frameCacheMB === 'auto' ? 0 : config.frameCacheMB,
      loop: config.onEnd === 'loop',
    };
  };

  it('resolves the same configuration from the manifest defaults as from the host fallbacks', () => {
    expect(configOf(withManifestDefaults)).toEqual(configOf(withoutAnything));
    expect(configOf(withoutAnything).nativeMaxHeight).toBe(1080);
  });

  it('declares exactly the settings the host resolves, with the defaults it falls back on', () => {
    const otherDefaults: Record<string, unknown> = {
      advancedMode: false,
      'compare.openTogether': true,
      'compare.maxVideos': 8,
      'fullscreen.saved': undefined,
      overrideFileIcons: true,
    };
    const expected = { ...settingValues(configOf(withoutAnything)), ...otherDefaults };
    expect([...defaults.keys()].sort()).toEqual(
      Object.keys(expected)
        .map((k) => SECTION + k)
        .sort(),
    );
    for (const [key, value] of Object.entries(expected)) expect(defaults.get(SECTION + key), key).toEqual(value);
  });
});
