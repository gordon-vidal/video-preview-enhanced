import { describe, expect, it } from 'vitest';
import {
  LIVE_STATUS_TOAST_KEY, NoticeCenter, shouldSuppressToast, type IPageNotices, type NoticeDismissals, type PageNotice,
} from '../../media/session/NoticeCenter';
import type { NoticeHostCommand } from '../../media/session/contracts';

interface Rig {
  readonly center: NoticeCenter;
  readonly board: IPageNotices;
  readonly sent: NoticeHostCommand[];
  readonly dismissed: [string, NoticeDismissals][];
}

function rig(dismissals: unknown = {}): Rig {
  const sent: NoticeHostCommand[] = [];
  const dismissed: [string, NoticeDismissals][] = [];
  const center = new NoticeCenter({ send: (c) => { sent.push(c); } });
  const board = center.open({ dismissals, onDismiss: (kind, d) => { dismissed.push([kind, d]); } });
  return { center, board, sent, dismissed };
}

const WORDINGS = [
  'Decoding stopped.',
  'Something entirely different',
  'Die Wiedergabe wurde angehalten',
  '',
] as const;

describe('shouldSuppressToast: a keyed toast is matched by its key, never its wording', () => {
  it.each(WORDINGS.filter((w) => w))('suppresses a toast keyed like the open notice whatever it says: %s', (text) => {
    const open = { noticeKey: 'decodeStopped', noticeKind: 'error', noticeText: 'Playback stopped at 0:12.' };
    expect(shouldSuppressToast({ text, key: 'decodeStopped' }, open)).toBe(true);
    expect(shouldSuppressToast({ text, key: 'error' }, open)).toBe(true);
    expect(shouldSuppressToast({ text, key: 'reducedRes' }, open)).toBe(false);
  });

  it('keeps a keyed toast whose text equals the banner but whose key names something else', () => {
    const open = { noticeKey: 'slowPlayback', noticeKind: 'slowPlayback', noticeText: 'Skipping frames to keep real-time speed' };
    expect(shouldSuppressToast({ text: 'Skipping frames to keep real-time speed', key: 'speedChange' }, open)).toBe(false);
    expect(shouldSuppressToast('Skipping frames to keep real-time speed', open)).toBe(true);
  });

  it('matches the Live chip by key alone', () => {
    expect(shouldSuppressToast({ text: 'Live: 960×540', key: LIVE_STATUS_TOAST_KEY }, { liveChipVisible: true })).toBe(true);
    expect(shouldSuppressToast({ text: 'Live: 960×540', key: LIVE_STATUS_TOAST_KEY }, { liveChipVisible: false })).toBe(false);
    expect(shouldSuppressToast({ text: 'Transcoding', key: 'abCleared' }, { liveChipVisible: true })).toBe(false);
  });

  it('falls back to the wording only for a plain toast without a key', () => {
    expect(shouldSuppressToast('Transcoding', { liveChipVisible: true })).toBe(true);
    expect(shouldSuppressToast('Volume 80%', { liveChipVisible: true, noticeText: 'Volume 80% is loud' })).toBe(false);
    expect(shouldSuppressToast('', {})).toBe(true);
    expect(shouldSuppressToast({ text: '   ', key: 'x' }, { noticeKey: 'y' })).toBe(true);
  });
});

describe('IPageNotices: toast dedupe follows the open notice by key', () => {
  it('suppresses a keyed toast for the notice shown now, not for one waiting or closed', () => {
    const { board } = rig();
    expect(board.shouldSuppressToast({ text: 'anything', key: 'decodeStopped' })).toBe(false);
    board.show({ kind: 'error', key: 'decodeStopped', text: 'Playback stopped at 0:12.' });
    for (const text of WORDINGS.filter((w) => w)) {
      expect(board.shouldSuppressToast({ text, key: 'decodeStopped' })).toBe(true);
    }
    expect(board.shouldSuppressToast({ text: 'Playback stopped at 0:12.', key: 'other' })).toBe(false);
    board.show({ kind: 'info', key: 'hint', text: 'A hint' });
    expect(board.pendingKinds()).toEqual(['info']);
    expect(board.shouldSuppressToast({ text: 'A hint', key: 'hint' })).toBe(false);
    board.close();
    expect(board.kind()).toBe('info');
    expect(board.shouldSuppressToast({ text: 'x', key: 'hint' })).toBe(true);
    expect(board.shouldSuppressToast({ text: 'x', key: 'decodeStopped' })).toBe(false);
    board.close();
    expect(board.shouldSuppressToast({ text: 'x', key: 'hint' })).toBe(false);
  });

  it('gives every built-in notice an explicit key that a toast can name', () => {
    const { board } = rig();
    board.showClipRefusal({ transcoded: true });
    expect(board.shouldSuppressToast({ text: 'reworded', key: 'clipRefusal' })).toBe(true);
    board.close();
    expect(board.maybeShowReducedRes({ nativeLossy: true, video: { width: 1280, height: 720, depth: 8 } })).toBe(true);
    expect(board.shouldSuppressToast({ text: 'reworded', key: 'reducedRes' })).toBe(true);
    board.close();
    expect(board.maybeShowSlowPlayback('every')).toBe(true);
    expect(board.shouldSuppressToast({ text: 'reworded', key: 'slowPlayback' })).toBe(true);
  });

  it('dedupes the waiting queue by key, not by text', () => {
    const { board } = rig();
    board.show({ kind: 'error', key: 'boom', text: 'Boom' });
    const waiting: PageNotice[] = [
      { kind: 'info', key: 'a', text: 'Same words' },
      { kind: 'info', key: 'b', text: 'Same words' },
      { kind: 'info', key: 'a', text: 'Newer words for a' },
    ];
    for (const n of waiting) expect(board.show(n)).toBe(false);
    expect(board.pendingKinds()).toEqual(['info', 'info']);
    board.close();
    expect(board.current.value?.text).toBe('Same words');
    board.close();
    expect(board.current.value?.text).toBe('Newer words for a');
    board.close();
    expect(board.isOpen()).toBe(false);
  });
});

describe('NoticeCenter: typed specs', () => {
  it('lists a typed spec, drops blank actions and keeps the newest revision per id', () => {
    const { center } = rig();
    center.list({ id: 'n1', priority: 'warning', text: 'First', actions: [{ id: 'go', label: 'Go' }, { id: 'x', label: '  ' }], dismissible: true });
    center.list({ id: 'n1', priority: 'warning', text: 'Second', actions: [{ id: 'go', label: 'Go' }], dismissible: false });
    const [only] = center.listed.value;
    expect(center.listed.value).toHaveLength(1);
    expect(only).toMatchObject({ id: 'n1', text: 'Second', actions: [{ id: 'go', label: 'Go' }], dismissible: false });
    expect(center.dismiss('n1')).toBe(false);
  });

  it('shows no button whose label is blank', () => {
    const { board } = rig();
    board.show({ kind: 'info', text: 'Hi', action: { label: ' ', id: 'a' }, settings: { label: 'Settings', id: 's' } });
    expect(board.current.value).toMatchObject({ kind: 'info', text: 'Hi', action: null, settings: { label: 'Settings' }, hide: null });
  });

  it('records a dismissal of a built-in notice under its kind', () => {
    const { board, dismissed } = rig();
    board.maybeShowSlowPlayback({ variant: 'skip' });
    expect(board.closeByUser()).toBe(true);
    expect(dismissed).toEqual([['slowPlayback', { slowPlayback: true }]]);
    expect(board.maybeShowSlowPlayback('every')).toBe(false);
  });
});
