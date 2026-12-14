import type * as Signals from '@preact/signals-core';

// The page bundles share one signals runtime (tools/signals-shared.mjs); vpe-ui.js bundles its own. A second
// module URL gives the tests that second runtime, so a UI computed() over page signals goes stale here as it does
// in the webview.
const url = new URL('../../node_modules/@preact/signals-core/dist/signals-core.module.js', import.meta.url);
url.search = 'page-bundle';
const page = (await import(/* @vite-ignore */ url.href)) as typeof Signals;

/** A signal owned by the page's runtime, not the one the UI package imports. */
export const pageSignal: typeof Signals.signal = page.signal;
