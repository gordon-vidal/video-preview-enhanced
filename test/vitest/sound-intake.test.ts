import { describe, expect, it } from 'vitest';
import { type SoundAt, SoundIntake } from '../../media/engine/index';

const worker: SoundAt = { sound: true, heard: true, heldEnd: 1, route: 'worker' };

/** An intake whose decoder has read the sound up to `to` (media s). */
function readTo(to: number): SoundIntake {
  const intake = new SoundIntake();
  intake.take(0, [{ t: to }], undefined);
  return intake;
}

const s16 = (t: number, samples: readonly [number, number][]) => {
  const data = new Uint8Array(samples.length * 4);
  const view = new DataView(data.buffer);
  samples.forEach(([l, r], i) => {
    view.setInt16(i * 4, l, true);
    view.setInt16(i * 4 + 2, r, true);
  });
  return { kind: 's16' as const, t, sampleRate: 4, data };
};

describe('SoundIntake.plan', () => {
  it('reads the sound again only where it was read and is no longer held', () => {
    expect(readTo(3).plan(1, 0, worker)).toBe('reread');
    expect(readTo(3).plan(1, 0, { ...worker, heldEnd: 1.5 })).toBe('none');
    expect(readTo(1).plan(1, 0, worker)).toBe('none');
    expect(new SoundIntake().plan(1, 0, worker)).toBe('none');
    expect(readTo(3).plan(1, 0, { ...worker, sound: false })).toBe('none');
  });

  it('starts native ffmpeg over and leaves remote streams as they are', () => {
    expect(readTo(3).plan(1, 0, { ...worker, route: 'native' })).toBe('restart');
    expect(readTo(3).plan(1, 0, { ...worker, route: 'remote' })).toBe('none');
    const intake = readTo(3);
    intake.plan(1, 0, { ...worker, route: 'native' });
    expect(intake.rereading(0)).toBe(false);
  });

  it('forgets what was read on a seek', () => {
    const intake = readTo(3);
    intake.reset();
    expect(intake.plan(1, 0, worker)).toBe('none');
  });

  it('reads every tile again from the worker, and restarts ffmpeg only for the tile heard', () => {
    expect(readTo(3).plan(1, 0, { ...worker, heard: false })).toBe('reread');
    expect(readTo(3).plan(1, 0, { ...worker, heard: false, route: 'native' })).toBe('none');
  });
});

describe('SoundIntake re-reads', () => {
  it('drops the sound read before the rewind until every re-read is answered; only the last answer finishes', () => {
    const intake = readTo(3);
    intake.plan(1, 0, worker);
    intake.plan(0.5, 0, { ...worker, heldEnd: 0.5 });
    expect(intake.take(0, [{ t: 2.5 }], undefined)).toEqual([]);
    expect(intake.answer(0, 0, true)).toBeNull();
    expect(intake.take(0, [{ t: 2.6 }], undefined)).toEqual([]);
    expect(intake.answer(0, 0, true)).toEqual({ rewound: true });
    expect(intake.rereading(0)).toBe(false);
    expect(intake.take(0, [{ t: 0.5 }], undefined)).toEqual([{ t: 0.5 }]);
  });

  it('counts as rewound when any re-read of the presentation rewound, even if the last one failed', () => {
    const intake = readTo(3);
    intake.plan(1, 0, worker);
    expect(intake.plan(0.5, 0, { ...worker, heldEnd: 0.5 })).toBe('reread');
    expect(intake.answer(0, 0, true)).toBeNull();
    expect(intake.answer(0, 0, false)).toEqual({ rewound: true });
    intake.take(0, [{ t: 3 }], undefined);
    intake.plan(1, 0, worker);
    expect(intake.answer(0, 0, false)).toEqual({ rewound: false });
  });

  it('ignores answers for another presentation or none pending', () => {
    const intake = readTo(3);
    expect(intake.answer(0, 0, true)).toBeNull();
    intake.plan(1, 0, worker);
    expect(intake.answer(0, 1, true)).toBeNull();
    expect(intake.answer(1, 1, true)).toBeNull();
    expect(intake.take(1, [{ t: 1 }], undefined)).toEqual([{ t: 1 }]);
    expect(intake.rereading(0)).toBe(true);
  });

  it('keeps only the chosen track and counts its reads alone', () => {
    const intake = new SoundIntake();
    expect(intake.take(0, [{ t: 1, aid: 2 }, { t: 9, aid: 3 }, { t: 2 }], 2)).toEqual([{ t: 1, aid: 2 }, { t: 2 }]);
    expect(intake.plan(5, 0, worker)).toBe('none');
    expect(intake.plan(1, 0, worker)).toBe('reread');
  });
});

describe('SoundIntake.decoded', () => {
  it('splits 16-bit stereo into planes', () => {
    const got = SoundIntake.decoded(
      s16(1, [
        [16384, -32768],
        [0, 8192],
      ]),
      undefined,
    );
    expect(got?.t).toBe(1);
    expect(got?.mask).toBe(0);
    expect(got && [...(got.planes[0] ?? [])]).toEqual([0.5, 0]);
    expect(got && [...(got.planes[1] ?? [])]).toEqual([-1, 0.25]);
  });

  it('cuts what comes before the sound already queued', () => {
    const got = SoundIntake.decoded(
      s16(1, [
        [1, 1],
        [2, 2],
        [3, 3],
        [4, 4],
      ]),
      1.5,
    );
    expect(got?.t).toBe(1.5);
    expect(got?.planes[0]?.length).toBe(2);
    expect(SoundIntake.decoded(s16(1, [[1, 1]]), 2)).toBeNull();
    const planes = [new Float32Array([1, 2, 3, 4]), new Float32Array([5, 6, 7, 8])];
    const pcm = SoundIntake.decoded({ kind: 'pcm', t: 1, sampleRate: 4, planes, mask: 3 }, 1.25);
    expect(pcm && { t: pcm.t, mask: pcm.mask, l: [...(pcm.planes[0] ?? [])] }).toEqual({
      t: 1.25,
      mask: 3,
      l: [2, 3, 4],
    });
    expect(SoundIntake.decoded({ kind: 'pcm', t: 1, sampleRate: 4, planes }, 3)).toBeNull();
  });

  it('has nothing to queue for a packet or a sample without a time', () => {
    expect(SoundIntake.decoded({ kind: 'packet', t: 1, data: new Uint8Array(1) }, undefined)).toBeNull();
    expect(SoundIntake.decoded({ kind: 'pcm', t: null, sampleRate: 4, planes: [] }, undefined)).toBeNull();
  });
});
