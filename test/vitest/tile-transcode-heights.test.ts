import { describe, expect, it } from 'vitest';
import { TranscodePort } from '../../media/session/HostPorts';
import { LiveTranscode, type LiveTranscodeInfo } from '../../media/session/PlayerViewPorts';

function liveOver(tiles: readonly string[], streams: Map<string, LiveTranscodeInfo>) {
  return new LiveTranscode({
    prefs: { transcodeMode: 'auto', transcodeMaxBitrate: 0, transcodeRes: 0 },
    tiles: () => tiles,
    clockId: () => tiles[0] ?? null,
    // media/page/PageEngine.ts answers an id it does not know with the first clip's stream.
    transcodeInfo: (id) => streams.get(id ?? '') ?? streams.values().next().value ?? null,
    clipHeight: () => 2160,
    post: () => {},
    changed: () => {},
    toast: () => {},
  });
}

const stream = (clipId: string, h: number, mode = 'gpu-full'): [string, LiveTranscodeInfo] => [
  clipId,
  { clipId, transcode: { mode, h } },
];

describe('Live transcode heights per tile', () => {
  it('reads each tile its own height and leaves out originals and Direct stream', () => {
    const tiles = ['a', 'b', 'c', 'd', 'e'];
    const streams = new Map([stream('a', 1080), stream('b', 720), stream('c', 2160, 'direct-stream'), stream('e', 0)]);
    expect([...liveOver(tiles, streams).tileHeights()]).toEqual([
      ['a', 1080],
      ['b', 720],
    ]);
  });

  it('publishes a new map through the port only when a tile changes height', () => {
    const streams = new Map([stream('a', 1080)]);
    const live = liveOver(['a'], streams);
    const port = new TranscodePort({
      status: () => live.status(),
      tileHeights: () => live.tileHeights(),
      setResolution: () => {},
      saveDefaultResolution: () => {},
      setMaxBitrate: () => {},
      useOriginal: () => {},
    });
    const first = port.tileHeights.value;
    port.refresh();
    expect(port.tileHeights.value).toBe(first);
    streams.set(...stream('a', 360));
    port.refresh();
    expect(port.tileHeights.value.get('a')).toBe(360);
  });
});
