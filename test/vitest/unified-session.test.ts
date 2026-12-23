import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  clipDescriptor,
  createUnifiedRegistry,
  createUnifiedSession,
  DEFAULT_MAX,
  titleOf,
} from '../../src/ts/unified-session';
import type {
  ClipInput,
  SessionEvent,
  SessionPanel,
  SessionWebview,
  UnifiedClip,
  UnifiedSession,
  UnifiedSessionDeps,
} from '../../src/ts/unified-session';
import type { HostToPage, WireProblem } from '../../src/ts/host-wire';
import type { UnifiedHtmlInput } from '../../src/ts/unified-html';

class FakeWebview implements SessionWebview {
  html = '';
  readonly posted: HostToPage[] = [];
  postMessage(message: HostToPage): boolean {
    this.posted.push(message);
    return true;
  }
  types(): string[] {
    return this.posted.map((m) => m.type);
  }
}

class FakePanel implements SessionPanel {
  title = '';
  readonly webview = new FakeWebview();
}

const PAGE: UnifiedHtmlInput = {
  cspSource: 'csp',
  uri: (...p) => `media/${p.join('/')}`,
  base: 'base',
  loader: 'libav-1-vpe.js',
  nonce: 'n',
  cfg: {},
};

interface Rig {
  readonly s: UnifiedSession;
  readonly panel: FakePanel;
  readonly posted: HostToPage[];
  readonly types: () => string[];
}

function rig(deps: Partial<UnifiedSessionDeps> = {}): Rig {
  const panel = new FakePanel();
  const s = createUnifiedSession({
    panel,
    initialClip: { id: 'a', fsPath: '/videos/a.mp4' },
    renderHtml: () => PAGE,
    ...deps,
  });
  return { s, panel, posted: panel.webview.posted, types: () => panel.webview.types() };
}

async function readyRig(deps: Partial<UnifiedSessionDeps> = {}): Promise<Rig> {
  const r = rig(deps);
  await r.s.onMessage({ type: 'ready' });
  r.posted.length = 0;
  return r;
}

const clip = (id: string): ClipInput => ({ id, fsPath: `/videos/${id}.mp4` });

describe('UnifiedSession: the page handshake', () => {
  it('answers ready with the whole session state and the open target, once', async () => {
    const { s, posted, panel } = rig({
      openTarget: { goto: { frame: 12 }, savedPos: { t: 3, d: 10 }, fromAutoNext: true },
    });
    expect(panel.title).toBe('a.mp4');
    expect(s.openTarget).toEqual({
      goto: { frame: 12 },
      savedPos: { t: 3, d: 10 },
      railCarry: null,
      fromAutoNext: true,
    });
    await s.onMessage({ type: 'ready' });
    expect(s.ready).toBe(true);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({
      type: 'sessionState',
      order: ['a'],
      capture: false,
      maxVideos: DEFAULT_MAX,
      sourceKind: 'file',
      goto: { frame: 12 },
      savedPos: { t: 3, d: 10 },
      fromAutoNext: true,
      clips: [
        { clipId: 'a', label: 'a.mp4', name: 'a.mp4', hasAudio: true, native: false, kind: 'file', sourceKind: 'file' },
      ],
    });
    expect(s.openTarget).toBeNull();
    await s.onMessage({ type: 'ready' });
    expect(posted[1]).not.toHaveProperty('goto');
  });

  it('queues notices until ready, drops tile state the ready state carries and never queues replies', async () => {
    const { s, types } = rig();
    s.post({ type: 'toast', text: 'early' });
    s.post({ type: 'removeVideo', clipId: 'x' });
    expect(s.addClip(clip('b'))).toBe(true);
    expect(s.postNativeReply('a', { type: 'meta' })).toBe(true);
    expect(types()).toEqual([]);
    await s.onMessage({ type: 'ready' });
    expect(types()).toEqual(['sessionState', 'toast', 'removeVideo']);
  });

  it('render sets the page and waits for its ready again; compare pages get the compare body class', async () => {
    const { s, panel, types } = await readyRig();
    s.addClip(clip('b'));
    expect(types()).toEqual(['openVideo']);
    const html = s.render();
    expect(panel.webview.html).toBe(html);
    expect(html).toContain('<body class="compare vpe-svelte">');
    expect(s.ready).toBe(false);
    s.post({ type: 'toast', text: 'later' });
    expect(types()).toEqual(['openVideo']);
  });

  it('render without page input throws', () => {
    const s = createUnifiedSession({ initialClip: clip('a') });
    expect(() => s.render()).toThrow(/needs the page input/);
  });
});

describe('UnifiedSession: clips', () => {
  it('adds, refuses duplicates and a full compare with a toast, and titles the panel', async () => {
    const titles: string[] = [];
    const { s, posted, panel } = await readyRig({ maxVideos: 3, onTitleChange: (t) => titles.push(t) });
    expect(s.addClip(clip('b'))).toBe(true);
    expect(s.addClip({ fsPath: '/videos/b.mp4' })).toBe(false);
    expect(s.addClip(clip('c'))).toBe(true);
    expect(s.addClip(clip('d'))).toBe(false);
    expect(posted.map((m) => (m.type === 'toast' ? m.text : m.type))).toEqual([
      'openVideo',
      'b.mp4 is in compare already',
      'openVideo',
      'Compare is full (3 videos)',
    ]);
    expect(panel.title).toBe('a.mp4 · b.mp4 · c.mp4');
    expect(titles).toEqual(['a.mp4', 'a.mp4 ↔ b.mp4', 'a.mp4 · b.mp4 · c.mp4']);
    expect(s.order).toEqual(['a', 'b', 'c']);
  });

  it('allows a duplicate on request under a fresh id', () => {
    const { s } = rig();
    expect(s.addClip(clip('a'), { allowDuplicate: true })).toBe(true);
    expect(s.order).toEqual(['a', 'as2']);
  });

  it('replaces and reloads a tile; a reload never keeps the old id and carries the saved position', async () => {
    const { s, posted } = await readyRig();
    s.addClip(clip('b'));
    await s.onMessage({ type: 'pos', clipId: 'b', t: 4, d: 9 });
    expect(s.replaceClip('a', clip('c'), { autoPlay: true })).toBe(true);
    const newId = s.reloadClip('b', { id: 'b', fsPath: '/videos/b2.mp4' });
    expect(newId).not.toBe('b');
    expect(s.positionOf(newId ?? '')).toEqual({ t: 4, d: 9 });
    expect(posted.slice(1)).toMatchObject([
      { type: 'replaceTile', oldId: 'a', newId: 'c', autoPlay: true },
      { type: 'replaceTile', oldId: 'b', newId, reload: true, clip: { savedPos: { t: 4, d: 9 } } },
    ]);
  });

  it('removes all but the last clip and leaves compare, which ends capture', async () => {
    const { s } = await readyRig({ capture: true });
    s.addClip(clip('b'));
    s.addClip(clip('c'));
    expect(s.removeClip('b')).toBe(true);
    expect(s.capture).toBe(true);
    expect(s.leaveCompare('c')).toBe(true);
    expect(s.order).toEqual(['c']);
    expect(s.capture).toBe(false);
    expect(s.removeClip('c')).toBe(false);
  });

  it('a tiles report keeps clips the page has not listed yet and drops the ones it closed', async () => {
    const { s } = await readyRig();
    s.addClip(clip('b'));
    await s.onMessage({ type: 'tiles', tiles: ['a'] });
    expect(s.order).toEqual(['a', 'b']);
    await s.onMessage({ type: 'tiles', tiles: [{ clipId: 'b' }, 'a'], capture: true });
    expect(s.order).toEqual(['b', 'a']);
    expect(s.capture).toBe(true);
    await s.onMessage({ type: 'tiles', tiles: ['b'] });
    expect(s.order).toEqual(['b']);
    await s.onMessage({ type: 'tiles', tiles: ['ghost'] });
    expect(s.order).toEqual(['b']);
  });
});

describe('UnifiedSession: tile sizes and capture across clip changes', () => {
  async function compareRig(): Promise<Rig> {
    const r = await readyRig({ capture: true });
    r.s.addClip(clip('b'));
    await r.s.onMessage({ type: 'tiles', tiles: ['a', 'b'] });
    await r.s.onMessage({ type: 'tileSize', clipId: 'a', w: 320, h: 180 });
    await r.s.onMessage({ type: 'tileSize', clipId: 'b', w: 640, h: 360 });
    return r;
  }

  it('replacing a clip drops its tile size, even under the same id; the last size stays', async () => {
    const { s } = await compareRig();
    s.replaceClip('a', { ...clip('a'), label: 'again' });
    expect(s.tileSize('a')).toBeNull();
    s.replaceClip('b', clip('c'));
    expect(s.tileSize('b')).toBeNull();
    expect(s.tileSize('c')).toBeNull();
    expect(s.lastTileSize).toEqual({ w: 640, h: 360 });
  });

  it('clips reloaded together each take their own tile size to the new id', async () => {
    const { s } = await compareRig();
    s.reloadClip('a', { ...clip('a'), id: 'a2' });
    s.reloadClip('b', { ...clip('b'), id: 'b2' });
    expect(s.tileSize('a')).toBeNull();
    expect(s.tileSize('a2')).toEqual({ w: 320, h: 180 });
    expect(s.tileSize('b2')).toEqual({ w: 640, h: 360 });
  });

  it('a page report that leaves one tile keeps capture on and drops the closed tile', async () => {
    const { s } = await compareRig();
    await s.onMessage({ type: 'pos', clipId: 'b', t: 3, d: 10 });
    await s.onMessage({ type: 'tiles', tiles: ['a'] });
    expect(s.order).toEqual(['a']);
    expect(s.capture).toBe(true);
    expect(s.tileSize('b')).toBeNull();
    expect(s.positionOf('b')).toBeNull();
  });

  it.each([
    ['removing down to one clip', (s: UnifiedSession) => s.removeClip('b')],
    ['leaving Compare', (s: UnifiedSession) => s.leaveCompare('a')],
  ])('%s turns capture off and keeps the size of the tile left and the last size', async (_name, edit) => {
    const { s } = await compareRig();
    expect(edit(s)).toBe(true);
    expect(s.order).toEqual(['a']);
    expect(s.capture).toBe(false);
    expect(s.tileSize('b')).toBeNull();
    expect(s.tileSize('a')).toEqual({ w: 320, h: 180 });
    expect(s.lastTileSize).toEqual({ w: 640, h: 360 });
  });

  it('once disposed, no edit or page report changes the clips or their sizes', async () => {
    const { s } = await compareRig();
    s.dispose();
    s.addClip(clip('c'));
    s.replaceClip('a', clip('c'));
    s.reloadClip('a', clip('c'));
    s.removeClip('a');
    s.leaveCompare('b');
    await s.onMessage({ type: 'tiles', tiles: ['a'] });
    await s.onMessage({ type: 'tileSize', clipId: 'a', w: 1, h: 1 });
    expect(s.order).toEqual(['a', 'b']);
    expect(s.tileSize('a')).toEqual({ w: 320, h: 180 });
    expect(s.lastTileSize).toEqual({ w: 640, h: 360 });
  });
});

describe('UnifiedSession: page message routing', () => {
  it('picks videos through the host and adds what it returns', async () => {
    const onPickVideo = vi.fn((exclude: string[]) => {
      expect(exclude).toEqual(['a']);
      return [clip('b'), clip('c')];
    });
    const { s } = await readyRig({ onPickVideo });
    await s.onMessage({ type: 'pickVideo' });
    expect(s.order).toEqual(['a', 'b', 'c']);
  });

  it('replaces only a shown tile', async () => {
    const onReplacePick = vi.fn(async () => clip('z'));
    const { s } = await readyRig({ onReplacePick });
    await s.onMessage({ type: 'replaceVideo', oldId: 'ghost' });
    expect(onReplacePick).not.toHaveBeenCalled();
    await s.onMessage({ type: 'replaceVideo', clipId: 'a' });
    expect(s.order).toEqual(['z']);
  });

  it('reads blocks and thumbnails by clip id only, never for an unknown or missing id', async () => {
    const onReadBlock = vi.fn();
    const onThumb = vi.fn();
    const { s } = await readyRig({ onReadBlock, onThumb });
    await s.onMessage({ type: 'readBlock', clipId: 'ghost', pos: 0, len: 4 });
    await s.onMessage({ type: 'readBlock', pos: 0, len: 4 });
    await s.onMessage({ type: 'thumb', clipId: 'a', id: 1 });
    await s.onMessage({ type: 'readBlock', clipId: 'a', pos: 8, len: 4 });
    expect(onReadBlock).toHaveBeenCalledTimes(1);
    expect(onReadBlock.mock.calls[0]?.[1]).toEqual({ type: 'readBlock', clipId: 'a', pos: 8, len: 4 });
    expect(onThumb.mock.calls[0]?.[0]).toMatchObject({ id: 'a' });
  });

  it('hands native requests to the clip they name, frames as an inner message', async () => {
    const onNative = vi.fn();
    const { s } = await readyRig({ onNative });
    await s.onMessage({ type: 'nd', m: { type: 'open' } });
    await s.onMessage({ type: 'frames', clipId: 'a', indices: [1, 2], req: 7 });
    expect(onNative.mock.calls.map((c) => c[1])).toEqual([
      { type: 'nd', m: { type: 'open' } },
      { type: 'frames', clipId: 'a', indices: [1, 2], req: 7, m: { type: 'frames', indices: [1, 2], req: 7 } },
    ]);
  });

  it('routes exports by kind, positions, actions and fullscreen answers', async () => {
    const onExportAb = vi.fn();
    const onPos = vi.fn();
    const onAction = vi.fn();
    const onFullscreenAnswer = vi.fn();
    const { s } = await readyRig({ onExportAb, onPos, onAction, onFullscreenAnswer });
    await s.onMessage({ type: 'clipRange', range: { a: 1, b: 2 } });
    await s.onMessage({ type: 'pos', t: 2.5 });
    await s.onMessage({ type: 'whenSlow', value: 'ask' });
    await s.onMessage({ type: 'action', id: 'retry' });
    await s.onMessage({ type: 'fullscreenAnswer', answer: 'maybe' });
    await s.onMessage({ type: 'fullscreenAnswer', answer: 'once' });
    expect(onExportAb.mock.calls[0]?.slice(0, 2)).toEqual(['clipRange', expect.objectContaining({ id: 'a' })]);
    expect(onPos.mock.calls[0]?.[1]).toEqual({ t: 2.5, d: 0 });
    expect(onAction.mock.calls.map((c) => c[0])).toEqual(['whenSlow', 'retry']);
    expect(onFullscreenAnswer.mock.calls).toEqual([['once']]);
  });

  it('tile sizes: the last size, each tile its own cell, never for an unknown clip', async () => {
    const onTileSize = vi.fn();
    const { s } = await readyRig({ onTileSize });
    s.addClip(clip('b'));
    await s.onMessage({ type: 'tileSize', clipId: 'ghost', tile: { w: 10, h: 10 } });
    expect(onTileSize).not.toHaveBeenCalled();
    await s.onMessage({
      type: 'tileSize',
      tile: { w: 640, h: 360, cols: 2, layout: 'grid', tiles: [{ clipId: 'b', w: 320, h: 180 }] },
    });
    expect(s.lastTileSize).toEqual({ w: 640, h: 360, cols: 2, layout: 'grid' });
    expect(s.tileSize('b')).toEqual({ w: 320, h: 180, cols: 2, layout: 'grid' });
    expect(onTileSize).toHaveBeenCalledWith({ w: 640, h: 360, cols: 2, layout: 'grid' }, null);
  });

  it('leaves the messages other host parts read to onOther, and drops types no part reads', async () => {
    const onOther = vi.fn();
    const { s } = await readyRig({ onOther });
    await s.onMessage({ type: 'log', msg: 'hello' });
    await s.onMessage({ type: 'wcFailed', codec: 'avc1' });
    await s.onMessage({ type: 'brandNew' });
    await s.onMessage(42);
    expect(onOther.mock.calls.map((c) => c[0])).toEqual([
      { type: 'log', msg: 'hello' },
      { type: 'wcFailed', codec: 'avc1' },
    ]);
  });

  it('works detached: a held onMessage still routes', async () => {
    const onCopyText = vi.fn();
    const { s } = await readyRig({ onCopyText });
    const { onMessage } = s;
    await onMessage({ type: 'copyText', text: 'hi' });
    expect(onCopyText).toHaveBeenCalledWith('hi');
  });
});

describe('UnifiedSession: wire problems', () => {
  it('reports dropped fields and still routes what reads; unknown types and non-messages are not drift', async () => {
    const problems: WireProblem[] = [];
    const onPos = vi.fn();
    const { s } = await readyRig({ onWireProblem: (p) => problems.push(p), onPos });
    await s.onMessage({ type: 'pos', clipId: 'a', t: 'soon' });
    await s.onMessage({ type: 'brandNew' });
    await s.onMessage('ready');
    expect(problems).toEqual([
      {
        direction: 'pageToHost',
        type: 'pos',
        fault: 'droppedFields',
        issues: [{ path: 't', message: 'dropped (a string)' }],
      },
    ]);
    expect(onPos).not.toHaveBeenCalled();
  });

  it('reports a message its schema refuses and routes nothing', async () => {
    const problems: WireProblem[] = [];
    const onPos = vi.fn();
    const { s } = await readyRig({ onWireProblem: (p) => problems.push(p), onPos });
    const hostile = { type: 'pos' };
    Object.defineProperty(hostile, 't', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    await s.onMessage(hostile);
    expect(problems.map((p) => p.fault)).toEqual(['malformed']);
    expect(onPos).not.toHaveBeenCalled();
  });
});

describe('UnifiedSession: lifecycle', () => {
  it('batch renders once at the outermost end, drops tile posts, keeps notices and lets replies through', async () => {
    const { s, types, panel } = await readyRig();
    s.batch(() => {
      s.batch(() => {
        s.addClip(clip('b'));
      });
      expect(s.batching).toBe(true);
      s.post({ type: 'toast', text: 'kept' });
      s.postNativeReply('a', { type: 'meta' });
      expect(panel.webview.html).toBe('');
    });
    expect(s.batching).toBe(false);
    expect(panel.webview.html).toContain('compare');
    expect(types()).toEqual(['nd']);
    await s.onMessage({ type: 'ready' });
    expect(types()).toEqual(['nd', 'sessionState', 'toast']);
  });

  it('an async batch renders when its promise settles, a throwing one at once', async () => {
    const { s, panel } = await readyRig();
    let release = (): void => {};
    const done = s.batch(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    expect(panel.webview.html).toBe('');
    release();
    await done;
    expect(panel.webview.html).not.toBe('');
    panel.webview.html = '';
    expect(() =>
      s.batch(() => {
        throw new Error('no');
      }),
    ).toThrow('no');
    expect(panel.webview.html).not.toBe('');
  });

  it('dispose ends everything once: listeners hear it, posts and messages go nowhere', async () => {
    const events: SessionEvent[] = [];
    const onDispose = vi.fn();
    const onCopyText = vi.fn();
    const { s, posted } = await readyRig({ onDispose, onCopyText });
    const off = s.onChange((e) => events.push(e));
    s.setActive(true);
    off();
    s.setActive(false);
    s.onChange((e) => events.push(e));
    s.dispose();
    s.dispose();
    expect(onDispose).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['active', 'dispose']);
    expect(s.disposed).toBe(true);
    s.post({ type: 'toast', text: 'late' });
    expect(await s.onMessage({ type: 'copyText', text: 'late' })).toBeUndefined();
    expect(posted).toEqual([]);
    expect(onCopyText).not.toHaveBeenCalled();
    expect(s.addClip(clip('b'))).toBe(false);
    expect(s.goto({ frame: 1 })).toBe(false);
  });

  it('goto posts a clean target, to one tile only when it is shown', async () => {
    const { s, posted } = await readyRig();
    expect(s.goto({ frame: -1 })).toBe(false);
    expect(s.goto({ t: 2, mode: 'exact', extra: 1 }, 'a')).toBe(true);
    expect(s.goto({ frame: 3 }, 'ghost')).toBe(true);
    expect(posted).toEqual([
      { type: 'goto', t: 2, mode: 'exact', clipId: 'a' },
      { type: 'goto', frame: 3 },
    ]);
  });
});

describe('UnifiedRegistry', () => {
  it('routes an open to the capturing session, most recently active first, and forgets disposed ones', () => {
    const reg = createUnifiedRegistry();
    const one = rig({ capture: true }).s;
    const two = rig({ capture: true, initialClip: clip('x') }).s;
    reg.add(one);
    reg.add(two);
    expect(reg.capturing()).toBe(one);
    two.setActive(true);
    expect(reg.sessions).toEqual([two, one]);
    const routed = reg.routeOpen(clip('y'));
    expect(routed).toEqual({ captured: true, session: two, added: true });
    two.dispose();
    expect(reg.sessions).toEqual([one]);
    one.setCapture(false);
    expect(reg.routeOpen(clip('z'))).toEqual({ captured: false });
  });
});

describe('UnifiedSession: the coordinator end to end', () => {
  const vclip = (name: string, more: Record<string, unknown> = {}): ClipInput => ({
    id: name,
    uri: `file:///v/${name}`,
    fsPath: `/v/${name}`,
    label: name,
    ...more,
  });
  const input: UnifiedHtmlInput = {
    cspSource: 'c:',
    uri: (...p) => p.join('/'),
    base: 'b',
    loader: 'l.js',
    nonce: 'N',
    cfg: {},
  };
  const desc = (name: string, more: Record<string, unknown> = {}): Record<string, unknown> => ({
    clipId: name,
    label: name,
    name,
    size: 0,
    duration: 0,
    fps: 0,
    frames: 0,
    width: 0,
    height: 0,
    rotation: 0,
    hasAudio: true,
    native: false,
    codec: '',
    kind: 'file',
    sourceKind: 'file',
    ...more,
  });
  const toasts = (posts: readonly HostToPage[]): string[] => posts.flatMap((m) => (m.type === 'toast' ? [m.text] : []));

  /** A session over a fake panel; `calls` records every pass-through callback. */
  function make(more: Partial<UnifiedSessionDeps> = {}) {
    const titles: string[] = [];
    const calls: unknown[][] = [];
    const panel = new FakePanel();
    const rec =
      (name: string) =>
      (...a: unknown[]): void => {
        calls.push([name, ...a]);
      };
    const s = createUnifiedSession({
      panel,
      initialClip: vclip('a.mp4'),
      maxVideos: 4,
      onTitleChange: (t) => titles.push(t),
      onPlaybackPrefs: rec('playbackPrefs'),
      onCopyText: rec('copyText'),
      onSaveFrame: rec('saveFrame'),
      onOpenSettings: rec('openSettings'),
      onOpenUrl: rec('openUrl'),
      onExternal: rec('external'),
      onFullscreen: rec('fullscreen'),
      onRailMessage: rec('rail'),
      onReadBlock: rec('readBlock'),
      onThumb: rec('thumb'),
      onDispose: rec('dispose'),
      ...more,
    });
    return { s, posts: panel.webview.posted, titles, calls, panel };
  }

  it('titles one name, two with an arrow, three with dots and more with a count', () => {
    expect(titleOf(['a'])).toBe('a');
    expect(titleOf(['a', 'b'])).toBe('a ↔ b');
    expect(titleOf(['a', 'b', 'c'])).toBe('a · b · c');
    expect(titleOf(['a', 'b', 'c', 'd', 'e'])).toBe('a · b · c (+2)');
  });

  it('goes 1 -> 2 -> 3 -> 1 in one panel and renders the compare body class only for several', async () => {
    const { s, posts, titles, panel } = make();
    expect(panel.title).toBe('a.mp4');
    expect(titles).toEqual(['a.mp4']);
    await s.onMessage({ type: 'ready' });
    expect(posts.shift()).toEqual({
      type: 'sessionState',
      clips: [desc('a.mp4')],
      order: ['a.mp4'],
      capture: false,
      maxVideos: 4,
      sourceKind: 'file',
    });
    expect(s.addClip(vclip('b.mp4'))).toBe(true);
    expect(panel.title).toBe('a.mp4 ↔ b.mp4');
    expect(posts.pop()).toEqual({
      type: 'openVideo',
      clipId: 'b.mp4',
      label: 'b.mp4',
      clip: desc('b.mp4'),
      compare: true,
    });
    expect(s.addClip(vclip('c.mp4'), { compare: false })).toBe(true);
    expect(panel.title).toBe('a.mp4 · b.mp4 · c.mp4');
    expect(posts.pop()).toMatchObject({ compare: false });
    expect(s.order).toEqual(['a.mp4', 'b.mp4', 'c.mp4']);
    expect(s.render(input)).toMatch(/class="compare vpe-svelte"/);
    expect(s.ready).toBe(false);
    await s.onMessage({ type: 'ready' });
    await s.onMessage({ type: 'leaveCompare', keepId: 'b.mp4' });
    expect(s.clips.map((c) => c.id)).toEqual(['b.mp4']);
    expect(panel.title).toBe('b.mp4');
    expect(s.capture).toBe(false);
    const html = s.render(input);
    expect(html).toMatch(/<body class="vpe-svelte">/);
    expect(html).toMatch(/src="dist\/page-entry\.js"/);
    expect(panel.webview.html).toBe(html);
  });

  it('declines a duplicate by file even under another id, and a full compare, with toasts; nothing posts before ready', async () => {
    const { s, posts } = make();
    expect(s.addClip(vclip('a.mp4'))).toBe(false);
    expect(s.addClip({ uri: 'file:///v/a.mp4', label: 'other' })).toBe(false);
    expect(posts).toHaveLength(0);
    for (const n of ['b', 'c', 'd']) expect(s.addClip(vclip(`${n}.mp4`))).toBe(true);
    expect(s.addClip(vclip('e.mp4'))).toBe(false);
    expect(s.clips).toHaveLength(4);
    expect(s.title).toBe('a.mp4 · b.mp4 · c.mp4 (+1)');
    await s.onMessage({ type: 'ready' });
    expect(posts[0]).toMatchObject({ type: 'sessionState', order: ['a.mp4', 'b.mp4', 'c.mp4', 'd.mp4'] });
    expect(posts.some((m) => m.type === 'openVideo')).toBe(false);
    expect(toasts(posts)).toEqual([
      'a.mp4 is in compare already',
      'a.mp4 is in compare already',
      'Compare is full (4 videos)',
    ]);
  });

  it('shows the same file again under a fresh id only on request, up to the limit', async () => {
    const { s, posts, panel } = make();
    await s.onMessage({ type: 'ready' });
    expect(s.addClip(vclip('a.mp4'), { allowDuplicate: true })).toBe(true);
    expect(s.order).toEqual(['a.mp4', 'a.mp4s2']);
    expect(panel.title).toBe('a.mp4 ↔ a.mp4');
    const open = posts.filter((m) => m.type === 'openVideo').pop();
    expect(open).toMatchObject({ clipId: 'a.mp4s2', label: 'a.mp4', clip: { clipId: 'a.mp4s2' } });
    expect(s.addClip(vclip('a.mp4'), { allowDuplicate: true })).toBe(true);
    expect(s.order).toEqual(['a.mp4', 'a.mp4s2', 'a.mp4s3']);
    expect(s.addClip(vclip('a.mp4'))).toBe(false);
    expect(toasts(posts)).toEqual(['a.mp4 is in compare already']);
    expect(s.addClip(vclip('b.mp4'), { allowDuplicate: true })).toBe(true);
    expect(s.addClip(vclip('c.mp4'), { allowDuplicate: true })).toBe(false);
    expect(s.order).toEqual(['a.mp4', 'a.mp4s2', 'a.mp4s3', 'b.mp4']);
    expect(s.removeClip('a.mp4s2')).toBe(true);
    expect(s.order).toEqual(['a.mp4', 'a.mp4s3', 'b.mp4']);
  });

  it('adds and replaces a video through the page, excluding what is shown', async () => {
    const excluded: string[][] = [];
    const { s, posts } = make({
      onPickVideo: (ex) => {
        excluded.push(ex);
        return [vclip('b.mp4'), vclip('a.mp4')];
      },
      onReplacePick: (oldId, ex) => (oldId === 'b.mp4' && ex.length === 2 ? vclip('z.mp4') : null),
    });
    await s.onMessage({ type: 'ready' });
    await s.onMessage({ type: 'pickVideo' });
    expect(excluded).toEqual([['a.mp4']]);
    expect(s.order).toEqual(['a.mp4', 'b.mp4']);
    expect(toasts(posts)).toEqual(['a.mp4 is in compare already']);
    await s.onMessage({ type: 'replaceVideo', clipId: 'b.mp4' });
    expect(posts.pop()).toEqual({
      type: 'replaceTile',
      oldId: 'b.mp4',
      newId: 'z.mp4',
      label: 'z.mp4',
      clip: desc('z.mp4'),
    });
    expect(s.order).toEqual(['a.mp4', 'z.mp4']);
    expect(s.title).toBe('a.mp4 ↔ z.mp4');
    expect(s.replaceClip('z.mp4', vclip('a.mp4'))).toBe(false);
    expect(s.replaceClip('nope', vclip('q.mp4'))).toBe(false);
    await s.onMessage({ type: 'replaceVideo', clipId: 'missing' });
    expect(s.order).toEqual(['a.mp4', 'z.mp4']);
  });

  it('takes a tile order only as a permutation, and keeps per-tile cells for known clips with sound fields', async () => {
    const { s } = make();
    let refreshed = 0;
    s.setRail({
      refreshMembers: () => {
        refreshed++;
      },
    });
    s.addClip(vclip('b.mp4'));
    s.addClip(vclip('c.mp4'));
    expect(refreshed).toBe(2);
    await s.onMessage({ type: 'tileOrder', order: ['c.mp4', 'a.mp4', 'b.mp4'] });
    expect(s.title).toBe('c.mp4 · a.mp4 · b.mp4');
    expect(s.members()).toEqual(['/v/c.mp4', '/v/a.mp4', '/v/b.mp4']);
    for (const bad of [['c.mp4', 'a.mp4'], ['c.mp4', 'c.mp4', 'a.mp4'], ['x', 'a.mp4', 'b.mp4'], 'c.mp4']) {
      await s.onMessage({ type: 'tileOrder', order: bad });
      expect(s.order, `ignored: ${JSON.stringify(bad)}`).toEqual(['c.mp4', 'a.mp4', 'b.mp4']);
    }
    await s.onMessage({ type: 'tileSize', clipId: 'a.mp4', w: 640, h: 360 });
    await s.onMessage({ type: 'tileSize', clipId: 'x', w: 640, h: 360 });
    expect(s.tileSize('a.mp4')).toEqual({ w: 640, h: 360 });
    expect(s.tileSize('x')).toBeNull();
    await s.onMessage({
      type: 'tileSize',
      tile: {
        w: 1200,
        h: 680,
        n: 3,
        layout: 'spotlight',
        zoom: 1,
        tiles: [
          { clipId: 'c.mp4', w: 1200, h: 680 },
          { clipId: 'a.mp4', w: 599, h: 300 },
          { clipId: 'x', w: 9, h: 9 },
          { clipId: 'b.mp4', w: -1, h: 300 },
          null,
          { clipId: 7, w: 5, h: 5 },
        ],
      },
    });
    expect(s.tileSize('c.mp4')).toEqual({ w: 1200, h: 680, n: 3, layout: 'spotlight', zoom: 1 });
    expect(s.tileSize('a.mp4')).toEqual({ w: 599, h: 300, n: 3, layout: 'spotlight', zoom: 1 });
    expect(s.tileSize('x')).toBeNull();
    expect(s.tileSize('b.mp4')).toBeNull();
    await s.onMessage({ type: 'tiles', order: ['b.mp4', 'a.mp4'], capture: true });
    expect(s.order).toEqual(['b.mp4', 'a.mp4']);
    expect(s.capture).toBe(true);
    await s.onMessage({ type: 'tiles', order: [] });
    expect(s.order).toEqual(['b.mp4', 'a.mp4']);
    await s.onMessage({ type: 'capture', on: false });
    expect(s.capture).toBe(false);
    expect(refreshed).toBeGreaterThanOrEqual(4);
  });

  it('passes the page requests to their callbacks, reading files and thumbnails by clip id only', async () => {
    const { s, calls } = make();
    s.addClip(vclip('b.mp4'));
    await s.onMessage({ type: 'playbackPrefs', volume: 0.5 });
    await s.onMessage({ type: 'copyText', text: 42 });
    await s.onMessage({ type: 'saveFrame', clipId: 'b.mp4' });
    await s.onMessage({ type: 'openSettings' });
    await s.onMessage({ type: 'openUrl' });
    await s.onMessage({ type: 'external', clipId: 'a.mp4' });
    await s.onMessage({ type: 'fullscreen' });
    await s.onMessage({ type: 'rail', op: 'list' });
    await s.onMessage({ type: 'neighbour', dir: 1 });
    await s.onMessage({ type: 'readBlock', clipId: 'b.mp4', pos: 0, len: 10 });
    await s.onMessage({ type: 'readBlock', clipId: 'zzz', pos: 0, len: 10 });
    await s.onMessage({ type: 'readBlock', key: 'A', pos: 0, len: 10 });
    await s.onMessage({ type: 'thumb', clipId: 'a.mp4', id: 3 });
    await s.onMessage(null);
    await s.onMessage({ type: 'unknown' });
    expect(calls.map((c) => c[0])).toEqual([
      'playbackPrefs',
      'copyText',
      'saveFrame',
      'openSettings',
      'openUrl',
      'external',
      'fullscreen',
      'rail',
      'rail',
      'readBlock',
      'thumb',
    ]);
    expect(calls[0]?.[1]).toMatchObject({ volume: 0.5 });
    expect(calls[0]?.[2]).toBe(s);
    expect(calls[1]?.[1]).toBe('42');
    expect(calls[6]?.[1]).toBeUndefined();
    expect(calls[9]?.[1]).toMatchObject({ fsPath: '/v/b.mp4' });
    expect(calls[9]?.[2]).toMatchObject({ pos: 0 });
    expect(calls[10]?.[1]).toMatchObject({ id: 'a.mp4' });
  });

  it('describes clips to the page with their probed facts and never a path', async () => {
    const probed = (name: string, more: Record<string, unknown>): ClipInput => ({ ...vclip(name), ...more });
    const { s, posts } = make({
      initialClip: probed('a.mp4', {
        size: 1000,
        duration: 2.5,
        fps: 25,
        frames: 62,
        width: 640,
        height: 360,
        codec: 'h264',
      }),
      onReplacePick: () => probed('r.mkv', { meta: { size: 77, native: true, codec: 'prores', fsPath: '/secret' } }),
    });
    await s.onMessage({ type: 'ready' });
    const st = posts.shift();
    expect(st).toMatchObject({
      clips: [
        desc('a.mp4', { size: 1000, duration: 2.5, fps: 25, frames: 62, width: 640, height: 360, codec: 'h264' }),
      ],
    });
    s.addClip(probed('n.mov', { size: 5e9, native: true, hasAudio: false, kind: 'remote', duration: -1, fps: 'x' }));
    const ov = posts.pop();
    expect(ov).toMatchObject({ clip: desc('n.mov', { size: 5e9, native: true, hasAudio: false, kind: 'remote' }) });
    await s.onMessage({ type: 'replaceVideo', clipId: 'n.mov' });
    const rt = posts.pop();
    expect(rt).toMatchObject({ clip: desc('r.mkv', { size: 77, native: true, codec: 'prores' }) });
    expect(JSON.stringify([st, ov, rt])).not.toMatch(/\/v\/|file:|secret|fsPath|uri/);
    expect(clipDescriptor({ id: 'q', label: 'q' })).toEqual(desc('q'));
    expect(clipDescriptor({ id: 'q', label: 'q', sourceKind: 'sequence', kind: 'url' }).sourceKind).toBe('sequence');
    expect(clipDescriptor({ id: 'q', label: 'q', kind: 'remote' }).sourceKind).toBe('file');
  });

  it('keeps native decoder replies on the clip they belong to', async () => {
    const got: Array<[string, unknown]> = [];
    const { s, posts } = make({
      initialClip: { ...vclip('a.mp4'), native: true },
      onNative: (c, m) => {
        got.push([c.id, (m as { m: { type: string } }).m.type]);
      },
    });
    await s.onMessage({ type: 'nd', m: { type: 'open' } });
    expect(got).toEqual([['a.mp4', 'open']]);
    s.addClip({ ...vclip('b.mp4'), native: true });
    await s.onMessage({ type: 'ready' });
    posts.length = 0;
    await s.onMessage({ type: 'nd', key: 'b.mp4', clipId: 'b.mp4', m: { type: 'open' } });
    await s.onMessage({ type: 'nd', clipId: 'a.mp4', m: { type: 'seek', t: 1 } });
    await s.onMessage({ type: 'nd', key: 'b.mp4', m: { type: 'seek', t: 2 } });
    await s.onMessage({ type: 'nd', clipId: 'zzz', m: { type: 'open' } });
    await s.onMessage({ type: 'nd', m: { type: 'open' } });
    expect(got.slice(1)).toEqual([
      ['b.mp4', 'open'],
      ['a.mp4', 'seek'],
      ['b.mp4', 'seek'],
    ]);
    expect(s.postNativeReply('a.mp4', { type: 'frame', n: 1 } as never)).toBe(true);
    expect(s.postNativeReply('b.mp4', { type: 'frame', n: 7 } as never)).toBe(true);
    expect(s.postNativeReply('a.mp4', { type: 'frame', n: 2 } as never)).toBe(true);
    expect(s.postNativeReply('zzz', { type: 'frame' } as never)).toBe(false);
    expect(
      posts.map((m) => (m.type === 'nd' ? [m.type, m.clipId, m.key, (m.m as unknown as { n: number }).n] : [m.type])),
    ).toEqual([
      ['nd', 'a.mp4', 'a.mp4', 1],
      ['nd', 'b.mp4', 'b.mp4', 7],
      ['nd', 'a.mp4', 'a.mp4', 2],
    ]);
  });

  it('drops a tile the page closed, frees its slot and refreshes the rail marks', async () => {
    const { s, panel } = make({ maxVideos: 2 });
    let refreshed = 0;
    s.setRail({
      refreshMembers: () => {
        refreshed++;
      },
    });
    expect(s.addClip(vclip('b.mp4'))).toBe(true);
    expect(s.addClip(vclip('c.mp4'))).toBe(false);
    expect(s.members()).toEqual(['/v/a.mp4', '/v/b.mp4']);
    await s.onMessage({ type: 'tileSize', clipId: 'b.mp4', w: 10, h: 10 });
    await s.onMessage({ type: 'tiles', tabId: 't1', tiles: ['a.mp4', 'b.mp4'], current: 'a.mp4' });
    const before = refreshed;
    await s.onMessage({ type: 'tiles', tabId: 't1', tiles: ['a.mp4'], current: 'a.mp4' });
    expect(s.order).toEqual(['a.mp4']);
    expect(s.clips.map((c) => c.id)).toEqual(['a.mp4']);
    expect(panel.title).toBe('a.mp4');
    expect(s.members()).toEqual(['/v/a.mp4']);
    expect(refreshed).toBeGreaterThan(before);
    expect(s.tileSize('b.mp4')).toBeNull();
    expect(s.addClip(vclip('c.mp4'))).toBe(true);
    await s.onMessage({ type: 'capture', on: true });
    expect(s.capture).toBe(true);
  });

  it('reads the tile size the page posts as a tile or with a clip id, and ignores bad ones', async () => {
    const sizes: Array<[unknown, string | null]> = [];
    const { s } = make({
      onTileSize: (size, c) => {
        sizes.push([size, c && c.id]);
      },
    });
    expect(s.lastTileSize).toBeNull();
    const t = { w: 800, h: 450, n: 2, layout: 'grid', zoom: 1, rate: 1 };
    await s.onMessage({ type: 'tileSize', tile: t });
    expect(s.lastTileSize).toEqual(t);
    expect(sizes).toEqual([[t, null]]);
    await s.onMessage({ type: 'tileSize', clipId: 'a.mp4', w: 320, h: 180 });
    expect(s.tileSize('a.mp4')).toEqual({ w: 320, h: 180 });
    expect(sizes[1]).toEqual([{ w: 320, h: 180 }, 'a.mp4']);
    await s.onMessage({ type: 'tileSize', tile: { w: 0, h: 450 } });
    await s.onMessage({ type: 'tileSize', clipId: 'gone', w: 1, h: 1 });
    expect(sizes).toHaveLength(2);
    expect(s.lastTileSize).toEqual({ w: 320, h: 180 });
  });

  it('ends capture and drops later posts and messages once disposed', async () => {
    const { s, calls, posts } = make({ capture: true });
    await s.onMessage({ type: 'ready' });
    s.dispose();
    s.dispose();
    expect(calls.filter((c) => c[0] === 'dispose')).toHaveLength(1);
    expect(s.shouldCapture()).toBe(false);
    expect(s.addClip(vclip('b.mp4'))).toBe(false);
    const n = posts.length;
    await s.onMessage({ type: 'copyText', text: 'x' });
    s.post({ type: 'toast', text: 'late' });
    expect(posts).toHaveLength(n);
    expect(calls.filter((c) => c[0] === 'copyText')).toHaveLength(0);
  });

  it('routes a new video to the most recently active capturing session, else to a new tab', async () => {
    const reg = createUnifiedRegistry();
    const one = make().s;
    const two = make({ initialClip: vclip('x.mp4') }).s;
    reg.add(one);
    reg.add(two);
    expect(reg.routeOpen(vclip('n.mp4'))).toEqual({ captured: false });
    one.setCapture(true);
    two.setCapture(true);
    let r = reg.routeOpen(vclip('n.mp4'));
    expect(r).toMatchObject({ captured: true, session: two, added: true });
    one.setActive(true);
    r = reg.routeOpen(vclip('m.mp4'));
    expect(r).toMatchObject({ captured: true, session: one });
    expect(one.order).toEqual(['a.mp4', 'm.mp4']);
    r = reg.routeOpen(vclip('m.mp4'));
    expect(r).toMatchObject({ captured: true, session: one, added: false });
    await one.onMessage({ type: 'capture', on: false });
    r = reg.routeOpen(vclip('k.mp4'));
    expect(r).toMatchObject({ captured: true, session: two });
    two.dispose();
    expect(reg.routeOpen(vclip('j.mp4'))).toEqual({ captured: false });
    expect(reg.sessions).not.toContain(two);
    one.setCapture(true);
    for (const n of ['p', 'q']) expect(reg.routeOpen(vclip(`${n}.mp4`)).captured).toBe(true);
    expect(one.clips).toHaveLength(4);
    expect(reg.routeOpen(vclip('full.mp4'))).toEqual({ captured: false });
    one.leaveCompare('a.mp4');
    expect(one.capture).toBe(false);
    expect(reg.capturing()).toBeNull();
  });

  it('keeps a clip in flight when an earlier tiles report arrives, and removes it once the page acknowledged it', async () => {
    const { s } = make();
    await s.onMessage({ type: 'ready' });
    expect(s.addClip(vclip('b.mp4'))).toBe(true);
    expect(s.addClip(vclip('c.mp4'))).toBe(true);
    await s.onMessage({ type: 'tiles', tiles: ['a.mp4', 'b.mp4'] });
    expect(s.order).toEqual(['a.mp4', 'b.mp4', 'c.mp4']);
    expect(s.clips).toHaveLength(3);
    await s.onMessage({ type: 'tiles', tiles: ['a.mp4', 'b.mp4', 'c.mp4'] });
    await s.onMessage({ type: 'tiles', tiles: ['a.mp4', 'b.mp4'] });
    expect(s.order).toEqual(['a.mp4', 'b.mp4']);
    expect(s.clips).toHaveLength(2);
  });

  it('keeps acknowledged tiles reloaded together in flight when the page reports the first reload alone', async () => {
    const { s } = make();
    await s.onMessage({ type: 'ready' });
    s.addClip(vclip('b.mp4'));
    s.addClip(vclip('c.mp4'));
    await s.onMessage({ type: 'tiles', tiles: ['a.mp4', 'b.mp4', 'c.mp4'] });
    const reloaded = [
      s.reloadClip('a.mp4', { ...vclip('a.mp4'), id: 'a_r1' }),
      s.reloadClip('b.mp4', { ...vclip('b.mp4'), id: 'b_r2' }),
      s.reloadClip('c.mp4', { ...vclip('c.mp4'), id: 'c_r3' }),
    ];
    expect(reloaded).toEqual(['a_r1', 'b_r2', 'c_r3']);
    await s.onMessage({ type: 'tiles', tiles: ['a_r1', 'b.mp4', 'c.mp4'] });
    expect(s.order).toEqual(['a_r1', 'b_r2', 'c_r3']);
    await s.onMessage({ type: 'tiles', tiles: ['a_r1', 'b_r2', 'c_r3'] });
    await s.onMessage({ type: 'tiles', tiles: ['a_r1', 'b_r2'] });
    expect(s.order).toEqual(['a_r1', 'b_r2']);
  });

  it('hands each remaining player message to its callback with the clip it names, else the first one shown', async () => {
    const calls: unknown[][] = [];
    const rec =
      (name: string) =>
      (...a: unknown[]): void => {
        calls.push([name, ...a]);
      };
    const { s } = make({
      onLoadSubs: rec('loadSubs'),
      onCopyLink: rec('copyLink'),
      onExportAb: rec('exportAb'),
      onExactFrame: rec('exact'),
      onPos: rec('pos'),
      onAction: rec('action'),
      onTranscodePref: rec('transcodePref'),
      onTranscodeResolution: rec('transcodeResolution'),
      onOriginalTile: rec('originalTile'),
      onQuality: rec('quality'),
      onRailAdopted: rec('railAdopted'),
    });
    s.addClip(vclip('b.mp4'));
    await s.onMessage({ type: 'loadSubs', clipId: 'b.mp4' });
    await s.onMessage({ type: 'copyLink', frame: 3, t: 0.12 });
    await s.onMessage({ type: 'copyLink', clipId: 'gone', frame: 3 });
    for (const type of ['exportRange', 'clipRange', 'ffmpegRange'])
      await s.onMessage({ type, clipId: 'b.mp4', range: { a: 1, b: 2 } });
    await s.onMessage({ type: 'exportFrame', id: 4, frame: 9, data: new Uint8Array(1) });
    await s.onMessage({ type: 'grabExactFrame', key: 'b.mp4', reqId: 1, t: 2 });
    await s.onMessage({ type: 'pos', clipId: 'b.mp4', t: 12.5, d: 60 });
    await s.onMessage({ type: 'pos', t: -1 });
    await s.onMessage({ type: 'pos', clipId: 'a.mp4', t: 'x' });
    await s.onMessage({ type: 'action', id: 'fullRes' });
    await s.onMessage({ type: 'action', id: 7 });
    await s.onMessage({ type: 'whenSlow', value: 'skip' });
    await s.onMessage({ type: 'transcodePref', mode: 'off' });
    await s.onMessage({ type: 'transcodeResolution', height: 720 });
    await s.onMessage({ type: 'originalTile', clipId: 'b.mp4' });
    await s.onMessage({ type: 'quality', pick: 'auto' });
    await s.onMessage({ type: 'railAdopted', id: 2, ok: true });
    const first = (a: unknown): unknown => {
      if (a === null) return null;
      if (typeof a === 'string') return a;
      const f = a as { label?: string; id?: unknown; mode?: unknown };
      return f.label ? f.id : f.mode || f.id;
    };
    expect(calls.map((c) => [c[0], first(c[1])])).toEqual([
      ['loadSubs', 'b.mp4'],
      ['copyLink', 'a.mp4'],
      ['exportAb', 'exportRange'],
      ['exportAb', 'clipRange'],
      ['exportAb', 'ffmpegRange'],
      ['exportAb', 'exportFrame'],
      ['exact', 'b.mp4'],
      ['pos', 'b.mp4'],
      ['action', 'fullRes'],
      ['action', 'whenSlow'],
      ['transcodePref', 'off'],
      ['transcodeResolution', null],
      ['originalTile', 'b.mp4'],
      ['quality', 'a.mp4'],
      ['railAdopted', 2],
    ]);
    expect(calls.find((c) => c[0] === 'exportAb')?.[2]).toMatchObject({ id: 'b.mp4' });
    expect(calls.find((c) => c[0] === 'pos')?.[2]).toEqual({ t: 12.5, d: 60 });
    expect(s.positionOf('b.mp4')).toEqual({ t: 12.5, d: 60 });
    expect(s.positionOf('a.mp4')).toBeNull();
    expect(calls.find((c) => c[0] === 'action' && c[1] === 'whenSlow')?.[2]).toMatchObject({ value: 'skip' });
    expect(s.clipFor({ clipId: 'zzz' })).toBeNull();
    expect(s.clipFor({})?.id).toBe('a.mp4');
    expect(s.clipFor({ key: 'b.mp4' })?.id).toBe('b.mp4');
  });

  it('sends a frame link, saved position and rail carry with the first sessionState only, and goto live', async () => {
    const { s, posts } = make({
      initialClip: { ...vclip('a.mp4'), kind: 'url', goto: { frame: 5, junk: 1 }, meta: { savedPos: { t: 3 } } },
      openTarget: { goto: { t: 1.5, mode: 'paused' }, savedPos: { t: 40, d: 100 }, railCarry: { open: true } },
    });
    expect(s.openTarget).toMatchObject({
      goto: { t: 1.5, mode: 'paused' },
      savedPos: { t: 40, d: 100 },
      railCarry: { open: true },
    });
    await s.onMessage({ type: 'ready' });
    const st = posts.shift();
    expect(st).toMatchObject({
      sourceKind: 'url',
      goto: { t: 1.5, mode: 'paused' },
      savedPos: { t: 40, d: 100 },
      railCarry: { open: true },
    });
    expect((st as unknown as { clips: unknown[] }).clips[0]).toEqual(
      desc('a.mp4', { kind: 'url', sourceKind: 'url', goto: { frame: 5 }, savedPos: { t: 3, d: 0 } }),
    );
    expect(s.openTarget).toBeNull();
    await s.onMessage({ type: 'ready' });
    const again = posts.shift();
    expect(again).not.toHaveProperty('goto');
    expect(again).not.toHaveProperty('railCarry');
    expect(s.goto({ frame: 10, t: 0.4 })).toBe(true);
    expect(posts.pop()).toEqual({ type: 'goto', frame: 10, t: 0.4 });
    expect(s.goto({ frame: -1 })).toBe(false);
    expect(s.goto(null)).toBe(false);
    expect(s.goto({ t: 2 }, 'a.mp4')).toBe(true);
    expect(posts.pop()).toEqual({ type: 'goto', t: 2, clipId: 'a.mp4' });
    s.setOpenTarget({ goto: { bad: 1 } as never });
    expect(s.openTarget).toBeNull();
  });

  it('reloads a clip as the same tile under a new id at its last position, without reloading the webview', async () => {
    const { s, posts, panel } = make();
    s.addClip(vclip('b.mp4'));
    await s.onMessage({ type: 'ready' });
    await s.onMessage({ type: 'tileSize', clipId: 'b.mp4', w: 320, h: 180 });
    await s.onMessage({ type: 'pos', clipId: 'b.mp4', t: 7, d: 20 });
    posts.length = 0;
    const html = panel.webview.html;
    expect(s.reloadClip('b.mp4', { ...vclip('b.mp4'), size: 99 })).toBe('clip1');
    expect(posts.pop()).toMatchObject({
      type: 'replaceTile',
      oldId: 'b.mp4',
      newId: 'clip1',
      reload: true,
      clip: { size: 99, savedPos: { t: 7, d: 20 } },
    });
    expect(s.order).toEqual(['a.mp4', 'clip1']);
    expect(s.tileSize('clip1')).toEqual({ w: 320, h: 180 });
    expect(s.positionOf('clip1')).toEqual({ t: 7, d: 20 });
    expect(s.positionOf('b.mp4')).toBeNull();
    expect(panel.webview.html).toBe(html);
    expect(s.reloadClip('clip1', { ...vclip('b.mp4'), id: 'b2' })).toBe('b2');
    expect(s.reloadClip('nope', vclip('q.mp4'))).toBeNull();
    expect(s.reloadClip('b2', vclip('a.mp4'))).toBeNull();
    expect(s.order).toEqual(['a.mp4', 'b2']);
  });

  it('batches host changes into one page: nothing posts one by one, a nested batch does not render, a failure still renders', async () => {
    const { s, posts, panel } = make({ renderHtml: () => input });
    await s.onMessage({ type: 'ready' });
    expect(s.addClip(vclip('b.mp4'))).toBe(true);
    posts.length = 0;
    let htmlSets = 0;
    let html = panel.webview.html;
    Object.defineProperty(panel.webview, 'html', {
      get: () => html,
      set: (v: string) => {
        htmlSets++;
        html = v;
      },
    });

    const out = s.batch(() => {
      expect(s.batching).toBe(true);
      s.reloadClip('a.mp4', { ...vclip('a.mp4'), id: 'a2' });
      s.batch(() => s.replaceClip('b.mp4', vclip('c.mp4')));
      expect(htmlSets).toBe(0);
      s.addClip(vclip('a2.mp4'));
      s.removeClip('a2.mp4');
      s.post({ type: 'toast', text: 'kept', ms: 1 });
      return 'done';
    });
    expect(out).toBe('done');
    expect(s.batching).toBe(false);
    expect(posts.map((m) => m.type)).toEqual([]);
    expect(htmlSets).toBe(1);
    expect(s.ready).toBe(false);
    await s.onMessage({ type: 'ready' });
    expect(posts.map((m) => m.type)).toEqual(['sessionState', 'toast']);
    expect(posts[0]).toMatchObject({ order: ['a2', 'c.mp4'] });

    posts.length = 0;
    htmlSets = 0;
    let release = (): void => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const p = s.batch(async () => {
      await gate;
      s.replaceClip('c.mp4', vclip('d.mp4'));
    });
    expect(s.batching).toBe(true);
    expect(htmlSets).toBe(0);
    release();
    await p;
    expect([s.batching, htmlSets, posts.length]).toEqual([false, 1, 0]);
    await expect(
      s.batch(async () => {
        s.replaceClip('d.mp4', vclip('e.mp4'));
        await Promise.resolve();
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect([s.batching, htmlSets, s.order]).toEqual([false, 2, ['a2', 'e.mp4']]);
    expect(() =>
      s.batch(() => {
        throw new Error('sync');
      }),
    ).toThrow('sync');
    expect([s.batching, htmlSets]).toEqual([false, 3]);
    await s.onMessage({ type: 'ready' });
    posts.length = 0;
    s.replaceClip('e.mp4', vclip('f.mp4'));
    expect(posts.map((m) => m.type)).toEqual(['replaceTile']);
  });

  it('lets replies reach the old page during a batch, holds only tile changes and notices, and never forwards a late reply to the new page', async () => {
    const { s, posts } = make({ renderHtml: () => input });
    s.render();
    await s.onMessage({ type: 'ready' });
    expect(s.addClip(vclip('b.mp4'))).toBe(true);
    posts.length = 0;
    let release = (): void => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const done = s.batch(async () => {
      s.replaceClip('b.mp4', vclip('c.mp4'));
      s.post({ type: 'block', pos: 0, data: 'x' } as never);
      expect(s.postNativeReply('a.mp4', { type: 'frame', n: 1 } as never)).toBe(true);
      s.post({ type: 'thumb', id: 1 } as never);
      s.post({ type: 'exactFrame', id: 2 } as never);
      s.post({ type: 'toast', text: 'later', ms: 1 });
      await gate;
      s.post({ type: 'block', pos: 1, data: 'y' } as never);
    });
    expect(posts.map((m) => m.type)).toEqual(['block', 'nd', 'thumb', 'exactFrame']);
    release();
    await done;
    expect(posts.map((m) => m.type)).toEqual(['block', 'nd', 'thumb', 'exactFrame', 'block']);
    expect(s.ready).toBe(false);
    s.post({ type: 'block', pos: 2, data: 'z' } as never);
    posts.length = 0;
    await s.onMessage({ type: 'ready' });
    expect(posts.map((m) => m.type)).toEqual(['sessionState', 'toast']);
    expect(toasts(posts)[0]).toBe('later');
  });
});

describe('UnifiedSession<TClip>: the host keeps its own clip type', () => {
  interface HostClip extends UnifiedClip {
    readonly fsPath: string;
    readonly tag: 'host';
    readonly decision: { readonly method: string } | null;
  }
  const hostClip = (name: string): Omit<HostClip, 'id' | 'label'> => ({
    fsPath: `/v/${name}`,
    tag: 'host',
    decision: { method: name },
  });

  it('hands every callback, lookup and registry route the typed clip, ids and labels settled', async () => {
    const seen: HostClip[] = [];
    const registry = createUnifiedRegistry<HostClip>();
    const s = createUnifiedSession<HostClip>({
      initialClip: hostClip('a.mp4'),
      capture: true,
      onPos: (c) => {
        seen.push(c);
      },
      onReplacePick: () => hostClip('r.mp4'),
    });
    registry.add(s);
    expectTypeOf(s.clips).toEqualTypeOf<HostClip[]>();
    expectTypeOf(s.clipOf).returns.toEqualTypeOf<HostClip | null>();
    expectTypeOf(registry.sessions).toEqualTypeOf<UnifiedSession<HostClip>[]>();
    const routed = registry.routeOpen(hostClip('b.mp4'));
    expect(routed).toMatchObject({ captured: true, added: true });
    const [a, b] = s.clips;
    expect(a).toMatchObject({ id: 'clip1', label: 'a.mp4', tag: 'host', decision: { method: 'a.mp4' } });
    expect(b?.decision?.method).toBe('b.mp4');
    await s.onMessage({ type: 'pos', clipId: b?.id, t: 4, d: 10 });
    expect(seen.map((c) => c.decision?.method)).toEqual(['b.mp4']);
    await s.onMessage({ type: 'replaceVideo', clipId: a?.id });
    expect(s.clips.map((c) => c.fsPath)).toEqual(['/v/r.mp4', '/v/b.mp4']);
  });
});
