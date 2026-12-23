// The production page (media/page/ through WorkspaceBridge, SessionController, TransportCoordinator, PlaybackCore,
// OperationQueue, EnginePortAdapter, NullVideoSink, FrameCapture and PictureReads) on the page simulator
// (test/sim/page.js: fake DOM, virtual clock, FakeDecoderPort), driven by reference-player operations. It reads only
// the boundary: session commands in, the decoder edge, the sink's receipts, the tab and posted messages out.
import { createRequire } from 'node:module';
import type { Op, RefClip, Settings } from '../lib/reference-player';

interface EdgeEvent {
  readonly op?: string;
  readonly ev?: string;
  readonly rate?: number;
  readonly loop?: boolean;
  /** A seek's own time; a step's seek is `stepping`. */
  readonly t?: number;
  readonly stepping?: boolean;
  readonly gen?: number;
  readonly accepted?: boolean;
}
interface Receipt {
  readonly pts: number;
  readonly frame: number | null;
  readonly quality: string;
  readonly gen: number;
}
interface AckEvent {
  readonly operation: 'controls' | 'position';
  readonly gen: number;
}
interface FakeModel {
  pictures: readonly { i: number; t: number }[];
  seekBaseMs: number;
  perFrameMs: number;
  adversary: { stale: number; duplicate: number };
}
interface FakeDecoder {
  readonly clip: { readonly id: string };
  readonly edge: readonly EdgeEvent[];
  readonly direct: readonly string[];
  readonly shownK: number;
  readonly shownT: number | null;
  readonly disposed: boolean;
  readonly firstShown: boolean;
  readonly timing: { readonly startT: number; readonly pics: readonly { i: number; t: number }[] };
  snapshotSource?: () => unknown;
  committedPicture(): Receipt | null;
  onPort(event: 'ack', listener: (e: AckEvent) => void): () => void;
  loseSeek(): void;
}
interface Hooks {
  onFrame(frame: number): void;
  onEnded(info: { natural: boolean }): void;
}
interface Transport {
  readonly frame: number;
  readonly playing: boolean;
  readonly rate: number;
  readonly volume: number;
  readonly muted: boolean;
  readonly onEnd: string;
  readonly ab: { readonly a: { readonly frame: number } | null };
}
interface ClipSpec {
  readonly id: string;
  readonly name: string;
  readonly fps: number;
  readonly frames: number;
  readonly width: number;
  readonly height: number;
}
type Command = Readonly<Record<string, unknown> & { type: string }>;
interface BootEnv {
  readonly createPlayer: (spec: ClipSpec, host: unknown, hooks: Hooks) => FakeDecoder;
}
interface Page {
  readonly clock: { now(): number };
  readonly posted: readonly { readonly type: string; readonly frame?: number; readonly data?: Uint8Array }[];
  readonly ui: { readonly bridge: { run(cmds: readonly Command[]): void } };
  readonly app: { readonly playerSession: { readonly transport: { peek(): Transport } } };
  tab(): { readonly frame: number; readonly playing: boolean; readonly tiles: readonly string[] };
  player(id?: string): FakeDecoder | null;
  send(m: Command): void;
  act(name: string): void;
  advance(ms: number): void;
  settle(maxMs?: number): number;
  runUntil(pred: () => boolean, maxMs: number, label?: string): number;
  open(): Page;
  leaks(): { timers: number; frames: number; global: readonly string[] };
  listenerDiff(): readonly string[];
  traceText(n?: number): string;
  dispose(): void;
}
interface PageOptions {
  readonly clips: readonly ClipSpec[];
  readonly seed: number;
  readonly model: (clip: ClipSpec) => FakeModel;
  readonly bootEnv: (env: BootEnv) => BootEnv;
}

const require = createRequire(import.meta.url);
const { createPage } = require('../sim/page.js') as {
  createPage(o: PageOptions): Page;
};
const { pngCanvas } = require('../lib/stub-port.js') as {
  pngCanvas(clip: ClipSpec, bytes: readonly number[]): unknown;
};

/** The longest a settled interaction may take, in virtual ms: the bound every wait is held to. */
export const SETTLE_MS = 6000;
/** A move whose reply never comes is sent again by its deadline: 10 s, then one more seek. */
export const LOST_MS = 12_000;
const PNG = [137, 80, 78, 71, 13, 10, 26, 10];
const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

export interface Observed {
  readonly clipId: string;
  readonly k: number;
  readonly pts: number | null;
  readonly tabFrame: number;
  readonly receipt: Receipt | null;
  readonly settings: Settings;
  readonly decoderRate: number | null;
  readonly decoderLoop: boolean | null;
}

/** One page and its decoders, the made ones in order, with the hooks each got. */
export class SimSession {
  readonly page: Page;
  private readonly made: { p: FakeDecoder; hooks: Hooks; acks: Map<number, number>; off: () => void }[] = [];
  private readonly models = new Map<string, FakeModel>();
  private replaced = 0;
  private loseNext = false;
  /** Every position gen a port acknowledged twice: one terminal outcome per operation. */
  readonly doubleAcks: string[] = [];

  constructor(
    private readonly clips: { readonly first: RefClip; readonly alt: RefClip },
    seed: number,
    private readonly adversary = { stale: 0.3, duplicate: 0.3 },
  ) {
    this.page = createPage({
      clips: [this.spec('A', clips.first)],
      seed,
      model: (clip) => this.modelOf(clip.id),
      bootEnv: (env) => ({
        ...env,
        createPlayer: (spec, host, hooks) => {
          const p = env.createPlayer(spec, host, hooks);
          // The saved bytes name the picture the decoder had on stage when capture read it.
          p.snapshotSource = () => pngCanvas(spec, [...PNG, p.shownK >> 8, p.shownK & 255]);
          const acks = new Map<number, number>();
          const off = p.onPort('ack', (e) => {
            if (e.operation !== 'position') return;
            const n = (acks.get(e.gen) ?? 0) + 1;
            acks.set(e.gen, n);
            if (n > 1) this.doubleAcks.push(`${p.clip.id} gen ${e.gen}`);
          });
          this.made.push({ p, hooks, acks, off });
          return p;
        },
      }),
    });
    this.page.open();
    this.page.settle(SETTLE_MS);
  }

  private spec(id: string, clip: RefClip): ClipSpec {
    this.models.set(id, {
      pictures: clip.pics,
      seekBaseMs: 40,
      perFrameMs: 3,
      adversary: { ...this.adversary },
    });
    return { id, name: `${clip.id}.mp4`, fps: clip.fps, frames: clip.frames, width: 1280, height: 720 };
  }

  private modelOf(id: string): FakeModel {
    const m = this.models.get(id);
    if (!m) throw new Error(`no model for clip ${id}`);
    return m;
  }

  get clipId(): string {
    return this.page.tab().tiles[0] ?? '';
  }

  /** The live decoder of the slot. */
  decoder(): FakeDecoder {
    const p = this.page.player(this.clipId);
    if (!p) throw new Error('no live decoder');
    return p;
  }

  /** All decoders made so far, retired ones included. */
  decoders(): readonly FakeDecoder[] {
    return this.made.map((m) => m.p);
  }

  /**
   * Issues one operation through the production command path. `rapid`: no settling after it, unless its reply was
   * lost (it settles by its deadline). `saved`: the picture index a capture's saved bytes name (null: none saved).
   */
  async issue(op: Op, rapid: boolean, nextClip: RefClip): Promise<{ settled: boolean; saved?: number | null }> {
    const run = (...cmds: Command[]) => this.page.ui.bridge.run(cmds);
    switch (op.k) {
      case 'seek':
        run({ type: 'seekFrame', frame: op.frame });
        break;
      case 'step':
        run({ type: 'step', frames: op.n });
        break;
      case 'rate':
        run({ type: 'setRate', rate: op.rate });
        break;
      case 'volume':
        run({ type: 'setVolume', volume: op.volume });
        break;
      case 'mute':
        run({ type: 'toggleMute' });
        break;
      case 'loop':
        run({ type: 'toggleLoop' });
        break;
      case 'markA':
        run({ type: 'setAbMark', end: 'a', frame: op.frame });
        break;
      case 'clearAb':
        run({ type: 'clearAb' });
        break;
      case 'replaceDecoder': {
        const retired = this.made.at(-1);
        this.page.send({ type: 'libav', clipId: this.clipId, meta: { native: false } });
        // The retired decoder's late callbacks: none may move the page.
        retired?.hooks.onFrame(0);
        retired?.hooks.onEnded({ natural: true });
        break;
      }
      case 'replaceClip': {
        const id = `R${++this.replaced}`;
        this.page.send({ type: 'replaceTile', oldId: this.clipId, clip: this.spec(id, nextClip) });
        this.page.runUntil(() => this.page.player(id)?.firstShown === true, SETTLE_MS, `clip ${id} opens`);
        break;
      }
      case 'slow':
        for (const m of this.models.values()) m.seekBaseMs = op.ms;
        break;
      case 'lose':
        this.loseNext = true;
        return { settled: !rapid };
      case 'capture':
        return { settled: true, saved: await this.capture() };
      case 'play':
      case 'dispose':
        throw new Error(`${op.k} is driven by the suite`);
    }
    let lost = false;
    if (this.loseNext && (op.k === 'seek' || op.k === 'step')) {
      this.loseNext = false;
      lost = true;
      this.decoder().loseSeek();
    }
    if (!rapid || lost) this.settle(lost ? LOST_MS : SETTLE_MS);
    return { settled: !rapid || lost };
  }

  settle(maxMs = SETTLE_MS): void {
    this.page.settle(maxMs);
  }

  /** Lets `ms` pass on a page at rest; how many times it asked for an animation frame meanwhile. */
  idle(ms: number): number {
    let asked = 0;
    for (let t = 0; t <= ms; t++) {
      if (t) this.page.advance(1);
      asked += this.page.leaks().frames;
    }
    return asked;
  }

  /** Every position the live decoder was put on, in seconds from the clip's first picture. */
  seeks(): number[] {
    return this.decoder()
      .edge.filter((e) => (e.op === 'seekFrame' || e.op === 'seekTime') && !e.stepping)
      .map((e) => e.t ?? NaN);
  }

  private async capture(): Promise<number | null> {
    const saves = () => this.page.posted.filter((m) => m.type === 'saveFrame');
    const before = saves().length;
    this.page.act('saveFrame');
    for (let t = 0; t < SETTLE_MS && saves().length === before; t += 20) {
      this.page.advance(20);
      await flush();
    }
    const data = saves().at(-1)?.data;
    if (saves().length !== before + 1 || !data) return null;
    return (data.at(-2) ?? 0) * 256 + (data.at(-1) ?? 0);
  }

  /** Plays `ms`, noting the shown picture's time every observation point, then pauses and settles. */
  play(ms: number, everyMs: number): { readonly seen: readonly number[]; readonly endedAlone: boolean } {
    const seen: number[] = [];
    const run = (...cmds: Command[]) => this.page.ui.bridge.run(cmds);
    run({ type: 'play' });
    let endedAlone = false;
    for (let t = 0; t < ms; t += everyMs) {
      this.page.advance(Math.min(everyMs, ms - t));
      const p = this.decoder();
      if (p.shownT !== null) seen.push(p.shownT - p.timing.startT);
      if (!this.page.tab().playing) {
        endedAlone = true;
        break;
      }
    }
    run({ type: 'pause' });
    this.settle();
    return { seen, endedAlone };
  }

  observe(): Observed {
    const p = this.decoder();
    const t = this.page.app.playerSession.transport.peek();
    const last = <K extends keyof EdgeEvent>(op: string, key: K) =>
      p.edge.filter((e) => e.op === op).at(-1)?.[key] ?? null;
    return {
      clipId: this.clipId,
      k: p.shownK,
      pts: p.shownT === null ? null : p.shownT - p.timing.startT,
      tabFrame: this.page.tab().frame,
      receipt: p.committedPicture(),
      settings: {
        rate: t.rate,
        volume: t.volume,
        muted: t.muted,
        onEnd: t.onEnd === 'loop' ? 'loop' : 'off',
        abA: t.ab.a?.frame ?? null,
      },
      decoderRate: last('setRate', 'rate'),
      decoderLoop: last('setLoop', 'loop'),
    };
  }

  /** Moves asked of a decoder outside its Want: the command path bypassed. */
  directMoves(): string[] {
    return this.made.flatMap(({ p }) => p.direct.map((op) => `${p.clip.id}.${op}`));
  }

  /** Disposes the page now (mid-interaction or not); what it left running after `ms` more virtual ms. */
  dispose(ms = 2000): { leaks: ReturnType<Page['leaks']>; listeners: readonly string[]; heardAfter: number } {
    const heard = this.made.map(({ p }) => p.edge.length);
    this.page.dispose();
    for (const m of this.made) m.off();
    this.page.advance(ms);
    const heardAfter = this.made.reduce(
      (n, { p }, i) => n + p.edge.slice(heard[i]).filter((e) => e.op !== undefined && e.op !== 'dispose').length,
      0,
    );
    return { leaks: this.page.leaks(), listeners: this.page.listenerDiff(), heardAfter };
  }

  close(): void {
    for (const m of this.made) m.off();
    this.page.dispose();
  }
}
