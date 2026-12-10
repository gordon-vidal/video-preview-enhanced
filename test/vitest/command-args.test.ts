import { describe, expect, it } from 'vitest';
import { agentPanelMessage, clickedArg, setupStepArg, uriArg, urisArg } from '../../src/ts/activation/command-args';

const uri = (p: string, scheme = 'file') => {
  const u = { scheme, path: p, fsPath: p, with: () => u, toString: () => `${scheme}://${p}` };
  return u;
};

describe('command arguments', () => {
  it('takes a URI and refuses anything else', () => {
    const u = uri('/a.mp4');
    expect(uriArg(u)).toBe(u);
    for (const bad of [
      undefined,
      null,
      'file:///a.mp4',
      42,
      {},
      { scheme: 'file', path: '/a.mp4' },
      { scheme: 1, path: '/a', with: () => null },
    ]) {
      expect(uriArg(bad), JSON.stringify(bad)).toBeUndefined();
    }
  });

  it('tells a missing clicked resource from one that is not a URI', () => {
    const u = uri('/a.mp4');
    expect(clickedArg(undefined)).toBeUndefined();
    expect(clickedArg(u)).toBe(u);
    expect(clickedArg(null)).toBeNull();
    expect(clickedArg('a.mp4')).toBeNull();
  });

  it('keeps only the URIs of a selection and has no list for a non-array', () => {
    const a = uri('/a.mp4');
    const b = uri('/b.mkv');
    expect(urisArg([a, 'junk', null, b])).toEqual([a, b]);
    expect(urisArg([])).toEqual([]);
    expect(urisArg(undefined)).toBeUndefined();
    expect(urisArg(a)).toBeUndefined();
    expect(urisArg('a,b')).toBeUndefined();
  });

  it('takes a walkthrough step id of word characters only', () => {
    expect(setupStepArg('ffmpeg')).toBe('ffmpeg');
    expect(setupStepArg('open-video_2')).toBe('open-video_2');
    for (const bad of [undefined, null, '', 'a b', '../x', 'x'.repeat(41), 7, { id: 'ffmpeg' }]) {
      expect(setupStepArg(bad), JSON.stringify(bad)).toBeUndefined();
    }
  });

  it('reads the instructions page messages and drops malformed ones', () => {
    expect(agentPanelMessage({ type: 'copy', which: 'skill' })).toEqual({ type: 'copy', which: 'skill' });
    expect(agentPanelMessage({ type: 'copy' })).toEqual({ type: 'copy' });
    expect(agentPanelMessage({ type: 'runSkill' })).toEqual({ type: 'runSkill' });
    for (const bad of [null, 'copy', [], { type: 'copy', which: 'other' }, { type: 'delete' }, { which: 'skill' }]) {
      expect(agentPanelMessage(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it('ignores inherited fields of a page message', () => {
    expect(agentPanelMessage(Object.create({ type: 'runSkill' }))).toBeNull();
  });
});
