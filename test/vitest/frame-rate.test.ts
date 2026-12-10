import { describe, expect, it } from 'vitest';
import { FALLBACK_FPS, fpsOr } from '../../src/ts/frame-rate';
import { FALLBACK_FPS as PAGE_FALLBACK_FPS } from '../../media/playback/frameRate';
import { locateTools } from '../../src/ts/ffmpeg/locate';

describe('host frame-rate', () => {
  it('matches the page FALLBACK_FPS constant', () => {
    expect(FALLBACK_FPS).toBe(PAGE_FALLBACK_FPS);
  });

  it('returns usable rates and falls back otherwise', () => {
    expect(fpsOr(24)).toBe(24);
    expect(fpsOr(23.976)).toBe(23.976);
    expect(fpsOr(0)).toBe(FALLBACK_FPS);
    expect(fpsOr(-1)).toBe(FALLBACK_FPS);
    expect(fpsOr(Number.NaN)).toBe(FALLBACK_FPS);
    expect(fpsOr(Number.POSITIVE_INFINITY)).toBe(FALLBACK_FPS);
    expect(fpsOr(null)).toBe(FALLBACK_FPS);
    expect(fpsOr(undefined)).toBe(FALLBACK_FPS);
  });
});

describe('locateTools cache failure logging', () => {
  it('logs when persisting the tools cache rejects', async () => {
    const logs: string[] = [];
    const found = await locateTools(
      process.execPath,
      process.execPath,
      {
        get: () => undefined,
        set: async () => {
          throw new Error('memento full');
        },
      },
      {
        run: async () => ({ code: 0, stdout: 'ffmpeg version 7.0\n', stderr: '' }),
        log: (line: string) => logs.push(line),
      },
    );
    expect(found?.ffmpeg).toBe(process.execPath);
    expect(logs.some((l) => l.includes('ffmpeg tools cache write failed') && l.includes('memento full'))).toBe(true);
  });
});
