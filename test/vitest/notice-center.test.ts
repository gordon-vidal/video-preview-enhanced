import { describe, expect, it } from 'vitest';
import {
  NoticeCenter,
  type IPageNotices,
  type NoticeDismissals,
  type PageNotice,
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
  const center = new NoticeCenter({
    send: (c) => {
      sent.push(c);
    },
  });
  const board = center.open({
    dismissals,
    onDismiss: (kind, d) => {
      dismissed.push([kind, d]);
    },
  });
  return { center, board, sent, dismissed };
}

describe('IPageNotices: the waiting queue', () => {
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
    center.list({
      id: 'n1',
      priority: 'warning',
      text: 'First',
      actions: [
        { id: 'go', label: 'Go' },
        { id: 'x', label: '  ' },
      ],
      dismissible: true,
    });
    center.list({
      id: 'n1',
      priority: 'warning',
      text: 'Second',
      actions: [{ id: 'go', label: 'Go' }],
      dismissible: false,
    });
    const [only] = center.listed.value;
    expect(center.listed.value).toHaveLength(1);
    expect(only).toMatchObject({ id: 'n1', text: 'Second', actions: [{ id: 'go', label: 'Go' }], dismissible: false });
    expect(center.dismiss('n1')).toBe(false);
  });

  it('shows no button whose label is blank', () => {
    const { board } = rig();
    board.show({ kind: 'info', text: 'Hi', action: { label: ' ', id: 'a' }, settings: { label: 'Settings', id: 's' } });
    expect(board.current.value).toMatchObject({
      kind: 'info',
      text: 'Hi',
      action: null,
      settings: { label: 'Settings' },
      hide: null,
    });
  });

  it('records a dismissal of a built-in notice under its kind', () => {
    const { board, dismissed } = rig();
    board.maybeShowSlowPlayback({ variant: 'skip' });
    expect(board.closeByUser()).toBe(true);
    expect(dismissed).toEqual([['slowPlayback', { slowPlayback: true }]]);
    expect(board.maybeShowSlowPlayback('every')).toBe(false);
  });
});
