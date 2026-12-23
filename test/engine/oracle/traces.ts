import type { Op } from '../../lib/reference-player';

/** The reference player's operations, plus what only a real engine needs said: when to wait, and for what. */
export type TraceOp =
  | Exclude<Op, { k: 'volume' | 'replaceClip' | 'slow' | 'lose' | 'capture' | 'dispose' }>
  | { readonly k: 'markB'; readonly frame: number }
  /** Waits until everything asked has landed, then records where the player rests. */
  | { readonly k: 'settle' }
  /** Plays until the clip ends. */
  | { readonly k: 'playOut' }
  /** Starts playing and goes on to the next operation. */
  | { readonly k: 'start' }
  /** The picture's area on the page changes. */
  | { readonly k: 'view'; readonly w: number; readonly h: number; readonly when: 'now' | 'next-seek' }
  /** native: the frame stream's connection drops. */
  | { readonly k: 'breakStream' }
  | { readonly k: 'wait'; readonly ms: number };

/**
 * wasm: the bundled decoder on its real thread; webcodecs, remote: test/engine/fake-webcodecs.ts behind the engine;
 * native: a scripted host (native-host.ts) behind the engine's frame stream. remote and native play the host's own clip.
 */
export type Route = 'wasm' | 'webcodecs' | 'remote' | 'native';

export const CLIPS = ['h264', 'vfrB', 'dense', 'vp8'] as const;
export type ClipName = (typeof CLIPS)[number];

/** Every trace ends in dispose, wherever its last operation left the player. */
export interface Trace {
  readonly name: string;
  readonly clip: ClipName;
  readonly route: Route;
  /** See TraceRecord.covers (compare.ts). */
  readonly covers: readonly string[];
  readonly ops: readonly TraceOp[];
  /** webcodecs: the decoder fails once, on the packet at this time (seconds). */
  readonly failAt?: number;
  /** The memory for decoded pictures when the engine's own would hold the whole clip, so no move would miss. */
  readonly frameBytes?: number;
}

const settle: TraceOp = { k: 'settle' };
const seek = (frame: number): TraceOp => ({ k: 'seek', frame });
const wait = (ms: number): TraceOp => ({ k: 'wait', ms });
const play = (ms: number): TraceOp => ({ k: 'play', ms });
const view = (h: 36 | 72, when: 'now' | 'next-seek' = 'now'): TraceOp => ({ k: 'view', w: (h * 16) / 9, h, when });
const steps = (...by: number[]): TraceOp[] => by.map((n) => ({ k: 'step', n }));
const settled = (...ops: TraceOp[]): TraceOp[] => ops.flatMap((op) => [op, settle]);

export const TRACES: readonly Trace[] = [
  {
    name: 'seeks, settled and overtaken',
    clip: 'h264',
    route: 'wasm',
    covers: ['serve cached', 'serve decode', 'ask seek', 'ack position'],
    ops: [settle, ...settled(seek(45), seek(48), seek(10), seek(89), seek(0)), seek(80), seek(20), seek(50), settle],
  },
  {
    name: 'frame steps across a keyframe',
    clip: 'h264',
    route: 'wasm',
    covers: ['serve cached', 'ack position'],
    ops: [settle, seek(28), settle, ...settled(...steps(1, 1, 1, 1, -1, -1, -1, -1, -1, 5, -5))],
  },
  {
    name: 'rapid reversals on 15 -> 30 -> 60 fps with B-frames, a decoder replaced mid-step',
    clip: 'vfrB',
    route: 'wasm',
    covers: ['serve cached', 'serve decode', 'ask seek', 'ask init'],
    frameBytes: 1e6,
    ops: [
      settle,
      ...settled(...steps(57)),
      ...settled(...steps(1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1, -1)),
      ...[...steps(5, -1, 1, 1, -5, -5, 5), settle],
      ...[...steps(-1, -1, 1), settle],
      ...[...steps(2), { k: 'replaceDecoder' } as const, ...steps(1), settle],
      ...settled(seek(10), ...steps(-1)),
    ],
  },
  {
    name: 'pictures 500 us apart, stepped, interrupted and replaced',
    clip: 'dense',
    route: 'wasm',
    covers: ['serve cached', 'ask init'],
    ops: [
      settle,
      ...settled(...steps(10, 1, 1, 1, -1, -1, -1, 2, -2)),
      ...[...steps(1, 1, 1, -1), settle],
      ...settled({ k: 'replaceDecoder' }),
    ],
  },
  {
    name: 'a decoder replaced after Play and Pause among pictures sharing a frame number',
    clip: 'vfrB',
    route: 'wasm',
    covers: ['ask init'],
    ops: [
      settle,
      ...settled(...steps(60)),
      ...[90, 110, 130, 150].flatMap((ms) => [play(ms), settle, { k: 'replaceDecoder' } as const, settle]),
    ],
  },
  {
    name: 'Play on the first of the pictures sharing the last frame number',
    clip: 'vfrB',
    route: 'wasm',
    covers: ['picture'],
    ops: [settle, ...settled(...steps(1000, -1), play(300))],
  },
  {
    name: 'A-B loop with sound',
    clip: 'h264',
    route: 'wasm',
    covers: ['ask seek', 'audio start', 'audio stop'],
    ops: [
      settle,
      ...settled({ k: 'markA', frame: 30 }, { k: 'markB', frame: 45 }, seek(33), play(1600)),
      ...settled({ k: 'clearAb' }, play(400)),
    ],
  },
  {
    name: 'play, pause, step back, mute, change speed',
    clip: 'h264',
    route: 'wasm',
    covers: ['serve cached', 'audio start', 'audio stop', 'audio gain', 'ask init'],
    ops: [
      settle,
      ...settled(play(600), ...steps(-1, -1, -1)),
      ...[...steps(-1, -1, 1), settle],
      ...([{ k: 'start' }, wait(100), { k: 'mute' }, wait(100), { k: 'mute' }, play(100), settle] as const),
      ...settled({ k: 'rate', rate: 2 }, play(300)),
      ...settled({ k: 'replaceDecoder' }, ...steps(-1)),
    ],
  },
  {
    name: 'natural end, start over, loop',
    clip: 'h264',
    route: 'wasm',
    covers: ['end natural', 'end notified', 'audio start'],
    ops: [settle, ...settled(seek(75), { k: 'playOut' }, play(300), { k: 'loop' }, seek(80), play(1200))],
  },
  {
    name: 'WebCodecs: a decoder error, play, step back, seek',
    clip: 'vp8',
    route: 'webcodecs',
    covers: ['ask rereadVideo', 'serve cached', 'serve decode', 'end'],
    failAt: 1.5,
    ops: [settle, ...settled(play(500), ...steps(-1, -1, 1), seek(50), seek(5), { k: 'playOut' }, ...steps(-1))],
  },
  {
    name: 'remote stream: the packets behind a paused picture are filled and stepped into',
    clip: 'vp8',
    route: 'remote',
    covers: ['ask fill', 'serve packets', 'serve decode'],
    ops: [
      settle,
      ...settled(seek(150), wait(600), seek(127), ...steps(-1, -1, 3), play(500), ...steps(-1)),
      ...settled(seek(30), wait(600), seek(10)),
    ],
  },
  {
    name: 'dispose mid-seek',
    clip: 'vfrB',
    route: 'wasm',
    covers: ['ask seek'],
    frameBytes: 1e6,
    ops: [settle, seek(200)],
  },
  {
    name: 'dispose while playing with sound',
    clip: 'h264',
    route: 'wasm',
    covers: ['audio start'],
    ops: [settle, { k: 'start' }, wait(400)],
  },
  {
    name: 'dispose while a packet fill is due',
    clip: 'vp8',
    route: 'remote',
    covers: ['ask seek'],
    ops: [settle, seek(150), settle],
  },
  {
    name: 'native: play, pause, steps both ways, seeks settled and overtaken',
    clip: 'h264',
    route: 'native',
    covers: ['serve cached', 'serve restart', 'ask seek', 'ack position', 'audio start', 'audio stop'],
    frameBytes: 1e6,
    ops: [
      settle,
      ...settled(...steps(1, 1, -1), play(600), ...steps(1, 1, -1, -1)),
      ...[seek(150), seek(40), seek(200), settle],
      ...settled(...steps(-1, -1, -1, 1), seek(100), ...steps(-20, -1), seek(0)),
      ...[...steps(3, -1, 1), settle],
    ],
  },
  {
    name: 'native: the picture resized at rest, for the next seek, mid-seek and while playing',
    clip: 'h264',
    route: 'native',
    covers: ['ask view', 'ask seek', 'audio start'],
    ops: [
      settle,
      ...settled(view(36), seek(60), view(72), view(36, 'next-seek'), ...steps(1), seek(120), ...steps(-1)),
      ...[seek(30), view(72), settle],
      ...[view(36), seek(90), { k: 'start' } as const, wait(200), view(72), wait(300), play(100), settle],
    ],
  },
  {
    name: 'native: natural end, start over, loop, change speed',
    clip: 'h264',
    route: 'native',
    covers: ['end natural', 'end notified', 'audio start', 'ask seek'],
    ops: [
      settle,
      ...settled(seek(225), { k: 'playOut' }, ...steps(-1), seek(239), play(300)),
      ...settled({ k: 'loop' }, { k: 'rate', rate: 2 }, seek(230), play(900)),
    ],
  },
  {
    name: 'native: the frame stream breaks while playing, the pictures come by message',
    clip: 'h264',
    route: 'native',
    covers: ['ask transport', 'ask seek', 'picture', 'audio start'],
    ops: [
      settle,
      ...[{ k: 'start' } as const, wait(200), { k: 'breakStream' } as const, wait(300), play(100), settle],
      ...settled(...steps(1, -1), seek(220), { k: 'playOut' }),
    ],
  },
  {
    name: 'native: dispose mid-seek',
    clip: 'h264',
    route: 'native',
    covers: ['ask seek'],
    ops: [settle, seek(150), wait(42)],
  },
  {
    name: 'native: dispose while playing with sound',
    clip: 'h264',
    route: 'native',
    covers: ['audio start'],
    ops: [settle, { k: 'start' }, wait(400)],
  },
];
