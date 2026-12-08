import { describe, expect, it, vi } from 'vitest';
import {
  createUnifiedRegistry, createUnifiedSession, DEFAULT_MAX,
} from '../../src/ts/unified-session';
import type {
  ClipInput, SessionEvent, SessionPanel, SessionWebview, UnifiedSession, UnifiedSessionDeps,
} from '../../src/ts/unified-session';
import type { HostToPage, WireProblem } from '../../src/ts/host-wire';
import type { UnifiedHtmlInput } from '../../src/ts/unified-html';

class FakeWebview implements SessionWebview {
  html = '';
  readonly posted: HostToPage[] = [];
  postMessage(message: HostToPage): boolean { this.posted.push(message); return true; }
  types(): string[] { return this.posted.map((m) => m.type); }
}

class FakePanel implements SessionPanel {
  title = '';
  readonly webview = new FakeWebview();
}

const PAGE: UnifiedHtmlInput = {
  cspSource: 'csp', uri: (...p) => `media/${p.join('/')}`, base: 'base', loader: 'libav-1-vpe.js', nonce: 'n', cfg: {},
};

interface Rig {
  readonly s: UnifiedSession;
  readonly panel: FakePanel;
  readonly posted: HostToPage[];
  readonly types: () => string[];
}

function rig(deps: Partial<UnifiedSessionDeps> = {}): Rig {
  const panel = new FakePanel();
  const s = createUnifiedSession({ panel, initialClip: { id: 'a', fsPath: '/videos/a.mp4' }, renderHtml: () => PAGE, ...deps });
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
    const { s, posted, panel } = rig({ openTarget: { goto: { frame: 12 }, savedPos: { t: 3, d: 10 }, fromAutoNext: true } });
    expect(panel.title).toBe('a.mp4');
    expect(s.openTarget).toEqual({ goto: { frame: 12 }, savedPos: { t: 3, d: 10 }, railCarry: null, fromAutoNext: true });
    await s.onMessage({ type: 'ready' });
    expect(s.ready).toBe(true);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({
      type: 'sessionState', order: ['a'], capture: false, maxVideos: DEFAULT_MAX, sourceKind: 'file',
      goto: { frame: 12 }, savedPos: { t: 3, d: 10 }, fromAutoNext: true,
      clips: [{ clipId: 'a', label: 'a.mp4', name: 'a.mp4', hasAudio: true, native: false, kind: 'file', sourceKind: 'file' }],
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
      'openVideo', 'b.mp4 is in compare already', 'openVideo', 'Compare is full (3 videos)',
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

describe('UnifiedSession: page message routing', () => {
  it('picks videos through the host and adds what it returns', async () => {
    const onPickVideo = vi.fn((exclude: string[]) => { expect(exclude).toEqual(['a']); return [clip('b'), clip('c')]; });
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
    await s.onMessage({ type: 'tileSize', tile: { w: 640, h: 360, cols: 2, layout: 'grid', tiles: [{ clipId: 'b', w: 320, h: 180 }] } });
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
    expect(onOther.mock.calls.map((c) => c[0])).toEqual([{ type: 'log', msg: 'hello' }, { type: 'wcFailed', codec: 'avc1' }]);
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
      { direction: 'pageToHost', type: 'pos', fault: 'droppedFields', issues: [{ path: 't', message: 'dropped (a string)' }] },
    ]);
    expect(onPos).not.toHaveBeenCalled();
  });

  it('reports a message its schema refuses and routes nothing', async () => {
    const problems: WireProblem[] = [];
    const onPos = vi.fn();
    const { s } = await readyRig({ onWireProblem: (p) => problems.push(p), onPos });
    const hostile = { type: 'pos' };
    Object.defineProperty(hostile, 't', { enumerable: true, get() { throw new Error('boom'); } });
    await s.onMessage(hostile);
    expect(problems.map((p) => p.fault)).toEqual(['malformed']);
    expect(onPos).not.toHaveBeenCalled();
  });
});

describe('UnifiedSession: lifecycle', () => {
  it('batch renders once at the outermost end, drops tile posts, keeps notices and lets replies through', async () => {
    const { s, types, panel } = await readyRig();
    s.batch(() => {
      s.batch(() => { s.addClip(clip('b')); });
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
    const done = s.batch(() => new Promise<void>((resolve) => { release = resolve; }));
    expect(panel.webview.html).toBe('');
    release();
    await done;
    expect(panel.webview.html).not.toBe('');
    panel.webview.html = '';
    expect(() => s.batch(() => { throw new Error('no'); })).toThrow('no');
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
    expect(posted).toEqual([{ type: 'goto', t: 2, mode: 'exact', clipId: 'a' }, { type: 'goto', frame: 3 }]);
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
