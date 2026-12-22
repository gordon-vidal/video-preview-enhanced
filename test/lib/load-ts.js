'use strict';
// A strict-TS test module for the plain-Node layers (engine, web): compiled as test/engine/harness.js compiles its fakes.
const { createRequire } = require('node:module');
const vm = require('node:vm');

/** @param {string} sourcefile absolute path of a .ts module; its relative imports are bundled @returns {Record<string, any>} its exports */
function loadTs(sourcefile) {
  const { outputFiles: [{ text }] } = require('esbuild').buildSync({
    entryPoints: [sourcefile], bundle: true, write: false, packages: 'external', platform: 'node', format: 'cjs', target: 'es2022',
    sourcemap: 'inline', logLevel: 'error',
  });
  const m = { exports: {} };
  vm.compileFunction(text, ['module', 'exports', 'require'], { filename: sourcefile })(m, m.exports, createRequire(sourcefile));
  return m.exports;
}

module.exports = { loadTs };
