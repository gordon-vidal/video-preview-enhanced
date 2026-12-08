'use strict';
// Preload (node --require) for tools that look for `svelte` (dependency-cruiser's .svelte transpiler): resolve it
// from ui/, where the Svelte UI package installs it, so the root package needs no copy of its own.
const path = require('node:path');
const { registerHooks } = require('node:module');
const { pathToFileURL } = require('node:url');

const UI = path.join(__dirname, '..', 'ui');
let resolving = false;

registerHooks({
  resolve(specifier, context, next) {
    if (resolving || !/^svelte(?:\/|$)/.test(specifier)) return next(specifier, context);
    // require() ignores a changed parentURL: resolve it from ui/ directly (require.resolve re-enters this hook).
    if ((context.conditions || []).includes('require')) {
      resolving = true;
      try {
        return { url: pathToFileURL(require.resolve(specifier, { paths: [UI] })).href, shortCircuit: true };
      } finally { resolving = false; }
    }
    return next(specifier, { ...context, parentURL: pathToFileURL(path.join(UI, 'package.json')).href });
  },
});
