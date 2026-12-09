// @ts-check
'use strict';

// checkJs: start
(function (root) {
  const fmtSize = (/** @type {number} */ b) => (b > 1e9 ? `${(b / 1e9).toFixed(2)} GB` : `${(b / 1e6).toFixed(1)} MB`);
  const frameText = (/** @type {number} */ f, /** @type {number} */ n) => `#${f + 1}/${n || '?'}`;

  const api = { fmtSize, frameText };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else /** @type {any} */ (root).VpeTime = api;
}(typeof self !== 'undefined' ? self : this));
// checkJs: end
