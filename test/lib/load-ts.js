'use strict';
// A strict-TS test module for the plain-Node layers (engine, web): compiled as test/engine/harness.js compiles its fakes.
const fs = require('node:fs');
const vm = require('node:vm');

/** @param {string} sourcefile absolute path of a self-contained .ts module @returns {Record<string, any>} its exports */
function loadTs(sourcefile) {
  const { code } = require('esbuild').transformSync(fs.readFileSync(sourcefile, 'utf8'), {
    sourcefile, loader: 'ts', format: 'cjs', target: 'es2022', sourcemap: 'inline',
  });
  const m = { exports: {} };
  vm.compileFunction(code, ['module', 'exports'], { filename: sourcefile })(m, m.exports);
  return m.exports;
}

module.exports = { loadTs };
