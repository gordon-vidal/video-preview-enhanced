'use strict';

/** The processor's registered name. */
export const PCM_SINK_NAME = 'vpe-pcm-sink';

interface PortLike {
  onmessage: ((e: { data: unknown }) => void) | null;
  postMessage(message: unknown): void;
}

interface ProcessorLike {
  readonly port: PortLike;
}

/** The AudioWorkletGlobalScope members the processor uses (globalThis there). */
export interface PcmSinkScope {
  readonly AudioWorkletProcessor: new () => ProcessorLike;
  registerProcessor(name: string, ctor: new () => ProcessorLike): void;
  readonly currentFrame: number;
  readonly sampleRate: number;
}

/** Page -> processor. Every voice message carries the epoch it was made in; a reset starts a new one. */
export type PcmSinkMessage =
  | {
      type: 'voice';
      epoch: number;
      id: number;
      planes: Float32Array[];
      rate: number;
      when: number;
      offset: number;
      ramp: [number, number] | null;
    }
  | { type: 'fade'; epoch: number; id: number; at: number | null; seconds: number }
  | { type: 'stop'; epoch: number; id: number }
  | { type: 'reset'; epoch: number; seq: number; fade: number }
  | { type: 'settle' }
  | { type: 'dispose' };

/** Processor -> page. */
export type PcmSinkReply =
  | { type: 'ended'; epoch: number; id: number }
  | { type: 'reset-ack'; seq: number; epoch: number; frame: number };

/**
 * Registers the PCM sink processor in `scope`. It runs in the AudioWorkletGlobalScope as the source text of this
 * function (pcmSinkSource), so it must not use anything from outside its own body.
 *
 * A voice is AudioBufferSourceNode.start(when, offset) done on the audio thread, sample-accurately: linear
 * interpolation when its rate differs from the context's (as the node does), a voice that follows another within 1.5
 * frames continues it on the exact frame, a voice that starts late plays from where it would be by now (it keeps time),
 * and a voice with no neighbour fades in or out over 6 ms by itself. A reset is answered once the old epoch is
 * silent: at once from the port handler without a fade or without a voice left, else from process() when its fade
 * ended. The page fades only on a running context, and a 'settle' drops a fade a suspend froze (process() stopped).
 */
export function definePcmSink(scope: PcmSinkScope): void {
  const FADE_S = 0.006;
  const JOIN_FRAMES = 1.5;
  const SQRT1_2 = Math.SQRT1_2;

  interface Voice {
    readonly id: number;
    readonly epoch: number;
    readonly planes: Float32Array[];
    readonly len: number;
    readonly step: number;
    readonly startF: number;
    readonly pos0: number;
    readonly endF: number;
    /** Fade-in line in frames (silent at [0], full at [1]); undefined: decided on the first rendered frame. */
    ramp: [number, number] | null | undefined;
    firstF: number | null;
    /** 'open': not decided yet; 'joined': a voice follows back to back; 'faded': none did, the end fades. */
    tail: 'open' | 'joined' | 'faded';
    fadeAt: number | null;
    fadeF: number;
  }

  interface Join {
    readonly frame: number;
    readonly ramp: [number, number] | null;
  }

  class PcmSink extends scope.AudioWorkletProcessor {
    voices: Voice[] = [];
    epoch = 0;
    alive = true;
    /** Faded resets waiting for their old epochs to fall silent. */
    acks: { seq: number; epoch: number }[] = [];
    /** Where the last voice to finish ended, whether it faded out (a successor then fades in), and its fade-in. */
    lastEnd: Join & { faded: boolean } = { frame: -Infinity, faded: true, ramp: null };

    constructor() {
      super();
      this.port.onmessage = (e) => this.receive(e.data as PcmSinkMessage);
    }

    receive(m: PcmSinkMessage): void {
      const sr = scope.sampleRate;
      if (m.type === 'reset') {
        const now = scope.currentFrame;
        const fadeF = Math.max(0, m.fade * sr);
        // Only what sounds within the fade fades; a voice starting later never plays.
        this.voices =
          fadeF > 0 ? this.voices.filter((v) => v.startF < now + fadeF && this.fadeVoice(v, now, fadeF)) : [];
        this.epoch = m.epoch;
        this.lastEnd = { frame: -Infinity, faded: true, ramp: null };
        this.acks.push({ seq: m.seq, epoch: m.epoch });
        if (this.voices.length === 0) this.ackSilent(now);
        return;
      }
      if (m.type === 'settle') {
        this.voices = this.voices.filter((v) => v.epoch === this.epoch);
        this.ackSilent(scope.currentFrame);
        return;
      }
      if (m.type === 'dispose') {
        this.alive = false;
        this.voices = [];
        this.acks = [];
        return;
      }
      if (m.epoch !== this.epoch) return;
      if (m.type === 'voice') {
        const step = m.rate / sr;
        const len = m.planes[0] ? m.planes[0].length : 0;
        // At the context's rate whole frames: an exact copy, no interpolation (sub-frame timing is 21 us at most).
        const pos0 = step === 1 ? Math.round(m.offset * m.rate) : m.offset * m.rate;
        let startF = step === 1 ? Math.round(m.when * sr) : m.when * sr;
        const prev = this.predecessor(startF, null);
        if (prev !== null) startF = prev.frame;
        this.voices.push({
          id: m.id,
          epoch: m.epoch,
          planes: m.planes,
          len,
          step,
          startF,
          pos0,
          endF: startF + (len - pos0) / step,
          ramp: m.ramp ? [m.ramp[0] * sr, m.ramp[1] * sr] : undefined,
          firstF: null,
          tail: 'open',
          fadeAt: null,
          fadeF: 0,
        });
        return;
      }
      const v = this.voices.find((x) => x.id === m.id);
      if (!v) return;
      if (m.type === 'stop') {
        this.voices = this.voices.filter((x) => x !== v);
        this.port.postMessage({ type: 'ended', epoch: this.epoch, id: v.id });
      } else {
        this.fadeVoice(v, m.at === null ? scope.currentFrame : Math.max(scope.currentFrame, m.at * sr), m.seconds * sr);
      }
    }

    /**
     * The voice that one starting at `startF` continues, or null: one that plays up to there unfaded, or under the same
     * planned fade (a stop fades every voice at once, so a successor carries the ramp on).
     */
    predecessor(startF: number, fadeAt: number | null): Join | null {
      for (const v of this.voices) {
        if (Math.abs(v.endF - startF) <= JOIN_FRAMES && v.tail !== 'faded' && v.fadeAt === fadeAt) {
          return { frame: v.endF, ramp: v.ramp ?? null };
        }
      }
      const last = this.lastEnd;
      if (fadeAt === null && !last.faded && Math.abs(last.frame - startF) <= JOIN_FRAMES) return last;
      return null;
    }

    fadeVoice(v: Voice, at: number, frames: number): boolean {
      if (v.fadeAt !== null && v.fadeAt + v.fadeF <= at + frames) return true;
      v.fadeAt = at;
      v.fadeF = Math.max(1, frames);
      return true;
    }

    process(_inputs: unknown, outputs: Float32Array[][]): boolean {
      if (!this.alive) return false;
      const out = outputs[0];
      const left = out && out[0];
      if (!left) return true;
      const right = out[1] || null;
      const n0 = scope.currentFrame;
      const fadeF = FADE_S * scope.sampleRate;
      const done: Voice[] = [];
      for (const v of this.voices) {
        if (v.startF >= n0 + left.length) continue;
        for (let k = 0; k < left.length; k++) {
          const n = n0 + k;
          if (n < v.startF) continue;
          const pos = v.pos0 + (n - v.startF) * v.step;
          const i = Math.floor(pos);
          if (i >= v.len) {
            done.push(v);
            break;
          }
          if (v.firstF === null) {
            v.firstF = n;
            // It continues a voice only when that one plays up to here unfaded and it starts on time; then it carries
            // on that one's fade-in too (a piece shorter than the fade would otherwise end it on a step).
            if (v.ramp === undefined) {
              const prev = n - v.startF > JOIN_FRAMES ? null : this.predecessor(v.startF, v.fadeAt);
              v.ramp = prev === null ? [n, n + fadeF] : prev.ramp && prev.ramp[1] > n ? prev.ramp : null;
            }
          }
          let g = v.ramp ? Math.min(1, Math.max(0, (n - v.ramp[0]) / (v.ramp[1] - v.ramp[0]))) : 1;
          const tailFrom = Math.max(v.startF, v.endF - fadeF);
          if (v.tail === 'open' && n >= tailFrom) v.tail = this.successorOf(v) ? 'joined' : 'faded';
          if (v.tail === 'faded' && v.endF > tailFrom) g *= Math.max(0, (v.endF - n) / (v.endF - tailFrom));
          if (v.fadeAt !== null && n >= v.fadeAt) {
            const left1 = 1 - (n - v.fadeAt) / v.fadeF;
            if (left1 <= 0) {
              done.push(v);
              break;
            }
            g *= left1;
          }
          const frac = pos - i;
          const p = v.planes;
          const at = (c: number): number => {
            const plane = p[c] as Float32Array;
            const a = plane[i] as number;
            return frac > 0 && i + 1 < v.len ? a + ((plane[i + 1] as number) - a) * frac : a;
          };
          let l: number;
          let r: number;
          // Web Audio's own down-mix rules (speakers) for quad and 5.1; mono plays on both sides.
          if (p.length === 1) {
            l = at(0);
            r = l;
          } else if (p.length === 4) {
            l = 0.5 * (at(0) + at(2));
            r = 0.5 * (at(1) + at(3));
          } else if (p.length === 6) {
            const c = at(2);
            l = at(0) + SQRT1_2 * (c + at(4));
            r = at(1) + SQRT1_2 * (c + at(5));
          } else {
            l = at(0);
            r = p.length > 1 ? at(1) : l;
          }
          left[k] = (left[k] as number) + l * g;
          if (right) right[k] = (right[k] as number) + r * g;
        }
      }
      if (done.length) {
        this.voices = this.voices.filter((v) => !done.includes(v));
        for (const v of done) {
          if (v.endF >= this.lastEnd.frame) {
            this.lastEnd = { frame: v.endF, faded: v.tail !== 'joined' || v.fadeAt !== null, ramp: v.ramp ?? null };
          }
          this.port.postMessage({ type: 'ended', epoch: this.epoch, id: v.id });
        }
      }
      if (this.acks.length && !this.voices.some((v) => v.epoch !== this.epoch)) this.ackSilent(n0 + left.length);
      return true;
    }

    /** Answers every waiting reset: no voice of an older epoch sounds from `frame` on. */
    ackSilent(frame: number): void {
      const acks = this.acks;
      this.acks = [];
      for (const a of acks) this.port.postMessage({ type: 'reset-ack', seq: a.seq, epoch: a.epoch, frame });
    }

    successorOf(v: Voice): boolean {
      return this.voices.some((u) => u !== v && Math.abs(u.startF - v.endF) <= JOIN_FRAMES);
    }
  }

  // A literal: this body runs as text in the worklet, where PCM_SINK_NAME does not exist.
  scope.registerProcessor('vpe-pcm-sink', PcmSink);
}

/** The processor's module text, for a Blob URL: the webview's CSP allows blob: scripts, and no file must be served. */
export function pcmSinkSource(): string {
  return `(${definePcmSink.toString()})(globalThis);\n`;
}
