// @ts-check
'use strict';

(function (root) {
  // checkJs: start
  const MODES = /** @type {const} */ (['off', 'next', 'loop']);
  const LABEL = { off: 'Off', next: 'Play next in folder', loop: 'Loop' };
  /** Shorter runs (media s since the last play or seek) are a seek to the end, not playback reaching it. */
  const MIN_RUN = 0.25;

  /** @param {any} m @returns {'off'|'next'|'loop'} */
  const parse = (m) => (MODES.includes(m) ? m : 'off');
  /** @param {any} m */
  const label = (m) => LABEL[parse(m)];
  /** @param {any} m */
  const toggleLoop = (m) => (parse(m) === 'loop' ? 'off' : 'loop');
  const engineLoops = (/** @type {any} */ m, /** @type {boolean} */ abSet) => parse(m) === 'loop' && !abSet;

  /**
   * @param {{ mode: any, a: number|null, b: number|null, natural: boolean, hidden?: boolean, rate?: number, file?: boolean }} s
   * @returns {{ action: 'ab', to: number } | { action: 'next' | 'stop' }}
   */
  function atEnd(s) {
    if (s.a !== null && s.a !== undefined) return { action: 'ab', to: s.a };
    if (s.b !== null && s.b !== undefined) return { action: 'ab', to: 0 };
    if (parse(s.mode) === 'next' && s.natural && !s.hidden && (s.rate === undefined || s.rate > 0) && s.file !== false) return { action: 'next' };
    return { action: 'stop' };
  }

  const natural = (/** @type {{ playing: boolean, ran: number, hidden?: boolean }} */ s) => !!s.playing && !s.hidden && s.ran >= MIN_RUN;

  // checkJs: end
  const api = { MODES, LABEL, MIN_RUN, parse, label, toggleLoop, engineLoops, atEnd, natural };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else /** @type {any} */ (root).VpeAutoplay = api;
}(typeof self !== 'undefined' ? self : this));
