// @ts-check
'use strict';

(function () {
  // checkJs: start
  const globals = /** @type {typeof globalThis & {
    VpePlayback: typeof import('./playback/index'),
    VpeFramePlayer?: Pick<typeof import('./playback/index'), 'createFramePlayer'>
  }} */ (globalThis);
  const { createFramePlayer } = typeof module === 'object' && module.exports
    ? require('./dist/playback-core')
    : globals.VpePlayback;
  const api = { createFramePlayer };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else globals.VpeFramePlayer = api;
  // checkJs: end
})();
