'use strict';
// A sample-accurate Web Audio model for indexed PCM: sample k of the decoded stream carries the value k on channel 0
// and 1 on channel 1, so every rendered sample says which input sample it is (ch0 / ch1), at what gain (ch1) and
// whether two sources overlap (ch1 > 1). It follows the rules the audio sinks rely on: currentTime is the render
// position (quantum aligned, rendered `aheadMs` ahead of the page, reported as baseLatency), a start in the past plays
// from the render position at its own offset, AudioParam events are evaluated per sample, and an AudioWorklet's port
// messages reach the processor between quanta (also while the context is suspended).
const vm = require('node:vm');

const SR = 48000;
const Q = 128;

class Param {
  constructor(ctx, v) { this.ctx = ctx; this.events = []; this.def = v; }
  valueAt(time) {
    let v = this.def;
    let vt = 0;
    for (const e of this.events) {
      if (e.time <= time) { v = e.value; vt = e.time; continue; }
      if (e.type === 'ramp') return v + (e.value - v) * ((time - vt) / (e.time - vt));
      break;
    }
    return v;
  }
  get value() { return this.valueAt(this.ctx.currentTime); }
  set value(v) { this.def = v; this.events = []; }
  add(e) { this.events.push(e); this.events.sort((a, b) => a.time - b.time || a.seq - b.seq); }
  setValueAtTime(value, time) { this.add({ type: 'set', value, time, seq: this.ctx.seq++ }); }
  linearRampToValueAtTime(value, time) { this.add({ type: 'ramp', value, time, seq: this.ctx.seq++ }); }
  cancelScheduledValues(time) { this.events = this.events.filter((e) => e.time < time); }
}

/** The AudioWorkletGlobalScope a processor source runs in: its own realm, only the worklet globals. */
function workletScope(model) {
  const scope = {
    console,
    registerProcessor: (name, cls) => { model.processors.set(name, cls); },
    AudioWorkletProcessor: class {
      constructor() { this.port = model.pendingPort; }
    },
  };
  Object.defineProperty(scope, 'currentFrame', { get: () => model.rendered });
  Object.defineProperty(scope, 'currentTime', { get: () => model.rendered / SR });
  Object.defineProperty(scope, 'sampleRate', { get: () => SR });
  return vm.createContext(scope);
}

class AudioModel {
  /**
   * @param {{ aheadMs?: number, worklet?: boolean, addModuleFails?: boolean, seconds?: number }} [o]
   *   worklet false: no audioWorklet (an older engine); addModuleFails: addModule rejects (a CSP that blocks it).
   */
  constructor(o = {}) {
    this.state = 'running';
    this.rendered = 0;
    this.ahead = Math.ceil(((o.aheadMs ?? 10) / 1000) * SR / Q) * Q;
    this.baseLatency = this.ahead / SR;
    this.sampleRate = SR;
    this.seq = 0;
    this.sources = [];
    this.nodes = [];
    const n = SR * (o.seconds ?? 40);
    this.out0 = new Float64Array(n);
    this.out1 = new Float64Array(n);
    this.dom = new Float64Array(n).fill(NaN);
    this.destination = { connect() {}, disconnect() {} };
    this.onstatechange = null;
    this.pendingEnded = [];
    this.toPage = [];
    this.processors = new Map();
    this.blobs = new Map();
    this.pendingPort = null;
    this.closed = false;
    if (o.worklet !== false) {
      this.audioWorklet = {
        addModule: (url) => {
          if (o.addModuleFails) return Promise.reject(new Error('blocked by the content security policy'));
          const src = this.blobs.get(url);
          if (src === undefined) return Promise.reject(new Error(`no module at ${url}`));
          vm.runInContext(src, workletScope(this), { filename: 'pcm-sink-worklet.js' });
          return Promise.resolve();
        },
      };
    }
  }

  get currentTime() { return this.rendered / SR; }

  renderUntilPage(pageMs) {
    const target = Math.floor((pageMs / 1000) * SR / Q) * Q + this.ahead;
    if (this.state !== 'running') { this.deliverToWorklets(); return; }
    while (this.rendered + Q <= target) this.renderQuantum();
  }

  deliverToWorklets() {
    for (const node of this.nodes) node.deliverToProcessor();
  }

  renderQuantum() {
    this.deliverToWorklets();
    const q0 = this.rendered;
    const w0 = new Float64Array(Q);
    const w1 = new Float64Array(Q);
    for (const node of this.nodes) {
      if (!node.connected || !node.processor) continue;
      const outs = [new Float32Array(Q), new Float32Array(Q)];
      node.alive = node.processor.process([], [outs], {}) !== false;
      for (let i = 0; i < Q; i++) {
        const g = node.volume ? node.volume.gain.valueAt((q0 + i) / SR) : 1;
        w0[i] += outs[0][i] * g;
        w1[i] += outs[1][i] * g;
      }
    }
    for (let n = q0; n < q0 + Q; n++) {
      let s0 = w0[n - q0];
      let s1 = w1[n - q0];
      // A worklet's voice reads exactly as its index (one voice; s0 / s1); a buffer source counts with its gain.
      let bestG = s1 > 1e-9 ? s1 : -1;
      let best = s1 > 1e-9 ? Math.round(s0 / s1) : NaN;
      const time = n / SR;
      for (const s of this.sources) {
        if (s.done || n < s.startF || n >= s.stopF) continue;
        const i = s.offF + (n - s.startF);
        if (i >= s.len) continue;
        const g = (s.fader ? s.fader.gain.valueAt(time) : 1) * (s.volume ? s.volume.gain.valueAt(time) : 1);
        s0 += s.p0[i] * g;
        s1 += g;
        if (g > bestG) { bestG = g; best = s.p0[i]; }
      }
      this.out0[n] = s0;
      this.out1[n] = s1;
      this.dom[n] = s1 > 1e-9 ? best : NaN;
    }
    this.rendered += Q;
    for (const s of this.sources) {
      if (!s.done && (this.rendered >= s.stopF || this.rendered >= s.startF + (s.len - s.offF))) {
        s.done = true;
        this.pendingEnded.push(s);
      }
    }
    this.sources = this.sources.filter((s) => !s.done);
  }

  /** The page's turn: 'ended' events and worklet port messages. */
  fireEnded() {
    const ended = this.pendingEnded;
    this.pendingEnded = [];
    for (const s of ended) s.onended?.();
    const msgs = this.toPage;
    this.toPage = [];
    for (const [port, data] of msgs) port.onmessage?.({ data });
  }

  createGain() {
    const ctx = this;
    const node = {
      gain: new Param(this, 1), target: null,
      connect(t) { node.target = t; return t; }, disconnect() { node.target = null; },
    };
    void ctx;
    return node;
  }

  createBuffer(ch, n, rate) {
    const planes = Array.from({ length: ch }, () => new Float32Array(n));
    return {
      numberOfChannels: ch, length: n, sampleRate: rate, duration: n / rate,
      copyToChannel: (p, c) => planes[c].set(p), getChannelData: (c) => planes[c],
    };
  }

  createBufferSource() {
    const ctx = this;
    let fader = null;
    const s = {
      buffer: null, onended: null, done: false,
      connect(g) { fader = g; return g; }, disconnect() {},
      start(when, offset) {
        s.fader = fader;
        // The source's fader feeds the volume node (setGain): both apply.
        s.volume = fader && fader.target && fader.target.gain ? fader.target : null;
        s.p0 = s.buffer.getChannelData(0);
        s.len = s.buffer.length;
        s.startF = Math.max(ctx.rendered, Math.round(when * SR));
        s.offF = Math.round((offset || 0) * SR);
        s.stopF = Infinity;
        ctx.sources.push(s);
      },
      stop(when = 0) { s.stopF = Math.min(s.stopF ?? Infinity, Math.max(ctx.rendered, Math.round(when * SR))); },
    };
    return s;
  }

  /** The AudioWorkletNode constructor bound to this model (install as globalThis.AudioWorkletNode). */
  workletNodeClass() {
    const model = this;
    return class AudioWorkletNode {
      constructor(ctx, name, options = {}) {
        if (ctx !== model) throw new Error('AudioWorkletNode: another context');
        const Proc = model.processors.get(name);
        if (!Proc) throw new Error(`AudioWorkletNode: no processor ${name}`);
        const inbox = [];
        const procPort = { onmessage: null, postMessage: (data) => { model.toPage.push([this.port, data]); } };
        this.port = { onmessage: null, postMessage: (data) => { inbox.push(data); }, close() {} };
        this.inbox = inbox;
        model.pendingPort = procPort;
        this.processor = new Proc(options);
        model.pendingPort = null;
        this.procPort = procPort;
        this.connected = false;
        this.volume = null;
        this.alive = true;
        model.nodes.push(this);
      }
      deliverToProcessor() {
        while (this.inbox.length) this.procPort.onmessage?.({ data: this.inbox.shift() });
      }
      connect(target) { this.connected = true; this.volume = target && target.gain ? target : null; return target; }
      disconnect() { this.connected = false; }
    };
  }

  resume() { this.state = 'running'; this.onstatechange?.(); return Promise.resolve(); }
  suspend() { this.state = 'suspended'; this.onstatechange?.(); return Promise.resolve(); }
  close() { this.state = 'closed'; this.closed = true; this.onstatechange?.(); return Promise.resolve(); }
}

/** Blob / URL.createObjectURL stand-ins that hand a Blob URL's text to the model's addModule. */
function blobUrls(model) {
  let n = 0;
  return {
    Blob: class { constructor(parts) { this.text = parts.join(''); } },
    URL: Object.assign(function URL() {}, {
      createObjectURL: (blob) => { const url = `blob:model/${++n}`; model.blobs.set(url, blob.text); return url; },
      revokeObjectURL: (url) => { model.blobs.delete(url); },
    }),
  };
}

/** Indexed PCM: 2 planes, sample i of this chunk is startIdx + i on channel 0 and 1 on channel 1. */
function indexedPlanes(startIdx, n) {
  const p0 = new Float32Array(n);
  const p1 = new Float32Array(n).fill(1);
  for (let i = 0; i < n; i++) p0[i] = startIdx + i;
  return [p0, p1];
}

/**
 * What was heard: repeated input samples, skips (forward jumps), gaps (silence), dips (attenuated runs), overlaps and
 * hard edges (a gain step > 0.05 between two samples: a click) from the first sound to `endMs`.
 */
function analyse(model, endMs) {
  const N = Math.min(model.rendered, Math.round((endMs / 1000) * SR));
  let first = -1;
  for (let n = 0; n < N; n++) if (model.out1[n] > 1e-9) { first = n; break; }
  const r = {
    firstSoundMs: first >= 0 ? +((first / SR) * 1000).toFixed(1) : null, repeats: [], skips: [], gaps: [], dips: 0,
    hardEdges: [], attenuatedMs: 0, overlapMs: 0, repeatedSamples: 0, repeatedMs: 0, skippedMs: 0, silentMs: 0,
    heard: 0, lastIndex: -1,
  };
  if (first < 0) return r;
  let maxK = 0;
  for (let n = 0; n < N; n++) if (model.dom[n] > maxK) maxK = model.dom[n];
  const seen = new Uint8Array(maxK + 2);
  let prev = NaN;
  let gapStart = -1;
  let inDip = false;
  let prevG = 0;
  for (let n = first; n < N; n++) {
    const g = model.out1[n];
    const k = model.dom[n];
    if (Math.abs(g - prevG) > 0.05 && r.hardEdges.length < 50) {
      r.hardEdges.push({ atMs: +((n / SR) * 1000).toFixed(2), from: +prevG.toFixed(3), to: +g.toFixed(3) });
    }
    prevG = g;
    if (!(g > 1e-9)) {
      if (gapStart < 0) gapStart = n;
      r.silentMs += 1000 / SR;
      continue;
    }
    if (gapStart >= 0) {
      r.gaps.push({ atMs: +((gapStart / SR) * 1000).toFixed(1), ms: +(((n - gapStart) / SR) * 1000).toFixed(1) });
      gapStart = -1;
    }
    r.heard++;
    if (g < 0.999) { r.attenuatedMs += 1000 / SR; if (!inDip) { r.dips++; inDip = true; } } else inDip = false;
    if (g > 1.001) r.overlapMs += 1000 / SR;
    if (Number.isFinite(k) && k >= 0) {
      if (seen[k]) r.repeatedSamples++; else seen[k] = 1;
      if (Number.isFinite(prev)) {
        const d = k - prev;
        if (d <= 0) r.repeats.push({ atMs: +((n / SR) * 1000).toFixed(1), backMs: +(((1 - d) / SR) * 1000).toFixed(2) });
        else if (d > 1) r.skips.push({ atMs: +((n / SR) * 1000).toFixed(1), aheadMs: +(((d - 1) / SR) * 1000).toFixed(2), gain: +g.toFixed(3) });
      }
      prev = k;
      r.lastIndex = k;
    }
  }
  r.skippedMs = +r.skips.reduce((a, s) => a + s.aheadMs, 0).toFixed(1);
  r.repeatedMs = +((r.repeatedSamples / SR) * 1000).toFixed(2);
  for (const key of ['attenuatedMs', 'overlapMs', 'silentMs']) r[key] = +r[key].toFixed(1);
  return r;
}

module.exports = { SR, Q, AudioModel, blobUrls, indexedPlanes, analyse };
