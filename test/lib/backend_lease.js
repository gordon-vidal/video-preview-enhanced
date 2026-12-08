'use strict';

/**
 * Wraps a recording backend ({state, currentTime, suspend, resume, close, setGain, start}) as the lease and sink
 * AudioOutput plays on, so unit tests read every voice and gain write without an AudioContext.
 * A voice's `fadeIn` is its ramp's length (0 when it continues the previous one at full gain).
 */
function backendLease(backend, { renderAhead = 0 } = {}) {
  const listeners = new Set();
  const context = {
    get state() { return backend.state; },
    get currentTime() { return backend.currentTime; },
    sampleRate: backend.sampleRate ?? 48000,
  };
  const lease = {
    context,
    output: { gain: { set value(v) { backend.setGain?.(v); }, get value() { return 0; } } },
    get unlocked() { return backend.unlocked ?? false; },
    resume: () => backend.resume(),
    suspend: () => backend.suspend(),
    onStateChange(cb) { listeners.add(cb); return () => listeners.delete(cb); },
    stateChanged() { for (const cb of [...listeners]) cb(); },
    workletSink: () => Promise.resolve(null),
    release: () => { void backend.close?.(); },
  };
  const sink = {
    kind: 'buffer-source',
    renderAhead,
    declicks: false,
    start: (buf, when, offset, ended, ramp) => backend.start(buf, when, offset, ended,
      ramp && ramp.to > when ? ramp.to - Math.max(ramp.from, when) : 0, ramp),
    reset: () => Promise.resolve({ frame: 0 }),
    release() {},
  };
  return { lease, sink };
}

module.exports = { backendLease };
