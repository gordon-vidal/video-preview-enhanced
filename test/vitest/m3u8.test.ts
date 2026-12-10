import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  attrs,
  byteRange,
  chooseVariant,
  drmName,
  drmOf,
  parseM3u8,
  pickVariant,
  resolution,
} from '../../src/ts/sources/url/m3u8';
import type { HlsKey, MasterPlaylist, MediaPlaylist, Playlist, VariantLike } from '../../src/ts/sources/url/m3u8';
import { checkUrl, displayName, redact } from '../../src/ts/sources/url/url-check';

const SEED = 0x3a8;
const prop = <T extends unknown[]>(property: fc.IProperty<T>, numRuns = 150): void =>
  fc.assert(property, { seed: SEED, numRuns });

const BASE = 'https://cdn.example.test/show/index.m3u8';

const media = (p: Playlist): MediaPlaylist => {
  if (p.master) throw new Error('expected a media playlist');
  return p;
};
const master = (p: Playlist): MasterPlaylist => {
  if (!p.master) throw new Error('expected a master playlist');
  return p;
};
const key = (over: Partial<HlsKey> = {}): HlsKey => ({
  method: 'AES-128',
  uri: 'https://k.test/k',
  iv: null,
  format: 'identity',
  ...over,
});

describe('parseM3u8: media playlists', () => {
  it('lists segments with durations, absolute URLs and sequence numbers from EXT-X-MEDIA-SEQUENCE', () => {
    const p = media(
      parseM3u8(
        [
          '#EXTM3U',
          '#EXT-X-MEDIA-SEQUENCE:7',
          '#EXTINF:4.004,',
          'seg0.ts',
          '#EXTINF:3.5,title',
          '../other/seg1.ts',
          '#EXTINF:2,',
          'https://elsewhere.test/seg2.ts',
          '#EXT-X-ENDLIST',
        ].join('\n'),
        BASE,
      ),
    );
    expect(p.segments.map((s) => [s.url, s.duration, s.seq])).toEqual([
      ['https://cdn.example.test/show/seg0.ts', 4.004, 7],
      ['https://cdn.example.test/other/seg1.ts', 3.5, 8],
      ['https://elsewhere.test/seg2.ts', 2, 9],
    ]);
    expect(p).toMatchObject({ endList: true, live: false, encrypted: false, drm: '', map: null, mediaSequence: 7 });
  });

  it('is live without ENDLIST unless the playlist type is VOD', () => {
    expect(media(parseM3u8('#EXTM3U\n#EXTINF:1,\na.ts', BASE)).live).toBe(true);
    expect(media(parseM3u8('#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:1,\na.ts', BASE)).live).toBe(false);
  });

  it('chains byte ranges without an offset on from the previous range of the same URL', () => {
    const p = media(
      parseM3u8(
        [
          '#EXTM3U',
          '#EXT-X-BYTERANGE:100@50',
          '#EXTINF:1,',
          'a.mp4',
          '#EXT-X-BYTERANGE:30',
          '#EXTINF:1,',
          'b.mp4',
          '#EXT-X-BYTERANGE:20',
          '#EXTINF:1,',
          'a.mp4',
          '#EXTINF:1,',
          'a.mp4',
        ].join('\r\n'),
        BASE,
      ),
    );
    expect(p.segments.map((s) => s.range)).toEqual([
      { len: 100, start: 50 },
      { len: 30, start: 0 },
      { len: 20, start: 150 },
      null,
    ]);
  });

  it('carries keys onto segments and the init map, and AES-128 is encryption but not DRM', () => {
    const p = media(
      parseM3u8(
        [
          '﻿#EXTM3U',
          '#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x0102',
          '#EXT-X-MAP:URI="init.mp4",BYTERANGE="600@0"',
          '#EXTINF:2,',
          's0.m4s',
          '#EXT-X-KEY:METHOD=NONE',
          '#EXTINF:2,',
          's1.m4s',
          '#EXT-X-ENDLIST',
        ].join('\n'),
        BASE,
      ),
    );
    expect(p.map).toEqual({
      url: 'https://cdn.example.test/show/init.mp4',
      range: { len: 600, start: 0 },
      key: key({ uri: 'https://cdn.example.test/show/key.bin', iv: '0x0102' }),
    });
    expect(p.segments.map((s) => s.key?.uri ?? null)).toEqual(['https://cdn.example.test/show/key.bin', null]);
    expect(p.encrypted).toBe(true);
    expect(p.drm).toBe('');
  });

  it('names the DRM system of a SAMPLE-AES or key-format key', () => {
    const p = media(
      parseM3u8(
        '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://id",KEYFORMAT="com.apple.streamingkeydelivery"\n#EXTINF:1,\na.ts',
        BASE,
      ),
    );
    expect(p.drm).toBe('FairPlay');
  });

  it('refuses text that is not a playlist', () => {
    expect(() => parseM3u8('', BASE)).toThrow(/#EXTM3U missing/);
    expect(() => parseM3u8('<html>', BASE)).toThrow(/#EXTM3U missing/);
  });
});

describe('parseM3u8: master playlists', () => {
  const text = [
    '#EXTM3U',
    '#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="data:x",KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="subs/en.m3u8"',
    '#EXT-X-MEDIA:TYPE=audio,GROUP-ID="aud",NAME="Main",CHANNELS="2"',
    '#EXT-X-STREAM-INF:BANDWIDTH=1280000,AVERAGE-BANDWIDTH=1000000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2",FRAME-RATE=29.97,AUDIO="aud",SUBTITLES="subs"',
    'v360/index.m3u8',
    '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=90000,RESOLUTION=640x360,CODECS="avc1.4d401e",URI="v360/iframes.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080',
    'v1080/index.m3u8',
  ].join('\n');

  it('lists variants with their attributes, renditions and I-frame streams', () => {
    const p = master(parseM3u8(text, BASE));
    expect(p.variants).toEqual([
      {
        url: 'https://cdn.example.test/show/v360/index.m3u8',
        bandwidth: 1280000,
        avgBandwidth: 1000000,
        width: 640,
        height: 360,
        codecs: 'avc1.4d401e,mp4a.40.2',
        frameRate: 29.97,
        audio: 'aud',
        subtitles: 'subs',
      },
      {
        url: 'https://cdn.example.test/show/v1080/index.m3u8',
        bandwidth: 5000000,
        avgBandwidth: 0,
        width: 1920,
        height: 1080,
        codecs: '',
        frameRate: 0,
        audio: '',
        subtitles: '',
      },
    ]);
    expect(p.media.map((m) => [m.type, m.group, m.lang, m.default, m.url])).toEqual([
      ['SUBTITLES', 'subs', 'en', true, 'https://cdn.example.test/show/subs/en.m3u8'],
      ['AUDIO', 'aud', '', false, null],
    ]);
    expect(p.iframes).toEqual([
      {
        url: 'https://cdn.example.test/show/v360/iframes.m3u8',
        bandwidth: 90000,
        width: 640,
        height: 360,
        codecs: 'avc1.4d401e',
      },
    ]);
  });

  it('names DRM from session keys', () => {
    expect(master(parseM3u8(text, BASE)).drm).toBe('Widevine');
  });
});

describe('attribute and key helpers', () => {
  it('parses quoted values with commas and bare values', () => {
    expect(attrs('A=1,B="x,y",C-D=0x1F')).toEqual({ A: '1', B: 'x,y', 'C-D': '0x1F' });
  });

  it('parses byte ranges and resolutions, refusing malformed ones', () => {
    expect(byteRange('10@5', 99)).toEqual({ len: 10, start: 5 });
    expect(byteRange(' 10 ', 99)).toEqual({ len: 10, start: 99 });
    expect(byteRange('x@1', 0)).toBeNull();
    expect(resolution('1280x720')).toEqual([1280, 720]);
    expect(resolution('wide')).toEqual([0, 0]);
    expect(resolution(undefined)).toEqual([0, 0]);
  });

  it('names FairPlay, Widevine and PlayReady, else the method', () => {
    expect(drmName(key({ method: 'SAMPLE-AES', uri: 'skd://abc' }))).toBe('FairPlay');
    expect(drmName(key({ format: 'com.widevine.alpha' }))).toBe('Widevine');
    expect(drmName(key({ format: 'urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95' }))).toBe('PlayReady');
    expect(drmName(key({ method: 'SAMPLE-AES-CTR', format: 'other' }))).toBe('SAMPLE-AES-CTR');
    expect(drmOf([key(), key({ format: 'identity', method: 'AES-128' })])).toBe('');
  });
});

describe('chooseVariant', () => {
  const v = (height: number, bandwidth: number, width = Math.round((height * 16) / 9)): VariantLike => ({
    height,
    bandwidth,
    width,
  });
  const ladder = [v(180, 300_000), v(360, 1_000_000), v(720, 3_000_000), v(1080, 6_000_000), v(2160, 16_000_000)];

  it('takes the richest variant within the height cap', () => {
    expect(chooseVariant(ladder)).toBe(ladder[3]);
    expect(pickVariant(ladder, 720)).toBe(ladder[2]);
  });

  it('falls back to the lowest variant when none fits the cap', () => {
    expect(chooseVariant([v(2160, 9), v(1440, 5)], { maxHeight: 720 })).toEqual(v(1440, 5));
  });

  it('keeps under 80% of the measured link rate, else the cheapest', () => {
    expect(chooseVariant(ladder, { throughput: 4_000_000 })).toBe(ladder[2]);
    expect(chooseVariant(ladder, { throughput: 100_000 })).toBe(ladder[0]);
  });

  it('takes the smallest variant that covers the view', () => {
    expect(chooseVariant(ladder, { view: { w: 640, h: 360 } })).toBe(ladder[1]);
    expect(chooseVariant(ladder, { view: { w: 4000, h: 3000 } })).toBe(ladder[3]);
  });

  it('is null only for no variants', () => {
    expect(chooseVariant([])).toBeNull();
  });
});

const segName = fc.stringMatching(/^[a-z0-9_-]{1,12}\.(ts|m4s)$/);
const segmentSpec = fc.record({
  name: segName,
  duration: fc.integer({ min: 1, max: 20_000 }).map((ms) => ms / 1000),
  len: fc.option(fc.integer({ min: 1, max: 1_000_000 }), { nil: undefined }),
  at: fc.option(fc.integer({ min: 0, max: 1_000_000 }), { nil: undefined }),
});

describe('parseM3u8 properties', () => {
  it('keeps every segment in order with its duration, an absolute URL and seq = media sequence + index', () => {
    prop(
      fc.property(
        fc.array(segmentSpec, { minLength: 1, maxLength: 30 }),
        fc.nat(1_000_000),
        fc.boolean(),
        (specs, sequence, ended) => {
          const lines = ['#EXTM3U', `#EXT-X-MEDIA-SEQUENCE:${sequence}`];
          for (const s of specs) {
            if (s.len !== undefined) lines.push(`#EXT-X-BYTERANGE:${s.len}${s.at !== undefined ? `@${s.at}` : ''}`);
            lines.push(`#EXTINF:${s.duration},`, s.name);
          }
          if (ended) lines.push('#EXT-X-ENDLIST');
          const p = media(parseM3u8(lines.join('\n'), BASE));
          expect(p.segments).toHaveLength(specs.length);
          expect(p.live).toBe(!ended);
          const ends = new Map<string, number>();
          p.segments.forEach((seg, i) => {
            const s = specs[i];
            if (!s) throw new Error('spec missing');
            expect(seg.seq).toBe(sequence + i);
            expect(seg.duration).toBe(s.duration);
            expect(seg.url).toBe(new URL(s.name, BASE).href);
            if (s.len === undefined) expect(seg.range).toBeNull();
            else {
              const start = s.at ?? ends.get(seg.url) ?? 0;
              expect(seg.range).toEqual({ len: s.len, start });
              ends.set(seg.url, start + s.len);
            }
          });
        },
      ),
    );
  });

  it('round-trips the variant ladder of a master playlist', () => {
    const variant = fc.record({
      bw: fc.integer({ min: 1, max: 1e8 }),
      w: fc.integer({ min: 1, max: 8000 }),
      h: fc.integer({ min: 1, max: 8000 }),
      name: segName,
    });
    prop(
      fc.property(fc.array(variant, { minLength: 1, maxLength: 12 }), (vs) => {
        const lines = [
          '#EXTM3U',
          ...vs.flatMap((x) => [`#EXT-X-STREAM-INF:BANDWIDTH=${x.bw},RESOLUTION=${x.w}x${x.h}`, `v/${x.name}`]),
        ];
        const p = master(parseM3u8(lines.join('\n'), BASE));
        expect(p.variants.map((x) => [x.bandwidth, x.width, x.height, x.url])).toEqual(
          vs.map((x) => [x.bw, x.w, x.h, new URL(`v/${x.name}`, BASE).href]),
        );
        const chosen = chooseVariant(p.variants);
        expect(chosen && p.variants.includes(chosen)).toBe(true);
      }),
    );
  });

  it('attrs reads back any attribute list written with quoted values', () => {
    const name = fc.stringMatching(/^[A-Z0-9][A-Z0-9-]{0,15}$/);
    const value = fc.string({ maxLength: 20 }).filter((s) => !s.includes('"') && !/[\r\n]/.test(s));
    prop(
      fc.property(fc.dictionary(name, value, { maxKeys: 8 }), (dict) => {
        const text = Object.entries(dict)
          .map(([k, x]) => `${k}="${x}"`)
          .join(',');
        expect(attrs(text)).toEqual(dict);
      }),
    );
  });

  it('never throws on any line soup that starts with #EXTM3U', () => {
    const line = fc.oneof(
      fc.string({ maxLength: 40 }),
      fc.constantFrom(
        '#EXTINF:x,',
        '#EXT-X-BYTERANGE:@',
        '#EXT-X-KEY:METHOD=AES-128',
        '#EXT-X-MAP:URI=""',
        '#EXT-X-STREAM-INF:',
        '#EXT-X-MEDIA-SEQUENCE:-3',
        '#EXT-X-ENDLIST',
        'seg.ts',
      ),
    );
    prop(
      fc.property(fc.array(line, { maxLength: 30 }), (lines) => {
        const safe = lines.map((l) => l.replace(/[\r\n]/g, ' '));
        try {
          parseM3u8(['#EXTM3U', ...safe].join('\n'), BASE);
        } catch (e) {
          // A line that is not a valid relative URL is the only way the parser may refuse.
          expect(e).toBeInstanceOf(TypeError);
        }
      }),
    );
  });

  it('chooseVariant returns a member that respects the height cap whenever one fits', () => {
    const variant = fc.record({ bandwidth: fc.nat(2e7), width: fc.nat(4000), height: fc.nat(4000) });
    const view = fc.option(fc.record({ w: fc.integer({ min: 1, max: 4000 }), h: fc.integer({ min: 1, max: 4000 }) }), {
      nil: null,
    });
    prop(
      fc.property(
        fc.array(variant, { minLength: 1, maxLength: 10 }),
        fc.integer({ min: 1, max: 4320 }),
        fc.nat(5e7),
        view,
        (vs, maxHeight, throughput, size) => {
          const chosen = chooseVariant(vs, { maxHeight, throughput, view: size });
          expect(chosen).not.toBeNull();
          expect(vs.includes(chosen as VariantLike)).toBe(true);
          if (vs.some((x) => !x.height || x.height <= maxHeight))
            expect(!chosen?.height || chosen.height <= maxHeight).toBe(true);
        },
      ),
    );
  });
});

const secret = fc.stringMatching(/^[A-Za-z0-9]{8,24}$/);

describe('redaction and URL checks: properties', () => {
  it('redact drops every query token and fragment and is idempotent', () => {
    prop(
      fc.property(fc.webUrl({ withQueryParameters: true, withFragments: true }), secret, (url, token) => {
        const u = new URL(url);
        u.searchParams.set('sig', token);
        const out = redact(u.href);
        expect(out).not.toContain(token);
        expect(out).not.toContain('#');
        expect(out.endsWith('?…')).toBe(true);
        expect(redact(out)).toBe(out);
      }),
    );
  });

  it('redact never shows user info', () => {
    prop(
      fc.property(secret, secret, (user, pass) => {
        expect(redact(`https://${user}:${pass}@h.test/v.mp4`)).toBe('https://h.test/v.mp4');
      }),
    );
  });

  it('checkUrl accepts web URLs without user info, strips the fragment and is idempotent', () => {
    prop(
      fc.property(fc.webUrl({ withQueryParameters: true, withFragments: true }), (url) => {
        const r = checkUrl(`  ${url}  `);
        if (r.error !== undefined) {
          expect(new URL(url).username || new URL(url).password || url.length > 4096).toBeTruthy();
          return;
        }
        expect(r.url).not.toContain('#');
        expect(checkUrl(r.url)).toEqual({ url: r.url });
      }),
    );
  });

  it('checkUrl refuses user info, other schemes, control characters and over-long URLs', () => {
    prop(
      fc.property(secret, (s) => {
        expect(checkUrl(`https://${s}:${s}@h.test/`).error).toMatch(/user name or password/);
        expect(checkUrl(`file:///${s}`).error).toMatch(/Only http/);
        expect(checkUrl(`https://h.test/${s}\u0007`).error).toMatch(/control characters/);
      }),
    );
    expect(checkUrl(`https://h.test/${'a'.repeat(5000)}`).error).toMatch(/longer than 4096/);
    expect(checkUrl('').error).toMatch(/Enter a URL/);
    expect(checkUrl(null).error).toMatch(/Enter a URL/);
    expect(checkUrl('not a url').error).toMatch(/spaces/);
    expect(checkUrl('nope').error).toMatch(/Not a valid URL/);
  });

  it('displayName is at most 60 characters and never empty for a web URL', () => {
    prop(
      fc.property(fc.webUrl({ withQueryParameters: true }), (url) => {
        const name = displayName(url);
        expect(name.length).toBeGreaterThan(0);
        expect(name.length).toBeLessThanOrEqual(60);
      }),
    );
    expect(displayName('https://h.test/a/My%20Clip.mp4?x=1')).toBe('My Clip.mp4');
    expect(displayName('https://h.test/')).toBe('h.test');
    expect(displayName('::')).toBe('video');
  });
});
