# 0005: Strict TypeScript, OOP Boundaries & Headless Session Layer

- **Status:** Signed off by maintainer (2026-11-29)
- **Supersedes:** [0001: Pragmatic JS + scoped `checkJs` and testable seams](0001-js-checkjs-and-testable-seams.md) (plain-JS-only rule)
- **Builds on:** [0004: Webview UI Framework, Overlay Engine & Phased Migration](0004-webview-ui-framework-and-build.md)

## Decision

1. **Migrate to strict TypeScript (complete rewrites where it makes sense):** Move the codebase from plain JS + JSDoc to proper strict TypeScript (`strict: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`, zero `any` on public boundaries), starting with the webview (`media/session/`, `media/ui/`, `media/engine/`) and migrating the extension host (`src/`) in a later phase.
2. **Deep, domain-authentic OOP interfaces (SOTA video-player patterns):** Design deep modules (simple, expressive interfaces hiding real complexity — never shallow wrappers or callback bags) modeled on proven video-player architectures (ExoPlayer/Media3's `Player` + optional capability facets + `DataSource`, mpv's command/observable-property separation, Shaka's host/transport seams). Encapsulate stateful components in small, single-responsibility classes (`private`/`readonly` fields, constructor DI, explicit `dispose()`), with strict discriminated unions for all commands, host messages, and events (no `any` or `{ type: string; [k: string]: any }` escape hatches).
3. **Headless `SessionController` seam (`media/session/`):** Rewrite `media/player-state.js` and the non-DOM orchestration of `media/player-ui.js` into a zero-DOM TypeScript `SessionController` exposing readonly `@preact/signals` view-models, typed `execute(command)` dispatch, and `PlatformCapabilities`. Leave the newly shipped `media/playback/` modules as-is until touched.
4. **Swappable UI & input adapters:** Keep input/gesture recognition (`DesktopInputAdapter` implementing `IInputAdapter`), Preact views (`media/ui/`), and VS Code CSS tokens (`tokens-vscode.css` mapping `--vscode-*` → `--vpe-*`) in the outer view layer so future web or touch UIs can sit on the same core without breaking changes.
5. **Behavioral unit tests over internal-testing unit tests:** As each module is rewritten, **delete poor unit tests that assert on internal helpers, private wiring, or brittle fake-DOM internals**, and replace them with behavioral unit tests exercising the deep public interfaces (observable state/signal transitions, emitted commands, and adapter contracts).
6. **Page platform and composition root:** The page talks to its host's lifecycle through `IPagePlatform` (`media/session/contracts.ts`): capabilities, launch link and folder carry, saved state, shared prefs, folder handoff, tile sizes, ready, and `pageHide`/`hidden` as typed events. VS Code implements it as `VsCodePagePlatform` over `VsCodeWebviewPort`, keeping the wire format to `src/` byte for byte. `media/page/` is the composition root: it builds the port, the platform and the `PageSession`, routes host messages (platform, then session, then view), mounts the view through the `PageViewMount` contract (`media/ui/view-mount.ts`: root element, session, platform, clip surfaces and the mount scope) and disposes view, scope, session, platform, port in that order, so a pending save is flushed. A capability a host lacks is a `false` flag or a `null` port, never a missing method.

## Why

- Makes UI/session logic directly unit-testable in Node in milliseconds through clean public contracts, eliminating fake-DOM drift and reducing Layer 3 reliance.
- Eliminates recurring JS/LLM anti-patterns (mutable closure bags, stringly-typed messages, god-files, internal-coupled tests) before future UX redesigns and new features.
- Keeps the player core compatible with alternative UIs (web desktop, touch/mobile) without prematurely building them.

## Discussed & rejected

- **Wrapping `player-state.js` in JSDoc/TS shims** — preserves the legacy JS/closure structure instead of cleaning up the foundation.
- **Rewriting `media/playback/` factories right away** — just shipped and tested in `0.13.3`; refactor to OOP classes opportunistically when touched rather than churning working code.
- **Migrating `src/` simultaneously in Phase 1** — doubles upfront build/packaging churn; doing webview layers first delivers the UI testability and swappability wins immediately.
- **Keeping legacy internal-coupled unit tests alongside new ones** — creates maintenance drag and locks in private implementation details.
