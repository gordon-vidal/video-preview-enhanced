// One A–B clip export whichever control marked the picture on screen: the A and B keys, the menus and the rail
// (setAbMark without a frame, as ui/src/features/ sends it), on the production page (test/sim/page.js).
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import type { AbEnd, SessionCommand, TransportView } from '../../media/session/contracts';

interface Picture {
  readonly i: number;
  readonly t: number;
}
interface FakeDecoder {
  remoteStream?: boolean;
}
interface BootEnv {
  readonly createPlayer: (spec: unknown, host: unknown, hooks: unknown) => FakeDecoder;
}
interface Page {
  readonly posted: readonly { readonly type: string; readonly range?: unknown }[];
  readonly ui: { readonly notices: { kind(): string | null } };
  readonly app: {
    readonly playerSession: {
      readonly transport: { peek(): TransportView };
      execute(command: SessionCommand): void;
    };
  };
  act(name: string): void;
  send(message: { readonly type: string; readonly then?: string }): void;
  settle(): void;
  open(): Page;
  dispose(): void;
}

const { createPage } = createRequire(import.meta.url)('../sim/page.js') as {
  createPage(o: {
    readonly clips: readonly object[];
    readonly model: () => { readonly pictures: readonly Picture[] };
    readonly bootEnv: (env: BootEnv) => BootEnv;
  }): Page;
};

const FPS = 30;
const FRAMES = 60;
const A = 10;
const B = 41;
/** Every picture after the first is late on the nominal grid, by less than half a frame. */
const late = (i: number): number => (i ? 0.004 + (i % 3) * 0.004 : 0);
const VFR = Array.from({ length: FRAMES }, (_, i) => ({ i, t: i / FPS + late(i) }));

type Marker = (page: Page, end: AbEnd) => void;
const keyboard: Marker = (page, end) => page.act(end === 'a' ? 'setA' : 'setB');
const menu: Marker = (page, end) => page.app.playerSession.execute({ type: 'setAbMark', end });

let page: Page | null = null;
afterEach(() => {
  page?.dispose();
  page = null;
});

function open(live = false): Page {
  page = createPage({
    clips: [{ id: 'A', name: 'a.mkv', fps: FPS, frames: FRAMES, width: 1280, height: 720 }],
    model: () => ({ pictures: VFR }),
    bootEnv: (env) => ({
      ...env,
      createPlayer: (spec, host, hooks) => {
        const player = env.createPlayer(spec, host, hooks);
        if (live) player.remoteStream = true;
        return player;
      },
    }),
  }).open();
  page.settle();
  return page;
}

function markAt(p: Page, frame: number, end: AbEnd, mark: Marker): void {
  p.app.playerSession.execute({ type: 'seekFrame', frame });
  p.settle();
  mark(p, end);
}

/** What Export A–B clip does: the range asked of the host, or the notice that refuses it. */
function exportClip(p: Page): { readonly range: unknown; readonly notice: string | null } {
  p.send({ type: 'abQuery', then: 'clip' });
  const asked = p.posted.filter((m) => m.type === 'clipRange');
  return { range: asked.at(-1)?.range ?? null, notice: p.ui.notices.kind() };
}

const marks = (p: Page) => {
  const { a, b } = p.app.playerSession.transport.peek().ab;
  return [a?.frame ?? null, b?.frame ?? null];
};

describe.each<[string, Marker]>([
  ['the A and B keys', keyboard],
  ['the menus and the rail', menu],
])('marks set by %s', (_name, mark) => {
  it("export a VFR clip at the pictures' own timestamps", () => {
    const p = open();
    markAt(p, A, 'a', mark);
    markAt(p, B, 'b', mark);
    expect(marks(p)).toEqual([A, B]);
    const { range, notice } = exportClip(p);
    expect(notice).toBeNull();
    expect(range).toEqual({
      a: expect.closeTo(A / FPS + late(A), 9),
      b: expect.closeTo(B / FPS + late(B), 9),
      early: 0,
    });
  });

  it('refuse a clip of retimed Live transcode pictures', () => {
    const p = open(true);
    markAt(p, A, 'a', mark);
    markAt(p, B, 'b', mark);
    expect(marks(p)).toEqual([A, B]);
    expect(exportClip(p)).toEqual({ range: null, notice: 'clipRefusal' });
  });
});

describe('what stays apart', () => {
  it('the same mark again: the key clears it, the menu keeps it with its picture', () => {
    const p = open();
    markAt(p, B, 'b', menu);
    markAt(p, A, 'a', menu);
    menu(p, 'a');
    expect(marks(p)).toEqual([A, B]);
    expect(exportClip(p).range).toMatchObject({ a: expect.closeTo(A / FPS + late(A), 9) });
    keyboard(p, 'a');
    expect(marks(p)).toEqual([null, B]);
  });

  it("a pin dragged to a frame counts at that frame's time, not at the picture on screen", () => {
    const p = open();
    markAt(p, A, 'a', menu);
    p.app.playerSession.execute({ type: 'setAbMark', end: 'b', frame: B });
    expect(exportClip(p).range).toEqual({
      a: expect.closeTo(A / FPS + late(A), 9),
      b: expect.closeTo(B / FPS, 9),
      early: 0,
    });
  });
});
