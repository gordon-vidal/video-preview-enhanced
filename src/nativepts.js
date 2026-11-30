'use strict';
// Pictures pass through unchanged; one landing on an already filled slot is dropped, as -fps_mode cfr did.

const STAMP_FD = 4;
const STAMP_FILTER = String.raw`metadata=mode=add:key=vpe:value=1,metadata=mode=print:key=vpe:file=pipe\\:${STAMP_FD}:direct=1`;

class StampParser {
  constructor() { this.rest = ''; }

  push(chunk) {
    const text = this.rest + chunk;
    const lines = text.split('\n');
    this.rest = lines.pop();
    const out = [];
    for (const line of lines) {
      const m = /^frame:\s*(\d+)\s+pts:\s*(-?\d+|N\/A)\s+pts_time:\s*(\S+)/.exec(line);
      if (m) out.push({ n: Number(m[1]), pts: m[2] === 'N/A' ? NaN : Number(m[2]), time: Number(m[3]) });
    }
    return out;
  }
}

// pts_time has only six significant digits: use ticks x time base; pts_time only detects a time base the graph changed.
function stampSeconds(stamp, timeBase) {
  const tb = Array.isArray(timeBase) ? timeBase[0] / timeBase[1] : NaN;
  const t = stamp.pts * tb;
  if (!Number.isFinite(t) || !Number.isFinite(stamp.time)) return NaN;
  return Math.abs(t - stamp.time) <= 1e-5 * Math.max(1, Math.abs(stamp.time)) ? t : NaN;
}

function parseTimeBase(text) {
  const m = /^(\d+)\/(\d+)$/.exec(String(text || ''));
  return m && Number(m[1]) > 0 && Number(m[2]) > 0 ? [Number(m[1]), Number(m[2])] : null;
}

// place(): null = dropped, else {hold}: extra slots the PREVIOUS picture must still be held.
class Resampler {
  constructor(fps) {
    this.fps = fps > 0 ? fps : 30;
    this.first = NaN;
    this.next = 0;
  }

  place(seconds) {
    if (!Number.isFinite(seconds)) { this.next++; return { hold: 0 }; }
    if (!Number.isFinite(this.first)) {
      this.first = seconds;
      this.next = 1;
      return { hold: 0 };
    }
    const slot = Math.floor((seconds - this.first) * this.fps + 0.5 + 1e-6);
    if (slot < this.next) return null;
    const hold = slot - this.next;
    this.next = slot + 1;
    return { hold };
  }
}

const SRC_UNKNOWN = -0x80000000;
function encodeSrc(t, src) {
  if (!Number.isFinite(src)) return SRC_UNKNOWN;
  const d = Math.round((src - t) * 1e6);
  return d > SRC_UNKNOWN && d <= 0x7fffffff ? d : SRC_UNKNOWN;
}
function decodeSrc(t, word) {
  return word === SRC_UNKNOWN ? null : t + word / 1e6;
}

module.exports = { STAMP_FD, STAMP_FILTER, StampParser, stampSeconds, parseTimeBase, Resampler, SRC_UNKNOWN, encodeSrc, decodeSrc };
