import { describe, expect, it } from 'vitest';
import { DEFAULT_PATTERNS, FILE_ICON_EXTS, createAssociations } from '../../src/ts/associations';
import type { AssociationsConfiguration, AssociationsState, AssociationsVscode } from '../../src/ts/associations';

const GLOBAL = Symbol('global target');
const AUTO_KEY = 'videoPreviewEnhanced.autoDefault';
const ICONS_KEY = 'videoPreviewEnhanced.fileIcons';
const OURS = 'videoPreviewEnhanced.playerOptional';

interface Write {
  readonly key: string;
  readonly value: unknown;
  readonly target: unknown;
}

class FakeSettings {
  readonly user = new Map<string, unknown>();
  readonly workspace = new Map<string, unknown>();
  readonly defaults = new Map<string, unknown>();
  readonly writes: Write[] = [];
  failWrites: unknown = undefined;

  section(name: string): AssociationsConfiguration {
    const full = (key: string): string => `${name}.${key}`;
    const settings = this;
    return {
      get<T>(key: string, defaultValue?: T): T | undefined {
        const k = full(key);
        if (settings.workspace.has(k)) return settings.workspace.get(k) as T;
        if (settings.user.has(k)) return settings.user.get(k) as T;
        return settings.defaults.has(k) ? (settings.defaults.get(k) as T) : defaultValue;
      },
      inspect(key: string) {
        const k = full(key);
        return settings.user.has(k) ? { globalValue: settings.user.get(k) } : {};
      },
      async update(key: string, value: unknown, target: unknown) {
        if (settings.failWrites !== undefined) throw settings.failWrites;
        settings.writes.push({ key: full(key), value: structuredClone(value), target });
        settings.user.set(full(key), structuredClone(value));
      },
    };
  }
}

class FakeState implements AssociationsState {
  readonly records = new Map<string, unknown>();
  readonly updates: Array<{ key: string; value: unknown }> = [];
  get<T>(key: string): T | undefined {
    return this.records.get(key) as T | undefined;
  }
  async update(key: string, value: unknown): Promise<void> {
    this.updates.push({ key, value: structuredClone(value) });
    this.records.set(key, value);
  }
}

function setup(options: { state?: FakeState | undefined; noState?: boolean } = {}) {
  const settings = new FakeSettings();
  const state = options.state ?? new FakeState();
  const logs: string[] = [];
  const messages: string[] = [];
  const vscode: AssociationsVscode = {
    workspace: { getConfiguration: (section = '') => settings.section(section) },
    window: {
      showInformationMessage: (message) => {
        messages.push(message);
      },
    },
    ConfigurationTarget: { Global: GLOBAL },
  };
  const associations = createAssociations({
    vscode,
    getState: () => (options.noState ? undefined : state),
    log: (m) => logs.push(m),
  });
  return { settings, state, logs, messages, associations };
}

const editorAssociations = (s: FakeSettings): unknown => s.user.get('workbench.editorAssociations');

describe('exports', () => {
  it('lists the MP4/WebM patterns in both cases and the video extensions that need an icon', () => {
    expect(DEFAULT_PATTERNS).toEqual(['*.mp4', '*.webm', '*.MP4', '*.WEBM']);
    expect(FILE_ICON_EXTS).toContain('mkv');
    expect(FILE_ICON_EXTS).toHaveLength(12);
  });

  it('never maps .ts or .mts, which would break TypeScript sources', () => {
    expect(FILE_ICON_EXTS).not.toContain('ts');
    expect(FILE_ICON_EXTS).not.toContain('mts');
  });
});

describe('userAssociations and effectiveAssociation', () => {
  it('reads only the user-level value, as a copy', () => {
    const { settings, associations } = setup();
    settings.user.set('workbench.editorAssociations', { '*.avi': 'x' });
    settings.workspace.set('workbench.editorAssociations', { '*.mkv': 'ws' });
    const first = associations.userAssociations();
    expect(first).toEqual({ '*.avi': 'x' });
    first['*.new'] = 'y';
    expect(associations.userAssociations()).toEqual({ '*.avi': 'x' });
  });

  it('answers an empty object for nothing, an array or a non-object', () => {
    const { settings, associations } = setup();
    expect(associations.userAssociations()).toEqual({});
    settings.user.set('workbench.editorAssociations', ['a']);
    expect(associations.userAssociations()).toEqual({});
    settings.user.set('workbench.editorAssociations', 'text');
    expect(associations.userAssociations()).toEqual({});
    settings.user.set('workbench.editorAssociations', null);
    expect(associations.userAssociations()).toEqual({});
  });

  it('reads the effective value, workspace included', () => {
    const { settings, associations } = setup();
    settings.workspace.set('workbench.editorAssociations', { '*.mp4': 'other' });
    expect(associations.effectiveAssociation('*.mp4')).toBe('other');
    expect(associations.effectiveAssociation('*.webm')).toBeUndefined();
    settings.workspace.set('workbench.editorAssociations', [1]);
    expect(associations.effectiveAssociation('0')).toBeUndefined();
  });
});

describe('makeDefault', () => {
  it('adds the player for every pattern nobody claimed and reports them', async () => {
    const { settings, associations, messages } = setup();
    const changed = await associations.makeDefault(true);
    expect(changed).toEqual([...DEFAULT_PATTERNS]);
    expect(editorAssociations(settings)).toEqual({ '*.mp4': OURS, '*.webm': OURS, '*.MP4': OURS, '*.WEBM': OURS });
    expect(settings.writes).toHaveLength(1);
    expect(settings.writes[0]?.target).toBe(GLOBAL);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('now opens MP4 and WebM files');
  });

  it("keeps another editor's claim and the user's unrelated entries", async () => {
    const { settings, associations } = setup();
    settings.user.set('workbench.editorAssociations', { '*.mp4': 'other.editor', '*.avi': 'keep' });
    const changed = await associations.makeDefault(true);
    expect(changed).toEqual(['*.webm', '*.MP4', '*.WEBM']);
    expect(editorAssociations(settings)).toEqual({
      '*.mp4': 'other.editor',
      '*.avi': 'keep',
      '*.webm': OURS,
      '*.MP4': OURS,
      '*.WEBM': OURS,
    });
  });

  it('writes nothing when every pattern is claimed already, yet still tells the user', async () => {
    const { settings, associations, messages } = setup();
    settings.user.set('workbench.editorAssociations', Object.fromEntries(DEFAULT_PATTERNS.map((p) => [p, 'other'])));
    expect(await associations.makeDefault(true)).toEqual([]);
    expect(settings.writes).toEqual([]);
    expect(messages).toHaveLength(1);
  });

  it('stays quiet when silent', async () => {
    const { associations, messages } = setup();
    await associations.makeDefault(true, { silent: true });
    await associations.makeDefault(false, { silent: true });
    expect(messages).toEqual([]);
  });

  it('removes only the entries that name this extension when turned off', async () => {
    const { settings, associations, messages } = setup();
    settings.user.set('workbench.editorAssociations', {
      '*.mp4': OURS,
      '*.webm': 'videoPreviewEnhanced.player',
      '*.MP4': 'other.editor',
      '*.avi': 'keep',
    });
    const changed = await associations.makeDefault(false);
    expect(changed).toEqual(['*.mp4', '*.webm']);
    expect(editorAssociations(settings)).toEqual({ '*.MP4': 'other.editor', '*.avi': 'keep' });
    expect(messages).toEqual(["MP4 and WebM open in VS Code's own preview again."]);
  });

  it('does not touch a non-string association when turned off', async () => {
    const { settings, associations } = setup();
    settings.user.set('workbench.editorAssociations', { '*.mp4': { nested: 'videoPreviewEnhanced.x' } });
    expect(await associations.makeDefault(false)).toEqual([]);
    expect(settings.writes).toEqual([]);
  });

  it('logs a failed write, answers no changes and shows no message', async () => {
    const { settings, associations, logs, messages } = setup();
    settings.failWrites = new Error('read-only settings');
    expect(await associations.makeDefault(true)).toEqual([]);
    expect(logs).toEqual(['editorAssociations: write failed: read-only settings']);
    expect(messages).toEqual([]);
  });

  it('logs a thrown value that is not an Error', async () => {
    const { settings, associations, logs } = setup();
    settings.failWrites = 'plain text';
    await associations.makeDefault(true);
    expect(logs).toEqual(['editorAssociations: write failed: plain text']);
  });
});

describe('autoDefault', () => {
  it('claims the unclaimed patterns once and records them as seen and added', async () => {
    const { settings, state, associations, logs } = setup();
    await associations.autoDefault();
    expect(editorAssociations(settings)).toEqual({ '*.mp4': OURS, '*.webm': OURS, '*.MP4': OURS, '*.WEBM': OURS });
    expect(state.records.get(AUTO_KEY)).toEqual({ seen: [...DEFAULT_PATTERNS], added: [...DEFAULT_PATTERNS] });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('default viewer for *.mp4, *.webm, *.MP4, *.WEBM');
  });

  it('does nothing on a later run, so a user who removed the entry keeps it removed', async () => {
    const { settings, state, associations } = setup();
    await associations.autoDefault();
    settings.user.delete('workbench.editorAssociations');
    settings.writes.length = 0;
    state.updates.length = 0;
    await associations.autoDefault();
    expect(settings.writes).toEqual([]);
    expect(state.updates).toEqual([]);
  });

  it('leaves patterns that another editor claims, at user or workspace level, and still marks them seen', async () => {
    const { settings, state, associations, logs } = setup();
    settings.user.set('workbench.editorAssociations', { '*.mp4': 'other' });
    settings.workspace.set('workbench.editorAssociations', { '*.webm': 'ws.editor' });
    await associations.autoDefault();
    expect(editorAssociations(settings)).toEqual({ '*.mp4': 'other', '*.MP4': OURS, '*.WEBM': OURS });
    expect(state.records.get(AUTO_KEY)).toEqual({ seen: [...DEFAULT_PATTERNS], added: ['*.MP4', '*.WEBM'] });
    expect(logs[0]).toContain('*.MP4, *.WEBM');
  });

  it('writes no setting and logs nothing when everything was claimed, but still records the patterns', async () => {
    const { settings, state, associations, logs } = setup();
    settings.user.set('workbench.editorAssociations', Object.fromEntries(DEFAULT_PATTERNS.map((p) => [p, 'other'])));
    await associations.autoDefault();
    expect(settings.writes).toEqual([]);
    expect(logs).toEqual([]);
    expect(state.records.get(AUTO_KEY)).toEqual({ seen: [...DEFAULT_PATTERNS], added: [] });
  });

  it('handles only the patterns not seen yet and keeps earlier records', async () => {
    const state = new FakeState();
    state.records.set(AUTO_KEY, { seen: ['*.mp4', '*.webm'], added: ['*.mp4'] });
    const { settings, associations } = setup({ state });
    await associations.autoDefault();
    expect(editorAssociations(settings)).toEqual({ '*.MP4': OURS, '*.WEBM': OURS });
    expect(state.records.get(AUTO_KEY)).toEqual({
      seen: ['*.mp4', '*.webm', '*.MP4', '*.WEBM'],
      added: ['*.mp4', '*.MP4', '*.WEBM'],
    });
  });

  it('logs a failure instead of throwing', async () => {
    const { settings, associations, logs } = setup();
    settings.failWrites = new Error('disk full');
    await expect(associations.autoDefault()).resolves.toBeUndefined();
    expect(logs).toEqual(['autoDefault failed: disk full']);
  });

  it('logs when the extension state is not ready', async () => {
    const { associations, logs } = setup({ noState: true });
    await associations.autoDefault();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^autoDefault failed: /);
  });
});

describe('undoDefault', () => {
  it('removes our entries, clears the added list and keeps the seen list', async () => {
    const { settings, state, associations, messages } = setup();
    await associations.autoDefault();
    await associations.undoDefault();
    expect(editorAssociations(settings)).toEqual({});
    expect(state.records.get(AUTO_KEY)).toEqual({ seen: [...DEFAULT_PATTERNS], added: [] });
    expect(messages).toEqual(["MP4 and WebM open in VS Code's own preview again."]);
    settings.writes.length = 0;
    await associations.autoDefault();
    expect(settings.writes).toEqual([]);
  });

  it('writes no state when autoDefault never ran', async () => {
    const { state, associations } = setup();
    await associations.undoDefault({ silent: true });
    expect(state.updates).toEqual([]);
  });

  it('is quiet when silent', async () => {
    const { associations, messages } = setup();
    await associations.makeDefault(true, { silent: true });
    await associations.undoDefault({ silent: true });
    expect(messages).toEqual([]);
  });
});

describe('fileIcons', () => {
  const iconPatterns = FILE_ICON_EXTS.map((e) => `*.${e}`);
  const assoc = (s: FakeSettings): unknown => s.user.get('files.associations');

  it('maps every listed extension to the video language and records them', async () => {
    const { settings, state, associations } = setup();
    await associations.fileIcons();
    expect(assoc(settings)).toEqual(Object.fromEntries(iconPatterns.map((p) => [p, 'vpe-video'])));
    expect(state.records.get(ICONS_KEY)).toEqual({ added: iconPatterns, seen: iconPatterns });
    expect(settings.writes[0]?.target).toBe(GLOBAL);
  });

  it('leaves an extension another mapping owns, at user or workspace level', async () => {
    const { settings, state, associations } = setup();
    settings.user.set('files.associations', { '*.mkv': 'matroska', '*.keep': 'x' });
    settings.workspace.set('files.associations', { '*.flv': 'flash' });
    await associations.fileIcons();
    const written = assoc(settings) as Record<string, unknown>;
    expect(written['*.mkv']).toBe('matroska');
    expect(written['*.keep']).toBe('x');
    expect(written['*.flv']).toBeUndefined();
    expect(written['*.wmv']).toBe('vpe-video');
    const record = state.records.get(ICONS_KEY) as { added: string[]; seen: string[] };
    expect(record.seen).toEqual(iconPatterns);
    expect(record.added).not.toContain('*.mkv');
    expect(record.added).not.toContain('*.flv');
  });

  it('writes nothing on a second run, neither setting nor state', async () => {
    const { settings, state, associations } = setup();
    await associations.fileIcons();
    settings.writes.length = 0;
    state.updates.length = 0;
    await associations.fileIcons();
    expect(settings.writes).toEqual([]);
    expect(state.updates).toEqual([]);
  });

  it('does not bring back a mapping the user removed, unless forced', async () => {
    const { settings, associations } = setup();
    await associations.fileIcons();
    const trimmed = { ...(assoc(settings) as Record<string, unknown>) };
    delete trimmed['*.mkv'];
    settings.user.set('files.associations', trimmed);
    await associations.fileIcons();
    expect((assoc(settings) as Record<string, unknown>)['*.mkv']).toBeUndefined();
    await associations.fileIcons({ force: true });
    expect((assoc(settings) as Record<string, unknown>)['*.mkv']).toBe('vpe-video');
  });

  it('does not duplicate an added pattern when forced twice', async () => {
    const { state, associations } = setup();
    await associations.fileIcons({ force: true });
    await associations.fileIcons({ force: true });
    const record = state.records.get(ICONS_KEY) as { added: string[] };
    expect(new Set(record.added).size).toBe(record.added.length);
  });

  it('removes only the mappings it added when the setting is off and forgets them', async () => {
    const { settings, state, associations } = setup();
    await associations.fileIcons();
    settings.user.set('files.associations', {
      ...(assoc(settings) as Record<string, unknown>),
      '*.wmv': 'user-choice',
      '*.mine': 'x',
    });
    settings.user.set('videoPreviewEnhanced.overrideFileIcons', false);
    await associations.fileIcons();
    const left = assoc(settings) as Record<string, unknown>;
    expect(left['*.wmv']).toBe('user-choice');
    expect(left['*.mine']).toBe('x');
    expect(left['*.mkv']).toBeUndefined();
    expect(state.records.get(ICONS_KEY)).toEqual({ added: [], seen: [] });
  });

  it('writes nothing when off and nothing was added', async () => {
    const { settings, state, associations } = setup();
    settings.user.set('videoPreviewEnhanced.overrideFileIcons', false);
    await associations.fileIcons();
    expect(settings.writes).toEqual([]);
    expect(state.updates).toEqual([]);
  });

  it('ignores an array or non-object files.associations value', async () => {
    const { settings, associations } = setup();
    settings.user.set('files.associations', ['*.mkv']);
    await associations.fileIcons();
    expect(Array.isArray(assoc(settings))).toBe(false);
    expect((assoc(settings) as Record<string, unknown>)['*.mkv']).toBe('vpe-video');
  });

  it('logs a failed write and leaves the record alone', async () => {
    const { settings, state, associations, logs } = setup();
    settings.failWrites = new Error('locked');
    await associations.fileIcons();
    expect(logs).toEqual(['fileIcons failed: locked']);
    expect(state.updates).toEqual([]);
  });
});
