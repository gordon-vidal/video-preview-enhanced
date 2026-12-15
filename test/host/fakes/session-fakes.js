'use strict';
// Fakes for the headless session's ports (media/session/contracts.ts): an engine that records what it was told and
// a host that records what it was sent. Tests assert on these records and the controller's signals only.

/** @typedef {import('../../../media/session/contracts').ClipInfo} ClipInfo */

/** @param {string} id @param {Partial<ClipInfo>} [o] @returns {ClipInfo} */
function clip(id, o = {}) {
  return {
    id, name: `${id}.mp4`, fps: 25, frames: 250, duration: 10, width: 1920, height: 1080, hasAudio: true,
    codec: 'h264', ...o,
  };
}

class FakeMediaEngine {
  /** @param {{ facets?: boolean }} [o] facets: false = an engine with no optional capabilities (a web build). */
  constructor(o = {}) {
    const on = o.facets !== false;
    /** @type {Map<string, ClipInfo>} */
    this.open = new Map();
    /** @type {{ method: string, args: any[] }[]} */
    this.calls = [];
    this.thumbnails = on ? { request: async () => null } : null;
    this.inspector = on ? { pixelAt: () => null, facts: () => [] } : null;
    this.subtitles = on ? { tracks: () => [], select: () => {} } : null;
    this.transcode = on ? { status: () => null, setResolution: () => {} } : null;
  }

  clips() { return [...this.open.values()]; }
  openClip(c) { this.open.set(c.id, c); this.calls.push({ method: 'openClip', args: [c.id] }); }
  closeClip(id) { this.open.delete(id); this.calls.push({ method: 'closeClip', args: [id] }); }
  showFrame(id, frame) { this.calls.push({ method: 'showFrame', args: [id, frame] }); return Promise.resolve(frame); }
  setPlayback(plan) { this.calls.push({ method: 'setPlayback', args: [plan] }); }
  unlockAudio() { this.calls.push({ method: 'unlockAudio', args: [] }); }
  setAudioRouting(r) { this.calls.push({ method: 'setAudioRouting', args: [r] }); }
  renderTile(surface, id, spec) { this.calls.push({ method: 'renderTile', args: [surface, id, spec] }); }

  /** @param {string} method */
  callsOf(method) { return this.calls.filter((c) => c.method === method).map((c) => c.args); }
  /** @param {string} method */
  last(method) { const all = this.callsOf(method); return all[all.length - 1]; }
  clear() { this.calls.length = 0; }
}

/** The capabilities of the VS Code desktop host. */
const DESKTOP = Object.freeze({
  folderRail: true, nativeFfmpeg: true, liveTranscode: true, fullscreen: true, clipboard: true, maxVideos: 8, hostCommands: true, detailRuler: false,
});
/** A browser-only host: no folder, no native ffmpeg, no transcode. */
const WEB = Object.freeze({
  folderRail: false, nativeFfmpeg: false, liveTranscode: false, fullscreen: false, clipboard: true, maxVideos: 4, hostCommands: false, detailRuler: true,
});

class FakePlatformHost {
  /** @param {Partial<typeof DESKTOP>} [capabilities] @param {Record<string, any>} [stored] */
  constructor(capabilities = DESKTOP, stored = {}) {
    this.capabilities = { ...DESKTOP, ...capabilities };
    this.stored = { ...stored };
    this.storage = {
      read: (k) => this.stored[k],
      write: (k, v) => { this.stored[k] = JSON.parse(JSON.stringify(v)); },
    };
    /** @type {any[]} */
    this.sent = [];
    /** @type {Set<(e: any) => void>} */
    this.listeners = new Set();
  }

  send(command) { this.sent.push(command); }
  subscribe(listener) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  /** Delivers a host event the way the real host does: to every subscriber. */
  emit(event) { for (const l of [...this.listeners]) l(event); }
  dispose() { this.listeners.clear(); }

  /** @param {string} type */
  sentOf(type) { return this.sent.filter((c) => c.type === type); }
  clear() { this.sent.length = 0; }
}

module.exports = { FakeMediaEngine, FakePlatformHost, DESKTOP, WEB, clip };
