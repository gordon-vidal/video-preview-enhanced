'use strict';

module.exports = {
  forbidden: [
    {
      name: 'playback-core-pure-imports',
      comment: 'media/playback/ is below the session and the page: it imports only its own modules and the two pure '
        + 'page scripts autoplay.js and abloop.js; the session and the page import its leaves, never the reverse.',
      severity: 'error',
      from: { path: '^media/playback/' },
      to: { pathNot: '^media/(?:playback/|(?:autoplay|abloop)\\.js$)' },
    },
    {
      name: 'session-core-pure-imports',
      comment: 'media/session/ is the headless session (ADR 0005): only its own modules, the wire schemas, the signals '
        + 'core and valibot, and the pure playback leaves (timeline offsets, picture geometry, frame rate, best '
        + 'effort); no host, UI, decoder, worker or engine code.',
      severity: 'error',
      from: { path: '^media/session/' },
      to: { pathNot: '^(?:media/(?:session|wire)/|media/playback/(?:timeline|picture-geometry|frameRate|best-effort)\\.ts$|node_modules/(?:@preact/signals-core|valibot)/)' },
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
      name: 'svelte-views-no-composition-root-or-host',
      comment: 'ui/src/ is the shipping Svelte view layer (ADR 0010): like media/ui/ it gets the session and platform '
        + 'through its ports, never by importing the composition root (media/page/) or extension host code (src/).',
      severity: 'error',
      from: { path: '^ui/src/' },
      to: { path: '^(?:media/page/|src/)' },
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
      name: 'host-platform-no-domain',
      comment: 'src/ts/platform/ is the lowest layer of the host: only Node builtins and its own modules, so no host domain '
        + '(settings, sources, decoders, wire) can leak into it.',
      severity: 'error',
      from: { path: '^src/ts/platform/' },
      to: { pathNot: '^src/ts/platform/', dependencyTypesNot: ['core'] },
    },
    {
      name: 'host-no-direct-vscode',
      comment: 'Only src/ts/extension.ts, src/ts/vscode/ and src/ts/activation/ import the vscode API; every other host module takes what it '
        + 'needs through an interface, so it runs under plain Node.',
      severity: 'error',
      from: { path: '^src/ts/', pathNot: '^src/ts/(?:(?:vscode|activation)/|extension\.ts$)' },
      to: { path: '^(?:vscode$|node_modules/@types/vscode/)' },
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
        path: '^(src/(?:ts/)?(decide|comparepick|hwaccel|rangecmd)|media/(abloop|timefmt|membudget))\\.(js|ts)$',
      },
      // The only current imports are path manipulation and the pure GPU selection helpers.
      to: { pathNot: '^(?:(?:node:)?path(?:/(?:posix|win32))?|src/(?:ts/)?hwaccel\\.(?:js|ts))$' },
    },
    {
      name: 'picture-imports-playback-core-only',
      comment: 'media/picture.js is the page-script face of media/playback/picture-geometry.ts: it reads that geometry '
        + 'only through the playback bundle.',
      severity: 'error',
      from: { path: '^media/picture\\.js$' },
      to: { pathNot: '^media/dist/playback-core\\.js$' },
    },
    // The 3-way UI / State / Engine boundary (AGENTS.md, Rules; docs/adr/0005-typescript-oop-and-headless-session.md).
    {
      name: 'workspace-model-imports-nothing',
      comment: 'media/page/WorkspaceModel.ts is pure state: no DOM, no VS Code, no decoder; its only imports are the pure '
        + 'picture-geometry, frameRate and tile-letter leaves.',
      severity: 'error',
      from: { path: '^media/page/WorkspaceModel\\.ts$' },
      to: { path: '.', pathNot: '^media/(?:playback/(?:picture-geometry|frameRate)|wire/tileKeys)\\.ts$' },
    },
    {
      name: 'playback-shared-leaves',
      comment: 'media/playback/frameRate.ts and best-effort.ts stay import-free because the session, the page and '
        + 'WorkspaceModel import them.',
      severity: 'error',
      from: { path: '^media/playback/(?:frameRate|best-effort)\\.ts$' },
      to: { path: '.' },
    },
    {
      name: 'page-ui-scripts-not-to-host-or-engine',
      comment: 'The page\'s plain-script pointer-input helper (media/player-ui-input.js) reaches the decoders and the host only through the adapters.',
      severity: 'error',
      from: { path: '^media/player-ui-input\\.js$' },
      to: {
        path: '^(?:src/|media/(?:engine|frame-player|gl-renderer|compare-compositor|decoder-[^/]*)\\.js$|media/libav-vpe/)',
      },
    },
    {
      name: 'page-ui-scripts-no-core',
      severity: 'error',
      from: { path: '^media/player-ui-input\\.js$' },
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
