/// <reference lib="dom" />
import { describe, expect, it } from 'vitest';
import { EngineApi } from '../../media/page/PageEngine';
import type { PageDecoder } from '../../media/page/types';
import { formatStats, type StatsPlayer } from '../../media/playback/inspect';
import { NoticeCenter } from '../../media/session/NoticeCenter';

type Options = Parameters<typeof EngineApi.create>[0];

/** A player fed by the host's stream: a 4K source, sent as 1920×1080 when it opened. */
function livePlayer(mode = 'gpu-full') {
  const transcode = { mode, lossy: mode !== 'direct-stream', w: 1920, h: 1080 };
  return {
    remoteStream: true,
    cfg: { native: true },
    vmode: 'webcodecs',
    queue: [],
    audio: [],
    queuedBytes: () => 0,
    meta: { width: 1920, height: 1080 },
    info: {
      video: { codec: 'h264', profile: 100, width: 1920, height: 1080 },
      remoteStream: { sourceWidth: 3840, sourceHeight: 2160 },
      transcode,
    },
  };
}

const stats = (player: StatsPlayer): string => formatStats(player, 0).text;

function engineOver(player: object) {
  return EngineApi.create({
    clips: [{ id: 'A' }],
    players: new Map([['A', player as PageDecoder]]),
    quality: () => null,
  } as Partial<Options> as Options);
}

function reducedResText(engine: ReturnType<typeof engineOver>): string {
  const board = new NoticeCenter({ send: () => {} }).open({ dismissals: {}, onDismiss: () => {} });
  const info = engine.pictureInfo('A');
  if (info) board.maybeShowReducedRes(info);
  return board.current.value?.text ?? '';
}

describe('S stats of a stream from the host', () => {
  it('names Live transcode and follows the size it is sent at', () => {
    const player = livePlayer();
    expect(stats(player)).toMatch(/^decoder {2}Live transcode$/m);
    expect(stats(player)).toMatch(/^video {4}h264 p100 1920×1080$/m);
    // A resize or a slow link's tier drop: the host's new transcodeInfo, before any picture of that size is shown.
    player.info.transcode = { ...player.info.transcode, w: 1280, h: 720 };
    expect(stats(player)).toMatch(/^video {4}h264 p100 1280×720$/m);
  });

  it('names a Direct stream, which re-encodes nothing', () => {
    expect(stats(livePlayer('direct-stream'))).toMatch(/^decoder {2}Direct stream$/m);
  });

  it('keeps the native ffmpeg label for a file native ffmpeg decodes', () => {
    const local = { ...livePlayer(), remoteStream: false, info: { video: { codec: 'prores', profile: 0 } } };
    expect(stats(local)).toMatch(/^decoder {2}native ffmpeg$/m);
    expect(stats(local)).toMatch(/^video {4}prores 1920×1080$/m);
  });
});

describe('the reduced-resolution notice of a Live transcode', () => {
  it('names the size being sent now', () => {
    const player = livePlayer();
    player.info.transcode = { ...player.info.transcode, w: 1280, h: 720 };
    const engine = engineOver(player);
    expect(engine.pictureInfo('A')?.display).toEqual({ width: 1280, height: 720 });
    expect(reducedResText(engine)).toContain('Playing a Live transcode (1280×720) for smooth playback.');
    expect(reducedResText(engine)).toContain('the original 3840×2160 file');
  });

  it('has no display size for a clip the host does not stream', () => {
    const engine = engineOver({ nativeLossy: true, info: { video: { width: 1920, height: 1080 } } });
    expect(engine.pictureInfo('A')?.display).toBeNull();
  });
});
