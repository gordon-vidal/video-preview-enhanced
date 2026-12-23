import { describe, expect, it, vi } from 'vitest';
import { PageAudioTracks } from '../../media/page/PageAudioTracks';
import type { PageDecoder } from '../../media/page/types';

interface Switch {
  readonly id: unknown;
  done(): void;
  fail(err: unknown): void;
}

/** A decoder whose audio switch ends only when the test says so. */
function rig() {
  const switches: Switch[] = [];
  let audioId: number | string = 1;
  const player: Pick<PageDecoder, 'tracks' | 'selectAudio'> = {
    tracks: () => ({
      audio: [
        { id: 1, codec: 'aac', title: 'English' },
        { id: 2, codec: 'aac', title: 'French' },
        { id: 3, codec: 'aac', title: 'German' },
      ],
      audioId,
    }),
    selectAudio: (id) =>
      new Promise<void>((resolve, reject) => {
        switches.push({
          id,
          done: () => {
            audioId = id;
            resolve();
          },
          fail: reject,
        });
      }),
  };
  const toasts: string[] = [];
  const tracks = new PageAudioTracks({
    players: new Map([['a', player as PageDecoder]]),
    sync: { soundIdOf: () => 'a' },
    labels: { streamLabel: (s) => ({ main: s.title ?? '', detail: '' }), languageBadge: () => '' },
    locale: 'en',
    tab: () => ({ tiles: ['a'], soundId: 'a', clockId: 'a' }) as ReturnType<PageAudioTracks['deps']['tab']>,
    soundSource: () => null,
    toast: (text) => toasts.push(text),
    log: vi.fn(),
  });
  return { tracks, switches, toasts };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('PageAudioTracks pick feedback', () => {
  it('says it is switching, then confirms once when the decoder has switched', async () => {
    const { tracks, switches, toasts } = rig();
    expect(tracks.pickAudio(2)).toBe(true);
    expect(toasts).toEqual(['Switching audio to French…']);
    switches[0]!.done();
    await settle();
    expect(toasts).toEqual(['Switching audio to French…', 'Audio: French']);
  });

  it('skips the pending text for the track already playing', async () => {
    const { tracks, switches, toasts } = rig();
    tracks.pickAudio(1);
    expect(toasts).toEqual([]);
    switches[0]!.done();
    await settle();
    expect(toasts).toEqual(['Audio: English']);
  });

  it('never claims a track a newer pick has replaced', async () => {
    const { tracks, switches, toasts } = rig();
    tracks.pickAudio(2);
    tracks.pickAudio(3);
    switches[0]!.done();
    await settle();
    expect(toasts).toEqual(['Switching audio to French…', 'Switching audio to German…']);
    switches[1]!.done();
    await settle();
    expect(toasts.at(-1)).toBe('Audio: German');
    expect(toasts).toHaveLength(3);
  });

  it('replaces the pending text with the failure', async () => {
    const { tracks, switches, toasts } = rig();
    tracks.pickAudio(2);
    switches[0]!.fail(new Error('no decoder'));
    await settle();
    expect(toasts).toEqual(['Switching audio to French…', 'Could not switch the audio track']);
  });
});
