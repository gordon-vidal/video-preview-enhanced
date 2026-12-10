import { describe, expect, it } from 'vitest';
import {
  MOVE_TO_NEW_WINDOW,
  VIDEO_EXT,
  isLocalFile,
  localVideoTarget,
  playerViewType,
  videoColumn,
  videoPickerOptions,
} from '../../src/ts/open-video';
import type { FileUri, OpenTarget } from '../../src/ts/open-video';

const uri = (path: string, scheme = 'file'): FileUri => ({ scheme, path, toString: () => `${scheme}://${path}` });
const columns = { Active: -1, Beside: -2 };

describe('VIDEO_EXT', () => {
  it.each([
    'a.avi',
    'a.mkv',
    'a.mov',
    'a.wmv',
    'a.flv',
    'a.mpg',
    'a.mpeg',
    'a.m2ts',
    'a.mts',
    'a.3gp',
    'a.ogv',
    'a.m4v',
    'a.vob',
    'a.divx',
    'a.asf',
    'a.mxf',
    'a.y4m',
    'a.mp4',
    'a.webm',
    'A.MKV',
    '/dir.x/clip.Mp4',
  ])('matches %s', (name) => {
    expect(VIDEO_EXT.test(name)).toBe(true);
  });

  it.each(['a.png', 'a.mp3', 'a.mkv.txt', 'mkv', 'a.mp4 ', 'a.mp', 'a.webmx', 'a.m2t', ''])('refuses %j', (name) => {
    expect(VIDEO_EXT.test(name)).toBe(false);
  });

  it('is case-insensitive and stateless between tests', () => {
    expect(VIDEO_EXT.flags).toBe('i');
  });
});

describe('MOVE_TO_NEW_WINDOW', () => {
  it('names the workbench command', () => {
    expect(MOVE_TO_NEW_WINDOW).toBe('workbench.action.moveEditorToNewWindow');
  });
});

describe('videoPickerOptions', () => {
  it('opens one file with a video filter and an all-files fallback', () => {
    expect(videoPickerOptions()).toEqual({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      openLabel: 'Open Video File',
      filters: {
        'Video Files': [
          'avi',
          'mkv',
          'mov',
          'wmv',
          'flv',
          'mpg',
          'mpeg',
          'm2ts',
          'mts',
          '3gp',
          'ogv',
          'm4v',
          'vob',
          'divx',
          'asf',
          'mxf',
          'y4m',
          'mp4',
          'webm',
        ],
        'All Files': ['*'],
      },
    });
  });

  it('lists exactly the extensions VIDEO_EXT accepts', () => {
    for (const ext of videoPickerOptions().filters['Video Files'] ?? []) expect(VIDEO_EXT.test(`x.${ext}`)).toBe(true);
  });

  it('returns a fresh copy each call, so a caller cannot change the next picker', () => {
    const first = videoPickerOptions();
    first.filters['Video Files']?.push('txt');
    expect(videoPickerOptions().filters['Video Files']).not.toContain('txt');
    expect(videoPickerOptions().filters).not.toBe(first.filters);
  });
});

describe('isLocalFile', () => {
  it('accepts a file uri with a path', () => {
    expect(isLocalFile(uri('/c:/v/a.mp4'))).toBe(true);
    expect(isLocalFile({ scheme: 'file', path: '/a' })).toBe(true);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a string', 'file:///a.mp4'],
    ['a number', 1],
    ['another scheme', { scheme: 'vscode-remote', path: '/a.mp4' }],
    ['no scheme', { path: '/a.mp4' }],
    ['no path', { scheme: 'file' }],
    ['an empty path', { scheme: 'file', path: '' }],
    ['a non-string path', { scheme: 'file', path: 7 }],
    ['an upper-case scheme', { scheme: 'FILE', path: '/a' }],
  ])('refuses %s', (_label, value) => {
    expect(isLocalFile(value)).toBe(false);
  });
});

describe('videoColumn', () => {
  it.each<[OpenTarget, number]>([
    ['side', -2],
    ['active', -1],
    ['window', -1],
  ])('%s opens in column %i', (where, column) => {
    expect(videoColumn(where, columns)).toBe(column);
  });
});

describe('localVideoTarget', () => {
  const clicked = uri('/clicked.txt');
  const active = uri('/active.mkv');

  it('never picks a target for the active-editor command', () => {
    expect(localVideoTarget('active', clicked, active)).toBeUndefined();
    expect(localVideoTarget('active', undefined, active)).toBeUndefined();
  });

  it.each<OpenTarget>(['side', 'window'])('%s prefers the clicked resource, whatever it is', (where) => {
    expect(localVideoTarget(where, clicked, active)).toBe(clicked);
    expect(localVideoTarget(where, null, active)).toBeNull();
  });

  it.each<OpenTarget>(['side', 'window'])('%s falls back to the active editor only for a local video', (where) => {
    expect(localVideoTarget(where, undefined, active)).toBe(active);
    expect(localVideoTarget(where, undefined, uri('/notes.md'))).toBeUndefined();
    expect(localVideoTarget(where, undefined, uri('/remote.mp4', 'vscode-remote'))).toBeUndefined();
    expect(localVideoTarget(where, undefined, undefined)).toBeUndefined();
  });
});

describe('playerViewType', () => {
  it.each([
    ['/a.mp4', 'videoPreviewEnhanced.playerOptional'],
    ['/a.WEBM', 'videoPreviewEnhanced.playerOptional'],
    ['/a.mkv', 'videoPreviewEnhanced.player'],
    ['/a.mp4.mov', 'videoPreviewEnhanced.player'],
    ['/a', 'videoPreviewEnhanced.player'],
  ])('%s opens in %s', (path, viewType) => {
    expect(playerViewType(uri(path))).toBe(viewType);
  });
});
