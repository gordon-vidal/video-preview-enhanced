import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type * as Playback from '../../../media/playback/index';
import type { Fields, OracleEvent, TraceRecord } from './compare';
import { Lockstep } from './lockstep';
import { NativeHost } from './native-host';
import { type HostCommand, RemoteHost } from './remote-host';
import type { ClipName, Route, Trace, TraceOp } from './traces';

type Port = Playback.DecoderPort & Playback.Decoder;

/** What the recorder uses of test/engine/harness.js open(). */
interface Opened {
  readonly player: Port;
  readonly fps: number;
  readonly n: number;
  readonly shown: { readonly y: Uint8Array | null; readonly w: number; readonly h: number } | null;
  /** Replaced, never changed in place: the harness's own marks take no written time. */
  ab: { readonly a: number | null; readonly b: number | null };
  setMuted(muted: boolean): void;
  onEnded?: (info: { natural?: boolean; stopped?: boolean }) => void;
  onTick?: () => void;
  until(cond: () => unknown, what: string, timeout?: number): Promise<unknown>;
  close(): void;
}
interface FakeCodecs {
  readonly liveFrames: ReadonlySet<unknown>;
  readonly decoders: readonly { readonly state: string }[];
  restore(): void;
}
interface Harness {
  open(file: string, o: { onCreate(port: Port): void; waitRate: boolean; mem?: object }): Promise<Opened>;
  installWebCodecs(o: { shouldFail(chunk: { timestamp: number }): boolean }): FakeCodecs;
}
interface EngineEnv {
  readonly host: { receive(message: unknown): void };
}
interface EngineModule {
  readonly LibavPlayer: new (meta: object, cfg: object, opts?: object) => Port;
}
type CreateEngine = (env: EngineEnv) => EngineModule;
/** The host's end of one decoder: takes the engine's commands and answers through `reply`. */
type HostEnd = (reply: (message: object) => void) => (command: HostCommand) => void;

interface SoundNode {
  connect(target: object): void;
  disconnect(): void;
}
interface SoundSource extends SoundNode {
  buffer?: {
    readonly duration: number;
    readonly numberOfChannels: number;
    getChannelData(channel: number): Float32Array;
  };
  start(when: number, offset?: number): void;
  stop(when?: number): void;
}
interface GainParam {
  value: number;
  setValueAtTime(value: number, at: number): void;
  linearRampToValueAtTime(value: number, at: number): void;
  cancelScheduledValues(from: number): void;
}
interface GainNode extends SoundNode {
  readonly gain: GainParam;
}
interface SoundContext {
  readonly state: string;
  readonly currentTime: number;
  readonly destination: object;
  createBufferSource(): SoundSource;
  createGain(): GainNode;
}

/** Worker traffic that only says how the bytes move, not what the player asked for. */
const PLUMBING = new Set(['open', 'config', 'more', 'block', 'recycle', 'fillMore', 'playback']);
const ASKED = ['t', 'from', 'to', 'on', 'back', 'w', 'h', 'rate', 'recoverTransport'];
const REST_MS = 15_000;
/** Longer than any trace. */
const SLOT_MS = 120_000;
/** Longer than any timer the engine sets, so a late one shows up as an event after dispose. */
const AFTERMATH_MS = 5_000;

const round = (x: number | null | undefined): number | null =>
  typeof x === 'number' && Number.isFinite(x) ? Math.round(x * 1e6) / 1e6 : null;

/** Replays traces on the engine of the checkout at `root`, through that checkout's own harness and playback core. */
export class Recorder {
  private readonly lockstep = new Lockstep();
  private readonly harness: Harness;
  private readonly createEngine: CreateEngine;
  private readonly contexts: SoundContext[] = [];
  /** The hosts of this trace's native decoders, the newest last. */
  private readonly nativeHosts: NativeHost[] = [];
  private events: OracleEvent[] = [];
  private startedAt = 0;
  private reads = 0;
  /** Where the last sound given to the page ends (AudioContext time); null: none yet. */
  private soundEnd: number | null = null;

  constructor(
    root: string,
    private readonly clips: Readonly<Record<ClipName, string>>,
  ) {
    this.lockstep.install();
    const requireThere = createRequire(path.join(root, 'test', 'engine', 'harness.js'));
    this.harness = requireThere('./harness') as Harness;
    // On 0.16.0 baselines, the harness leaves timestretch.js out; on post-1B trees, playback-core sets globalThis.TimeStretch.
    const legacyStretch = path.join(root, 'media', 'timestretch.js');
    if (existsSync(legacyStretch)) requireThere(legacyStretch);
    this.lockstep.watchThreads((message) => this.asked(message));
    this.createEngine = Reflect.get(globalThis, 'createEngine') as CreateEngine;
    this.watchSound();
  }

  async record(trace: Trace): Promise<TraceRecord> {
    this.lockstep.skipToNext(SLOT_MS);
    this.events = [];
    this.startedAt = this.lockstep.now();
    this.reads = 0;
    this.soundEnd = null;
    this.contexts.length = 0;
    this.nativeHosts.length = 0;
    const webCodecs = trace.route === 'webcodecs' || trace.route === 'remote';
    const codecs = webCodecs ? this.harness.installWebCodecs({ shouldFail: failOnce(trace.failAt) }) : null;
    Reflect.set(globalThis, 'createEngine', this.engineFor(trace.route));
    const { fetch } = globalThis;
    if (trace.route === 'native') Reflect.set(globalThis, 'fetch', this.frameServer());
    const held = this.held(codecs);
    try {
      await this.lockstep.run(this.replay(trace));
      this.noteLeaks('at dispose', held, codecs);
      await this.lockstep.advance(AFTERMATH_MS);
      this.noteLeaks('after dispose', held, codecs);
    } catch (error) {
      this.note('failed', String(error instanceof Error ? error.message : error));
    } finally {
      codecs?.restore();
      Reflect.set(globalThis, 'fetch', fetch);
    }
    return { name: trace.name, covers: trace.covers, events: this.events };
  }

  /** Real time again: test/tracks/driver.js joins the decoder threads on it. */
  close(): void {
    this.lockstep.restore();
  }

  private async replay(trace: Trace): Promise<void> {
    const decoders = 1 + trace.ops.filter((op) => op.k === 'replaceDecoder').length;
    const opened: Opened[] = [];
    let session: Session | null = null;
    try {
      for (let i = 0; i < decoders; i++) {
        const P = await this.harness.open(this.clips[trace.clip], {
          onCreate: (port) => this.watchPort(port, i, () => opened[i]),
          // A paused remote stream reads one second ahead, less than the harness waits for to learn a rate.
          waitRate: trace.route !== 'remote',
          ...(trace.frameBytes ? { mem: { ...memoryBudgets(), frames: trace.frameBytes } } : {}),
        });
        opened.push(P);
      }
      session = new Session(
        opened,
        (kind, what, fields) => this.note(kind, what, fields),
        () => this.reads,
        () => this.nativeHosts.at(-1)?.breakStream(),
      );
      for (const op of trace.ops) await session.run(op);
      this.note('op', 'dispose');
    } finally {
      session?.dispose();
      // The harness swallows what a dispose throws; the engine's own comes first.
      for (const P of opened) {
        P.player.close();
        P.close();
      }
    }
  }

  private note(kind: OracleEvent['kind'], what?: string, fields?: Fields): void {
    const at = Math.round(this.lockstep.now() - this.startedAt);
    this.events.push({ at, kind, ...(what === undefined ? {} : { what }), ...(fields ? { fields } : {}) });
  }

  private asked(m: { readonly type: string }): void {
    if (m.type === 'more') this.reads++;
    if (PLUMBING.has(m.type)) return;
    const asked = ASKED.filter((key) => key in m).map((key) => [key, plain(Reflect.get(m, key))]);
    this.note('ask', m.type, Object.fromEntries(asked) as Fields);
  }

  private watchPort(port: Port, decoder: number, opened: () => Opened | undefined): void {
    port.onPort('picture', (e) => {
      const shown = opened()?.shown;
      this.note('picture', e.quality, {
        decoder,
        pts: round(e.pts),
        srcPts: round(e.srcPts),
        frame: e.frame,
        size: shown ? `${shown.w}x${shown.h}` : null,
        pixels: pixelsOf(opened()),
      });
    });
    port.onPort('ack', (e) =>
      this.note('ack', e.operation, {
        decoder,
        gen: e.gen,
        ...(e.operation === 'position' ? { frame: e.frame, pts: round(e.receipt?.pts) } : {}),
      }),
    );
    port.onPort('end', (e) => this.note('end', e.reason, { decoder, terminal: e.terminal, lastPts: round(e.lastPts) }));
    port.onPort('error', (e) => this.note('error', e.where, { decoder, message: e.message, fatal: e.fatal }));
  }

  private watchSound(): void {
    const recorder = this;
    const Base = Reflect.get(globalThis, 'AudioContext') as unknown as new () => SoundContext;
    class RecordedContext extends Base {
      private readonly wires = new Map<object, object>();
      constructor() {
        super();
        recorder.contexts.push(this);
      }
      override createBufferSource(): SoundSource {
        const node = this.wired(super.createBufferSource());
        node.start = (when, offset = 0) => {
          const seconds = (node.buffer?.duration ?? 0) - offset;
          recorder.note('audio', 'start', {
            in: round(when - this.currentTime),
            gap: recorder.soundEnd === null ? null : round(when - recorder.soundEnd),
            seconds: round(seconds),
            samples: samplesOf(node),
            connected: this.reachesOutput(node),
          });
          recorder.soundEnd = when + seconds;
        };
        node.stop = (when = this.currentTime) => {
          recorder.note('audio', 'stop', { in: round(when - this.currentTime) });
        };
        return node;
      }
      override createGain(): GainNode {
        const node = this.wired(super.createGain());
        // The volume node feeds the destination; any other gain fades one voice.
        const wrote = (write: string, value: number | null, at = this.currentTime) =>
          recorder.note('audio', this.wires.get(node) === this.destination ? 'gain' : 'fade', {
            write,
            value: round(value),
            in: round(at - this.currentTime),
          });
        let current = node.gain.value;
        Object.defineProperty(node.gain, 'value', {
          get: () => current,
          set: (value: number) => {
            current = value;
            wrote('value', value);
          },
        });
        node.gain.setValueAtTime = (value, at) => wrote('set', value, at);
        node.gain.linearRampToValueAtTime = (value, at) => wrote('ramp', value, at);
        node.gain.cancelScheduledValues = (from) => wrote('cancel', null, from);
        return node;
      }
      private wired<T extends SoundNode>(node: T): T {
        node.connect = (target) => {
          this.wires.set(node, target);
        };
        node.disconnect = () => {
          this.wires.delete(node);
        };
        return node;
      }
      private reachesOutput(node: object): boolean {
        let at: object | undefined = node;
        while (at && at !== this.destination) at = this.wires.get(at);
        return at !== undefined;
      }
    }
    Reflect.set(globalThis, 'AudioContext', RecordedContext);
  }

  private engineFor(route: Route): CreateEngine {
    if (route === 'remote')
      return this.hostEngine((reply) => {
        const remote = new RemoteHost();
        return (m) => {
          const answer = remote.answer(m);
          if (answer) reply({ type: 'nd', m: answer });
        };
      });
    if (route === 'native')
      return this.hostEngine((reply) => {
        const native = new NativeHost(`http://127.0.0.1/f/${this.nativeHosts.length}`, reply);
        this.nativeHosts.push(native);
        return (m) => native.receive(m);
      });
    return this.createEngine;
  }

  /** The engine of a file its host decodes: the decoder is at the other end of the host's channel. */
  private hostEngine(hostEnd: HostEnd): CreateEngine {
    return (env) => {
      const engine = this.createEngine(env);
      const receive = hostEnd((reply) => env.host.receive(reply));
      const post = (m: HostCommand) => {
        this.asked(m);
        this.lockstep.later(() => receive(m));
      };
      const native = Reflect.get(env.host, 'native') as { post(m: HostCommand): void };
      native.post = post;
      return {
        LibavPlayer: class extends engine.LibavPlayer {
          constructor(meta: object, cfg: object, opts?: object) {
            super({ ...meta, native: true }, cfg, opts);
          }
        },
      };
    };
  }

  /** The page's fetch, reaching the frame stream of the native decoder that offered the URL. */
  private frameServer(): typeof fetch {
    return async (url, init) => {
      const host = this.nativeHosts.find((native) => native.url === url);
      return host ? host.connect(init?.signal) : new Response(null, { status: 403 });
    };
  }

  /** What a disposed player must have given back. */
  private held(codecs: FakeCodecs | null): Readonly<Record<string, number>> {
    return {
      timers: this.lockstep.pendingTimers,
      threads: this.lockstep.liveThreads,
      sound: this.contexts.filter((c) => c.state !== 'closed').length,
      pictures: codecs?.liveFrames.size ?? 0,
      codecs: codecs?.decoders.filter((d) => d.state !== 'closed').length ?? 0,
      streams: this.nativeHosts.filter((native) => native.connected).length,
    };
  }

  private noteLeaks(when: string, before: Readonly<Record<string, number>>, codecs: FakeCodecs | null): void {
    const left = Object.entries(this.held(codecs)).filter(([kind, n]) => n !== before[kind]);
    if (left.length)
      this.note('leak', when, Object.fromEntries(left.map(([kind, n]) => [kind, n - (before[kind] ?? 0)])));
  }
}

const plain = (x: unknown): string | number | boolean | null =>
  typeof x === 'number' ? round(x) : typeof x === 'string' || typeof x === 'boolean' ? x : null;

function pixelsOf(P: Opened | undefined): string | null {
  const y = P?.shown?.y;
  return y ? createHash('sha1').update(y).digest('hex').slice(0, 12) : null;
}

function samplesOf({ buffer }: SoundSource): string | null {
  if (!buffer) return null;
  const hash = createHash('sha1');
  for (let c = 0; c < buffer.numberOfChannels; c++) hash.update(buffer.getChannelData(c));
  return hash.digest('hex').slice(0, 12);
}

const memoryBudgets = (): object => {
  const vpe = Reflect.get(globalThis, 'VpeEngine') as
    | { memBudget?: { budgets(gigabytes: number): object } }
    | undefined;
  const mb = vpe?.memBudget ?? (Reflect.get(globalThis, 'MemBudget') as { budgets(gigabytes: number): object });
  return mb.budgets(32);
};

function failOnce(at: number | undefined): (chunk: { timestamp: number }) => boolean {
  let failed = at === undefined;
  // Engine chunk timestamps are 2x microseconds (media/engine.js onBatch).
  return ({ timestamp }) => {
    if (failed || at === undefined || Math.abs(timestamp / 2e6 - at) > 1e-3) return false;
    failed = true;
    return true;
  };
}

/** The page's end of the playback core over the opened decoders, as test/engine/frames_model_replay.js wires it. */
class Session {
  private readonly core: Playback.PlaybackCore;
  private tab: Playback.TabIntent;
  private commits = 0;
  private live: Opened;
  private next = 1;
  private rate = 1;
  private loop = false;
  private muted = false;

  constructor(
    private readonly opened: readonly Opened[],
    private readonly note: (kind: OracleEvent['kind'], what?: string, fields?: Fields) => void,
    private readonly reads: () => number,
    private readonly breakStream: () => void,
  ) {
    const { createPlayer, clock } = Reflect.get(globalThis, 'VpePlayback') as typeof Playback;
    const first = opened[0];
    if (!first) throw new Error('no decoder');
    this.live = first;
    this.tab = { tiles: ['A'], clockId: 'A', frame: 0, maxFrame: first.n - 1, playing: false, fps: first.fps };
    this.core = createPlayer({
      clock: clock.createSystemClock(),
      targetOf: (tab, _id, frame = tab.frame) => frame,
      sharedFrameOf: (_tab, _id, frame) => frame,
      offsetOf: () => null,
      rateNow: () => this.rate,
      effectiveLoop: () => this.loop,
      abRangeOf: () => this.range(),
      soundIdNow: () => 'A',
      scheduleTick: () => {},
      log: () => {},
    });
    this.core.on('intent', ({ frame }) => {
      this.note('intent', undefined, { frame, playing: this.tab.playing });
      this.commit({ frame }, 'presentation');
    });
    this.core.on('ended', () => this.commit({ playing: false }, 'play'));
    this.core.on('error', ({ error }) => this.note('error', 'playback core', { message: String(error) }));
    for (const P of opened) {
      P.onEnded = (info) => {
        if (P !== this.live) return;
        this.note('end', 'notified', { natural: !!info.natural, stopped: !!info.stopped });
        this.core.onEnded('A', info);
      };
      P.onTick = () => {
        if (P === this.live) this.core.tick(performance.now());
      };
    }
    this.commit({}, 'change');
    this.core.addTile({ id: 'A' }, first.player);
  }

  async run(op: TraceOp): Promise<void> {
    this.note('op', Object.values(op).join(' '));
    switch (op.k) {
      case 'seek':
        this.probe(op.frame);
        return this.commit({ frame: op.frame }, 'seek');
      case 'step':
        this.probe(this.live.player.portFacts().frame + op.n);
        return this.core.step(op.n);
      case 'play':
        this.commit({ playing: true }, 'play');
        await this.wait(op.ms);
        return this.commit({ playing: false }, 'play');
      case 'start':
        return this.commit({ playing: true }, 'play');
      case 'playOut':
        this.commit({ playing: true }, 'play');
        return this.reach(() => !this.tab.playing, 'the end');
      case 'rate':
        this.rate = op.rate;
        return this.commit({}, 'prefs');
      case 'loop':
        this.loop = !this.loop;
        return this.commit({}, 'prefs');
      case 'mute':
        this.muted = !this.muted;
        return this.live.setMuted(this.muted);
      case 'markA':
        this.live.ab = { a: op.frame / this.live.fps, b: this.live.ab.b };
        return;
      case 'markB':
        this.live.ab = { a: this.live.ab.a, b: op.frame / this.live.fps };
        return;
      case 'clearAb':
        this.live.ab = { a: null, b: null };
        return;
      case 'replaceDecoder':
        return this.replaceDecoder();
      case 'view':
        this.live.player.setOutputSize(op.w, op.h, { when: op.when });
        return;
      case 'breakStream':
        return this.breakStream();
      case 'wait':
        return this.wait(op.ms);
      case 'settle':
        await this.reach(() => this.rests(), 'rest');
        return this.noteRest();
    }
  }

  dispose(): void {
    this.core.dispose();
  }

  private range(): Playback.timeline.TimelineLoop | null {
    const { a, b } = this.live.ab;
    return b !== null && b > (a ?? 0) ? ({ start: a ?? 0, end: b } as Playback.timeline.TimelineLoop) : null;
  }

  private commit(change: Partial<Playback.TabIntent>, kind: Playback.CommitKind): void {
    this.tab = { ...this.tab, ...change };
    this.core.setIntent(this.tab, ++this.commits, kind);
  }

  private replaceDecoder(): void {
    const old = this.live;
    const fresh = this.opened[this.next++];
    if (!fresh) throw new Error('no decoder left to replace with');
    fresh.ab = { a: old.ab.a, b: old.ab.b };
    this.live = fresh;
    this.core.restartTile('A', fresh.player);
    old.close();
  }

  /** Whether the engine already holds the picture about to be asked for: what a cache hit or miss is to its callers. */
  private probe(target: number): void {
    const frame = Math.max(0, Math.min(this.tab.maxFrame, target));
    this.note('serve', this.live.player.canServe({ frame }).cost, { frame });
  }

  private rests(): boolean {
    const { settled, busy } = this.core.state();
    return settled && !busy && !this.live.player.portFacts().pendingSeek;
  }

  private noteRest(): void {
    const { player } = this.live;
    const facts = player.portFacts();
    this.note('rest', undefined, {
      frame: this.tab.frame,
      shown: facts.shown,
      shownCount: facts.shownCount,
      phase: facts.phase,
      playing: this.tab.playing,
      gen: facts.gen,
      pixels: pixelsOf(this.live),
      committed: round(this.core.committedOf('A')?.pts),
      clock: round(player.rel(player.now())),
      eof: player.syncState().eof,
      reads: this.reads(),
    });
  }

  private async wait(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async reach(cond: () => boolean, what: string): Promise<void> {
    if (!(await this.live.until(cond, what, REST_MS))) throw new Error(`never reached ${what}`);
  }
}
