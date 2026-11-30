// The first bundle loaded in a realm registers its copy, later ones use it: signals only meet within one runtime.
import * as bundled from '@preact/signals-core';

const KEY = Symbol.for('vpe.preact-signals-core@1');
const shared = globalThis[KEY] || (globalThis[KEY] = bundled);

export const { signal, computed, effect, batch, untracked, action, createModel, Signal } = shared;
