/// <reference lib="dom" />
import { describe, expect, it } from 'vitest';
import { EngineApi } from '../../media/page/PageEngine';

type Options = Parameters<typeof EngineApi.create>[0];

/** An engine over one decoder that stays in the page's roster, recording the mark each stats read starts from. */
function engineWithStats() {
  const marks: unknown[] = [];
  const players = new Map([['A', {}]]) as unknown as Options['players'];
  const engine = EngineApi.create({
    clips: [{ id: 'A' }],
    players,
    stats: (_p, mark) => {
      marks.push(mark);
      return { text: 't', mark: marks.length };
    },
  } as Partial<Options> as Options);
  return { engine, marks };
}

describe('PageEngine stats marks', () => {
  it('a clip removed and registered again starts its stats from no mark', () => {
    const { engine, marks } = engineWithStats();
    engine.statsText('A');
    engine.statsText('A');
    engine.unregisterClip('A');
    engine.registerClip({ id: 'A' });
    engine.statsText('A');
    expect(marks).toEqual([null, 1, null]);
  });

  it('a removed clip reads no stats while its decoder is still around', () => {
    const { engine, marks } = engineWithStats();
    engine.unregisterClip('A');
    expect(engine.statsText('A')).toBe('');
    engine.registerClip({ id: 'A' });
    engine.statsText('A');
    expect(marks).toEqual([null]);
  });
});
