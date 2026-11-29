// Bundled in place of @preact/signals-core (tools/build-core.js signalsSharedPlugin). Every bundle carries the real
// code so it works alone, but the first one loaded in a realm registers its copy and later bundles use that one:
// signals and effects only see each other within one runtime (its evaluation context and batch are module state).
import * as bundled from '@preact/signals-core';

const KEY = Symbol.for('vpe.preact-signals-core@1');
const shared = globalThis[KEY] || (globalThis[KEY] = bundled);

export const { signal, computed, effect, batch, untracked, action, createModel, Signal } = shared;
