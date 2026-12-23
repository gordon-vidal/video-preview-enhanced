import fc from 'fast-check';
import { beforeEach, describe, expect, it } from 'vitest';
import { ClipRoster, type RosterClip } from '../../src/ts/clip-roster';

const clip = (id: string) => ({ id, fsPath: `/videos/${id}.mp4` });

describe('ClipRoster', () => {
  let roster: ClipRoster<RosterClip>;

  beforeEach(() => {
    roster = new ClipRoster<RosterClip>(clip('a'), 3);
  });

  /** a, b and c, all listed by the page. */
  function listed(): void {
    roster.add(clip('b'));
    roster.add(clip('c'));
    roster.sync(['a', 'b', 'c']);
  }

  it.each([
    [{ fsPath: '/videos/x.mp4' }, { id: 'clip1', label: 'x.mp4' }],
    [{ uri: 'file:///videos/y.mp4' }, { id: 'clip1', label: 'y.mp4' }],
    [
      { id: 'n', label: 'Named', fsPath: '/videos/x.mp4' },
      { id: 'n', label: 'Named' },
    ],
    [{ id: 'n' }, { id: 'n', label: 'n' }],
    [{ id: 'x'.repeat(201) }, { id: 'clip1', label: 'clip1' }],
  ])('settles the id and label of %j', (input, settled) => {
    expect(new ClipRoster<RosterClip>(input, 1).first).toMatchObject(settled);
  });

  it('is full at its limit', () => {
    roster.add(clip('b'));
    expect(roster.full).toBe(false);
    roster.add(clip('c'));
    expect(roster.full).toBe(true);
    expect(roster.size).toBe(3);
  });

  it('finds a duplicate by id or by file, except the clip it replaces', () => {
    expect(roster.duplicateOf({ id: 'a', fsPath: '/other.mp4' })?.id).toBe('a');
    expect(roster.duplicateOf({ id: 'z', fsPath: '/videos/a.mp4' })?.id).toBe('a');
    expect(roster.duplicateOf(clip('a'), 'a')).toBeNull();
    expect(roster.duplicateOf({ id: 'z' })).toBeNull();
  });

  it('adds a clip whose id is shown already under the next free id', () => {
    expect(roster.add(clip('a')).id).toBe('as2');
    expect(roster.add(clip('a')).id).toBe('as3');
    expect(roster.ids).toEqual(['a', 'as2', 'as3']);
  });

  it('replaces and reloads in place; a reload never keeps the old id', () => {
    listed();
    expect(roster.replace('b', clip('d')).id).toBe('d');
    expect(roster.reload('a', clip('a')).id).toBe('clip1');
    expect(roster.reload('c', { ...clip('c'), id: 'c2' }).id).toBe('c2');
    expect(roster.ids).toEqual(['clip1', 'd', 'c2']);
  });

  it('keeps clips reloaded together until the page lists each, though its report still names the old ids', () => {
    listed();
    for (const id of ['a', 'b', 'c']) roster.reload(id, { ...clip(id), id: `${id}2` });
    roster.sync(['a2', 'b', 'c']);
    expect(roster.ids).toEqual(['a2', 'b2', 'c2']);
    roster.sync(['b2', 'c2']);
    expect(roster.ids).toEqual(['b2', 'c2']);
  });

  it('drops what the page closed but not a clip it has not listed yet', () => {
    roster.add(clip('b'));
    roster.sync(['a']);
    expect(roster.ids).toEqual(['a', 'b']);
    roster.sync(['b', 'a']);
    roster.sync(['b']);
    expect(roster.ids).toEqual(['b']);
  });

  it.each([[[]], [['stale']], [[null, 1, {}]]])('ignores a page list with none of its clips: %j', (ids) => {
    listed();
    roster.sync(ids);
    expect(roster.ids).toEqual(['a', 'b', 'c']);
  });

  it.each([[['a', 'b']], [['a', 'b', 'b']], [['a', 'b', 'stale']], [['a', 'b', 'c', 'c']]])(
    'refuses an order that is not a permutation: %j',
    (ids) => {
      listed();
      expect(roster.reorder(ids)).toBe(false);
      expect(roster.ids).toEqual(['a', 'b', 'c']);
    },
  );

  it('takes a permutation as the new order, which also lists every clip', () => {
    roster.add(clip('b'));
    expect(roster.reorder(['b', 'a'])).toBe(true);
    expect(roster.first?.id).toBe('b');
    roster.sync(['a']);
    expect(roster.ids).toEqual(['a']);
  });

  it('removes a shown clip, never an unknown or the last one', () => {
    roster.add(clip('b'));
    expect(roster.remove('stale')).toBe(false);
    expect(roster.remove('a')).toBe(true);
    expect(roster.remove('b')).toBe(false);
    expect(roster.ids).toEqual(['b']);
  });

  it('leaving Compare keeps the one named clip and forgets the clips in flight', () => {
    roster.add(clip('b'));
    expect(roster.keepOnly('stale')).toBe(false);
    expect(roster.keepOnly('a')).toBe(true);
    roster.sync(['a']);
    expect(roster.ids).toEqual(['a']);
  });

  it('hands out copies of its lists', () => {
    roster.clips.pop();
    roster.ids.pop();
    expect(roster.ids).toEqual(['a']);
  });

  it('is never empty and never shows an id twice, whatever the order of edits and page reports', () => {
    const id = fc.constantFrom('a', 'b', 'c', 'd');
    const op = fc.oneof(
      fc.tuple(fc.constantFrom('add', 'remove', 'keepOnly', 'reload'), id),
      fc.tuple(fc.constantFrom('sync', 'reorder'), fc.array(id)),
    );
    const apply = (r: ClipRoster<RosterClip>, [kind, arg]: [string, string | string[]]): void => {
      if (Array.isArray(arg)) {
        if (kind === 'sync') r.sync(arg);
        else r.reorder(arg);
      } else if (kind === 'add') {
        if (!r.full) r.add(clip(arg));
      } else if (kind === 'remove') r.remove(arg);
      else if (kind === 'keepOnly') r.keepOnly(arg);
      else if (r.has(arg)) r.reload(arg, clip(arg));
    };
    fc.assert(
      fc.property(fc.array(op, { maxLength: 30 }), (ops) => {
        const r = new ClipRoster<RosterClip>(clip('a'), 3);
        for (const o of ops) {
          apply(r, o);
          if (r.size < 1 || r.size > 3 || new Set(r.ids).size !== r.size) return false;
        }
        return true;
      }),
      { seed: 20261223 },
    );
  });
});
