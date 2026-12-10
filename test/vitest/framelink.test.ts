import { describe, expect, it, vi } from 'vitest';
import { createFrameLink, gotoFrom, hlsPlanText, isLocalVideo, sameFile } from '../../src/ts/framelink';
import type { FrameLinkDeps, GotoTarget, LinkUri, LinkVsCode, LinkWebview } from '../../src/ts/framelink';

function makeUri(scheme: string, authority: string, path: string, fsPath = path): LinkUri {
  return {
    scheme,
    authority,
    path,
    fsPath,
    toString: () => `${scheme}://${authority}${path}`,
    with: (change) => makeUri(change.scheme ?? scheme, change.authority ?? authority, path, fsPath),
  };
}

const Uri: LinkVsCode['Uri'] = {
  file: (p) => makeUri('file', '', p.replace(/\\/g, '/'), p),
  parse: (s) => {
    const m = /^([\w-]+):\/\/([^/]*)(\/.*)$/.exec(s);
    if (!m) throw new Error(`bad uri ${s}`);
    return makeUri(m[1] ?? '', m[2] ?? '', m[3] ?? '');
  },
  from: (o) => makeUri(o.scheme, o.authority, o.path),
};

/** The player's fragment syntax, enough for these tests: frame=N and t=S. */
const parseFragment = (text: string): GotoTarget => {
  const out: GotoTarget = {};
  for (const part of text.split('&')) {
    const [k, v] = part.split('=');
    if (k === 'frame' && v) out.frame = Number(v);
    if (k === 't' && v) out.t = Number(v);
  }
  return out;
};

type Env = LinkVsCode['env'];
const deps = (env: Env, over: Partial<FrameLinkDeps> = {}): FrameLinkDeps => ({
  vscode: { env, Uri },
  config: () => ({ nativeMaxHeight: 1080, nativeMaxAuto: false, sizeFramesToView: true }),
  decide: { streamHeight: () => 2160 },
  nativeTransport: () => 'http',
  probe: { CLIP_FPS: 30 },
  urlsource: { displayName: (u) => u.split('/').pop() ?? '' },
  parseFragment,
  ...over,
});
const make = (env: Partial<Env> = {}, over: Partial<FrameLinkDeps> = {}) =>
  createFrameLink(deps({ uriScheme: 'vscode', ...env }, over));
const ctx = { extension: { id: 'pub.name' } };
const webviewFor = (host: string): LinkWebview => ({ asWebviewUri: () => ({ authority: host }) });

describe('sameFile', () => {
  it('compares size and modification time', () => {
    expect(sameFile({ size: 1, mtimeMs: 2 }, { size: 1, mtimeMs: 2 })).toBe(true);
    expect(sameFile({ size: 1, mtimeMs: 2 }, { size: 1, mtimeMs: 3 })).toBe(false);
    expect(sameFile({ size: 2, mtimeMs: 2 }, { size: 1, mtimeMs: 2 })).toBe(false);
    expect(sameFile(null, {})).toBe(false);
    expect(sameFile({}, undefined)).toBe(false);
  });
});

describe('hlsPlanText', () => {
  it('describes a media playlist by its encryption only', () => {
    expect(hlsPlanText({ master: null, playlist: { encrypted: true } })).toBe(', AES-128');
    expect(hlsPlanText({ master: null, playlist: {} })).toBe('');
  });

  it('describes a master playlist’s variant choice', () => {
    const variant = { width: 1280, height: 720, bandwidth: 3000000 };
    expect(
      hlsPlanText({
        master: { media: [1, 2], iframes: [1] },
        playlist: { encrypted: true },
        variant,
        variants: [variant, variant, variant],
        auto: true,
        throughput: 12345678,
      }),
    ).toBe(', 3 variants, auto: 1280x720 3000000 b/s, measured 12.3 Mb/s, 2 renditions, 1 I-frame playlists, AES-128');
    expect(hlsPlanText({ master: { media: [], iframes: [] }, playlist: {}, variant, variants: [variant] })).toBe(
      ', 1 variants, chosen: 1280x720 3000000 b/s',
    );
  });
});

describe('gotoFrom', () => {
  it('returns the target only when it has a frame or a time', () => {
    expect(gotoFrom('frame=3', parseFragment)).toEqual({ frame: 3 });
    expect(gotoFrom('t=1.5&frame=2', parseFragment)).toEqual({ t: 1.5, frame: 2 });
    expect(gotoFrom('x=1', parseFragment)).toBeNull();
    expect(make().gotoFrom('')).toBeNull();
  });
});

describe('isLocalVideo', () => {
  const ext = /\.(mp4|mkv)$/i;
  it('accepts local files with a video extension', () => {
    expect(isLocalVideo(Uri.file('/v/a.mp4'), ext)).toBe(true);
    expect(isLocalVideo(Uri.file('/v/a.MKV'), ext)).toBe(true);
  });

  it('refuses other schemes, authorities, UNC paths and extensions', () => {
    expect(isLocalVideo(Uri.parse('vscode-remote://h/v/a.mp4'), ext)).toBe(false);
    expect(isLocalVideo(makeUri('file', 'server', '/share/a.mp4'), ext)).toBe(false);
    expect(isLocalVideo(makeUri('file', '', '/share/a.mp4', '\\\\server\\share\\a.mp4'), ext)).toBe(false);
    expect(isLocalVideo(makeUri('file', '', '//server/a.mp4', '//server/a.mp4'), ext)).toBe(false);
    expect(isLocalVideo(Uri.file('/v/a.txt'), ext)).toBe(false);
  });
});

describe('parseLink', () => {
  const local = make();
  it('reads the frame, time and a file that runs to the end', () => {
    const link = local.parseLink('frame=12&t=0.5&file=/a b/c&d.mp4');
    expect(link?.goto).toEqual({ t: 0.5, frame: 12 });
    expect(link?.target.fsPath).toBe('/a b/c&d.mp4');
    expect(local.parseLink('frame=12&file=/a&b.mp4')?.target.fsPath).toBe('/a&b.mp4');
  });

  it('reads a URI target and no goto', () => {
    const link = local.parseLink('uri=vscode-remote://ssh-remote+h/x.mp4');
    expect(link?.target.scheme).toBe('vscode-remote');
    expect(link?.target.authority).toBe('ssh-remote+h');
    expect(link?.goto).toBeNull();
  });

  it('returns null without a target', () => {
    expect(local.parseLink('frame=1')).toBeNull();
    expect(local.parseLink('')).toBeNull();
  });
});

describe('parseCompareLink', () => {
  const local = make();
  it('reads several files, even with & in names', () => {
    const cmp = local.parseCompareLink('frame=142&t=4.73&mode=split&file=/v/a&1.mp4&file=/v/b&2.mp4');
    expect(cmp?.targets.map((u) => u.fsPath)).toEqual(['/v/a&1.mp4', '/v/b&2.mp4']);
    expect(cmp?.goto).toEqual({ frame: 142, t: 4.73 });
    expect(cmp?.mode).toBe('split');
  });

  it.each([
    ['layout=wipe', 'split'],
    ['mode=split', 'split'],
    ['mode=GRID', 'grid'],
    ['mode=spotlight', 'spotlight'],
    ['mode=unknown', null],
    ['', null],
  ])('reads %j as mode %j', (param, mode) => {
    expect(local.parseCompareLink(`${param}&file=/a.mp4&file=/b.mp4`)?.mode).toBe(mode);
  });

  it('skips unparsable URIs and empty values', () => {
    const cmp = local.parseCompareLink('uri=not a uri&file=&file=/a.mp4&uri=vscode-remote://h/b.mp4');
    expect(cmp?.targets.map((u) => u.path)).toEqual(['/a.mp4', '/b.mp4']);
    expect(cmp?.goto).toBeNull();
  });

  it('returns null without targets', () => {
    expect(local.parseCompareLink('frame=10')).toBeNull();
    expect(local.parseCompareLink(null)).toBeNull();
    expect(local.parseCompareLink(undefined)).toBeNull();
  });
});

describe('frameLink and compareLink', () => {
  it('link local files by path', () => {
    const local = make();
    expect(local.frameLink(ctx, Uri.file('/v/a b.mp4'), 5, 1.5, null)).toBe(
      'vscode://pub.name/open?frame=5&t=1.5&file=%2Fv%2Fa%20b.mp4',
    );
    expect(local.compareLink(ctx, [Uri.file('/v/a b.mp4'), Uri.file('/v/c.mp4')], { frame: 10, mode: 'split' })).toBe(
      'vscode://pub.name/compare?frame=10&mode=split&file=%2Fv%2Fa%20b.mp4&file=%2Fv%2Fc.mp4',
    );
  });

  it('link other schemes by URI and drop unknown modes', () => {
    const local = make({ uriScheme: 'vscode-insiders' });
    expect(local.frameLink(ctx, Uri.parse('https://h/v.mp4'), 0, 0, null)).toBe(
      'vscode-insiders://pub.name/open?frame=0&t=0&uri=https%3A%2F%2Fh%2Fv.mp4',
    );
    expect(local.compareLink(ctx, [Uri.parse('https://h/v.mp4')], { t: 2, mode: 'wipe' })).toBe(
      'vscode-insiders://pub.name/compare?t=2&uri=https%3A%2F%2Fh%2Fv.mp4',
    );
    expect(local.compareLink(ctx, [])).toBe('vscode-insiders://pub.name/compare?');
  });

  it('link remote files through the window’s remote authority', () => {
    const remote = make({ remoteName: 'ssh-remote', remoteAuthority: 'ssh-remote+h' });
    expect(remote.frameLink(ctx, Uri.file('/x.mp4'), 1, 0, null)).toBe(
      'vscode://pub.name/open?frame=1&t=0&uri=vscode-remote%3A%2F%2Fssh-remote%2Bh%2Fx.mp4',
    );
    expect(remote.compareLink(ctx, [Uri.file('/a.mp4'), Uri.parse('https://h/b.mp4')], { frame: 3 })).toBe(
      'vscode://pub.name/compare?frame=3&uri=vscode-remote%3A%2F%2Fssh-remote%2Bh%2Fa.mp4&uri=https%3A%2F%2Fh%2Fb.mp4',
    );
  });
});

describe('remoteAuthority', () => {
  it('is empty in a local window', () => {
    expect(make().remoteAuthority(webviewFor('vscode-remote+ssh-2dremote-2bh.x'))).toBe('');
  });

  it('decodes the authority from a webview resource host when the proposed API throws', () => {
    const env = {
      uriScheme: 'vscode',
      remoteName: 'ssh-remote',
      get remoteAuthority(): string {
        throw new Error('proposed API');
      },
    };
    const fl = createFrameLink(deps(env));
    expect(fl.remoteAuthority(null)).toBe('');
    expect(fl.remoteAuthority(webviewFor('vscode-remote+ssh-002dremote-002bmy-002dhost.vscode-resource.example'))).toBe(
      'ssh-remote+my-host',
    );
    // Remembered for the window: later calls need no webview.
    expect(fl.remoteAuthority(null)).toBe('ssh-remote+my-host');
  });

  it('ignores an authority of another remote kind and a failing webview', () => {
    const fl = make({ remoteName: 'wsl' });
    expect(fl.remoteAuthority(webviewFor('vscode-remote+ssh-002dremote-002bh.x'))).toBe('');
    expect(
      fl.remoteAuthority({
        asWebviewUri: () => {
          throw new Error('disposed');
        },
      }),
    ).toBe('');
    expect(fl.remoteAuthority(webviewFor('https://example.com'))).toBe('');
  });

  it('reads the API value when it is available', () => {
    expect(make({ remoteName: 'wsl', remoteAuthority: 'wsl+Ubuntu' }).remoteAuthority(null)).toBe('wsl+Ubuntu');
  });
});

describe('localTarget', () => {
  it('keeps non-remote targets', () => {
    const u = Uri.file('/a.mp4');
    expect(make().localTarget(u)).toBe(u);
  });

  it('refuses a remote link in a local window', () => {
    expect(make().localTarget(Uri.parse('vscode-remote://ssh-remote+h/x.mp4'))).toBeNull();
  });

  it('maps a link of this remote to a file and refuses other remotes', () => {
    const remote = make({ remoteName: 'ssh-remote', remoteAuthority: 'ssh-remote+h' });
    const t = remote.localTarget(Uri.parse('vscode-remote://SSH-REMOTE+H/x.mp4'));
    expect([t?.scheme, t?.authority, t?.path]).toEqual(['file', '', '/x.mp4']);
    expect(remote.localTarget(Uri.parse('vscode-remote://ssh-remote+other/x.mp4'))).toBeNull();
  });

  it('accepts the same remote kind while the authority is still unknown', () => {
    const fl = make({ remoteName: 'ssh-remote' });
    expect(fl.localTarget(Uri.parse('vscode-remote://ssh-remote+any/x.mp4'))?.scheme).toBe('file');
    expect(fl.localTarget(Uri.parse('vscode-remote://wsl+any/x.mp4'))).toBeNull();
  });
});

describe('native frame sizes', () => {
  it('caps the stream at the setting or decide.streamHeight when automatic', () => {
    const streamHeight = vi.fn(() => 2160);
    const fl = make({}, { decide: { streamHeight } });
    const video = { width: 3840, height: 2160 };
    expect(fl.nativeHeights({ nativeMaxAuto: true, nativeMaxHeight: 0 }, video)).toEqual({ stream: 2160, message: 0 });
    expect(streamHeight).toHaveBeenCalledWith(video);
    expect(fl.nativeHeights({ nativeMaxAuto: false, nativeMaxHeight: 720 })).toEqual({ stream: 720, message: 720 });
  });

  it('caps WSL messages at 720', () => {
    expect(make({ remoteName: 'wsl' }).nativeHeights({ nativeMaxAuto: false, nativeMaxHeight: 1080 }).message).toBe(
      720,
    );
    expect(make({ remoteName: 'wsl' }).nativeHeights({ nativeMaxAuto: false, nativeMaxHeight: 480 }).message).toBe(480);
  });

  it('reads the configuration when none is passed', () => {
    const fl = make();
    expect(fl.nativeHeights()).toEqual({ stream: 1080, message: 1080 });
    expect(fl.nativeHeight()).toBe(1080);
    expect(fl.fitsView()).toBe(false);
  });

  it('picks the height of the transport in use', () => {
    const cfg = { nativeMaxAuto: true, nativeMaxHeight: 900 };
    expect(make({}, { nativeTransport: () => 'message' }).nativeHeight(cfg)).toBe(900);
    expect(make({}, { nativeTransport: () => 'http' }).nativeHeight(cfg)).toBe(2160);
  });

  it('fits the view only when automatic and sized to the view', () => {
    const fl = make();
    expect(fl.fitsView({ nativeMaxHeight: 0, nativeMaxAuto: true, sizeFramesToView: true })).toBe(true);
    expect(fl.fitsView({ nativeMaxHeight: 0, nativeMaxAuto: true, sizeFramesToView: false })).toBe(false);
  });
});

describe('nativeKey', () => {
  const tools = { ffmpeg: 'f', version: '7' };
  const pr = { video: { index: 0, codec: 'h264', width: 1, height: 2, fps: 3 }, audio: { index: 1 } };
  const cfg = { nativeMaxAuto: false, nativeMaxHeight: 720, sizeFramesToView: false };

  it('lists everything a native stream depends on', () => {
    expect(JSON.parse(make().nativeKey(tools, pr, { method: 'auto' }, cfg, 1234))).toEqual([
      'f',
      '7',
      [0, 'h264', 1, 2, 3],
      1,
      'auto',
      720,
      720,
      false,
      'http',
    ]);
    expect(JSON.parse(make().nativeKey(tools, {}, { method: 'none' }, cfg, 0))).toEqual([
      'f',
      '7',
      null,
      null,
      'none',
      720,
      720,
      false,
      'message',
    ]);
  });

  it('includes the transport only with a frame port', () => {
    const fl = make();
    expect(fl.nativeKey(tools, pr, { method: 'auto' }, cfg, 1234)).not.toBe(
      fl.nativeKey(tools, pr, { method: 'auto' }, cfg, 0),
    );
  });
});

describe('probeSummary', () => {
  it('counts real-time formats and lists GPU methods and slow formats', () => {
    const text = make().probeSummary({
      results: {
        'h264/8/ 1080': { fps: 200, method: 'cuda' },
        'hevc/10/ 2160': { fps: 20, method: 'none' },
        'av1/8/ 1080': { fps: 36, method: 'd3d11va' },
        'vp9/8/ 1080': { fps: 50, method: 'cuda' },
      },
    });
    expect(text).toBe(
      'ffmpeg plays 3 of 4 tested formats in real time here (30 fps), decoding on the GPU with cuda, d3d11va ' +
        'where that is fast enough. Slower: hevc 10-bit  4K: 20 fps.',
    );
  });

  it('says CPU when no GPU method is used', () => {
    expect(make().probeSummary({ results: { 'h264/8/ 720': { fps: 100 } } })).toBe(
      'ffmpeg plays 1 of 1 tested formats in real time here (30 fps), on the CPU.',
    );
  });
});

describe('urlBase', () => {
  it('derives a safe base name from the URL’s display name', () => {
    const fl = make();
    expect(fl.urlBase('https://h/path/my video (1).m3u8')).toBe('my_video_1_');
    expect(fl.urlBase('https://h/a.b.c.mp4')).toBe('a.b.c');
    expect(fl.urlBase('https://h/')).toBe('video');
    expect(fl.urlBase(`https://h/${'x'.repeat(80)}.mp4`)).toBe('x'.repeat(60));
  });
});
