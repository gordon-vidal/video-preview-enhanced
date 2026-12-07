'use strict';

module.exports = {
  forbidden: [
    {
      name: 'playback-core-pure-imports',
      severity: 'error',
      from: { path: '^media/playback/' },
      to: { pathNot: '^media/(?:playback/|(?:autoplay|abloop|player-state)\\.js$)' },
    },
    {
      name: 'session-core-pure-imports',
      comment: 'media/session/ is the headless session (ADR 0005): only its own modules, the wire schemas, the signals '
        + 'core and valibot; no host, UI, decoder, worker or engine code.',
      severity: 'error',
      from: { path: '^media/session/' },
      to: { pathNot: '^(?:media/(?:session|wire)/|node_modules/(?:@preact/signals-core|valibot)/)' },
    },
    {
      name: 'platform-core-pure-imports',
      comment: 'media/platform/ is the host seam of the engine (ADR 0008, proposed): only its own modules and the wire '
        + 'schemas.',
      severity: 'error',
      from: { path: '^media/platform/' },
      to: { pathNot: '^media/(?:platform|wire)/' },
    },
    {
      name: 'engine-core-pure-imports',
      comment: 'media/engine/ is the DOM-free media engine core: only its own modules and the shared teardown helper.',
      severity: 'error',
      from: { path: '^media/engine/' },
      to: { pathNot: '^media/(?:engine/|session/lifetime\.ts$)' },
    },
    {
      name: 'wire-schemas-pure-imports',
      comment: 'media/wire/ is the extension <-> webview wire, one schema per message (valibot): both sides and the wire '
        + 'check read it, so it imports only its own modules and valibot.',
      severity: 'error',
      from: { path: '^media/wire/' },
      to: { pathNot: '^(?:media/wire/|node_modules/valibot/)' },
    },
    {
      name: 'session-core-host-impl-isolated',
      comment: 'The session VsCode*.ts modules are the VS Code implementations of the host and page platform ports '
        + '(ADR 0005); only the barrel and each other wire them. Other session modules talk to the ports (IPlatformHost, '
        + 'IPagePlatform), so a web or touch shell can bring its own adapters.',
      severity: 'error',
      from: { path: '^media/session/', pathNot: '^media/session/(?:VsCode[^/]*|index)\\.ts$' },
      to: { path: '^media/session/VsCode[^/]*\\.ts$' },
    },
    {
      name: 'views-no-vscode-host-impl',
      comment: 'media/ui/ views must run on any shell: no VS Code host implementations (session VsCode*.ts, platform '
        + 'vscode-*.ts, or the session and platform barrels that export them), not even as types. Views get the host '
        + 'through the session and platform interfaces.',
      severity: 'error',
      from: { path: '^media/ui/' },
      to: { path: '^media/(?:session/(?:VsCode[^/]*|index)|platform/(?:vscode-[^/]*|index))\\.ts$' },
    },
    {
      name: 'views-no-composition-root',
      comment: 'media/page/ is the composition root: it builds the port, platform and session and mounts the view '
        + 'through media/ui/view-mount.ts. Views get all of it through PageViewContext, never by importing the root.',
      severity: 'error',
      from: { path: '^media/ui/' },
      to: { path: '^media/page/' },
    },
    {
      name: 'cores-no-composition-root',
      comment: 'The session, platform, playback and engine cores do not know the page that wires them.',
      severity: 'error',
      from: { path: '^media/(?:session|platform|playback|engine)/' },
      to: { path: '^media/page/' },
    },
    {
      name: 'platform-generic-no-vscode-impl',
      comment: 'The generic engine host seam (engine-host, byte-source, block-cache, blob-engine-host, host-thumbnails, '
        + 'timer) must not import the VS Code implementations.',
      severity: 'error',
      from: { path: '^media/platform/(?!vscode-)[^/]*\\.ts$', pathNot: '^media/platform/index\\.ts$' },
      to: { path: '^media/platform/vscode-[^/]*\\.ts$' },
    },
    {
      name: 'session-core-no-core',
      severity: 'error',
      from: { path: '^media/session/' },
      to: { dependencyTypes: ['core'] },
    },
    {
      name: 'strict-ts-tests-public-entry-points',
      comment: 'Strict-TS tests (ui/test, test/engine) reach another subsystem (media/*, src/) only through its public '
        + 'entry point (media/<subsystem>/index.ts), so a refactor inside a subsystem does not break tests that never '
        + 'meant to pin it. from.pathNot is the legacy baseline: value imports that predate this rule; shrink it, never '
        + 'add to it. New tests import the barrel.',
      severity: 'error',
      from: {
        path: '^(?:ui/test|test/engine)/.*\\.tsx?$',
        pathNot: '^ui/test/(?:mount-svelte\\.test|player-bar\\.test|player-hotkeys\\.test|seek-bar\\.test|fixtures/(?:fakeSession|keyRouting))\\.ts$',
      },
      to: { path: '^(?:media|src)/', pathNot: '^media/(?:ui|session|wire|platform|page|playback|engine)/index\\.ts$' },
    },
    {
      name: 'no-circular',
      severity: 'error',
      from: { path: '^(src|media)/' },
      to: { circular: true },
    },
    {
      name: 'no-media-to-host',
      severity: 'error',
      from: { path: '^media/' },
      to: { path: '^src/' },
    },
    {
      name: 'no-player-to-decoder-entrypoints',
      severity: 'error',
      from: { path: '^media/', pathNot: '-worker\\.js$' },
      // The page starts these via workers and receives decoded data through messages.
      to: { path: '^media/(?:[^/]+-worker\\.js$|libav-vpe/)' },
    },
    {
      name: 'webview-ui-isolated',
      comment: 'media/ui/ is bundled for the browser (ADR 0004): no host code and no decoder modules.',
      severity: 'error',
      from: { path: '^media/ui/' },
      to: {
        path: '^(?:src/|media/(?:[^/]+-worker\.js$|engine\.js$|frame-player\.js$|gl-renderer\.js$|compare-compositor\.js$|decoder-[^/]*\.js$|libav-vpe/))',
      },
    },
    {
      name: 'views-session-types-only',
      comment: 'media/ui/ views render the session and report intents: they import session modules as types only, '
        + 'so session policy is never bundled twice. release.ts and lifetime.ts are the shared teardown helpers.',
      severity: 'error',
      from: { path: '^media/ui/' },
      to: { path: '^media/session/', pathNot: '^media/session/(?:release|lifetime)\\.ts$', dependencyTypesNot: ['type-only'] },
    },
    {
      name: 'desktop-input-pure',
      comment: 'media/ui/input/ turns DOM events into sink calls (ADR 0005 item 4): no views, session, signals or host; '
        + 'only its own modules.',
      severity: 'error',
      from: { path: '^media/ui/input/' },
      to: { pathNot: '^media/ui/input/' },
    },
    {
      name: 'stage-view-model-pure',
      comment: 'media/ui/stageView.ts turns what the page knows into what the stage draws: plain data in and out, no DOM, '
        + 'no Preact (Stage.tsx draws it). Type imports aside, it uses only the bar\'s view model helpers.',
      severity: 'error',
      from: { path: '^media/ui/stageView\\.ts$' },
      to: { pathNot: '^media/ui/barView\\.ts$', dependencyTypesNot: ['type-only'] },
    },
    {
      name: 'host-markup-build-only',
      comment: 'media/ui/hostMarkup.tsx renders the bar for the host page at build time (npm run build:ui): only it may '
        + 'use the server renderer, and nothing the webview bundles imports it.',
      severity: 'error',
      from: { pathNot: '^media/ui/hostMarkup\.tsx$' },
      to: { path: '(?:^media/ui/hostMarkup\.tsx$|(^|/)node_modules/preact-render-to-string/)' },
    },
    {
      name: 'webview-ui-no-core',
      comment: 'Node builtins do not exist in the webview.',
      severity: 'error',
      from: { path: '^media/ui/' },
      to: { dependencyTypes: ['core'] },
    },
    {
      name: 'no-media-node-builtins',
      severity: 'error',
      from: { path: '^media/' },
      to: { dependencyTypes: ['core'] },
    },
    {
      name: 'pure-logic-dependencies',
      severity: 'error',
      from: {
        path: '^(src/(decide|comparepick|hwaccel|rangecmd)|media/(abloop|timefmt|picture|membudget|player-state))\\.js$',
      },
      // The only current imports are path manipulation and the pure GPU selection helpers.
      to: { pathNot: '^(?:(?:node:)?path(?:/(?:posix|win32))?|src/hwaccel\\.js)$' },
    },
    // The 3-way UI / State / Engine boundary (AGENTS.md, Rules;
    // docs/adr/0005-typescript-oop-and-headless-session.md). test/host/player_ui_test.js "boundary contract" checks the globals.
    {
      name: 'player-state-imports-nothing',
      comment: 'media/player-state.js is pure state: no DOM, no VS Code, no decoder, no imports at all.',
      severity: 'error',
      from: { path: '^media/player-state\\.js$' },
      to: { path: '.' },
    },
    {
      name: 'player-state-no-core',
      severity: 'error',
      from: { path: '^media/player-state\\.js$' },
      to: { dependencyTypes: ['core'] },
    },
    {
      name: 'player-ui-not-to-host-or-engine',
      comment: 'media/player-ui.js and its tile / input modules reach the decoders and the host only '
        + 'through the adapters.',
      severity: 'error',
      from: { path: '^media/(?:ui-primitives|player-ui(?:-input)?)\\.js$' },
      to: {
        path: '^(?:src/|media/(?:engine|frame-player|gl-renderer|compare-compositor|decoder-[^/]*)\\.js$|media/libav-vpe/)',
      },
    },
    {
      name: 'player-ui-no-core',
      severity: 'error',
      from: { path: '^media/(?:ui-primitives|player-ui(?:-input)?)\\.js$' },
      to: { dependencyTypes: ['core'] },
    },
  ],
  options: {
    // Type-only imports are edges too (dependencyTypes 'type-only'): rules that allow them say so.
    tsPreCompilationDeps: true,
    // Keep imports into installed packages visible to the rules without scanning package contents.
    doNotFollow: '(?:^media/libav-vpe/|(^|/)node_modules/)',
  },
};
