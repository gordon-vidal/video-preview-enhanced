# 0010: Svelte 5 UI stack, headless primitives, and browser verifiers

- **Status:** Accepted (2026-12-06)
- **Supersedes:** [0004: Webview UI Framework, Overlay Engine & Phased Migration](0004-webview-ui-framework-and-build.md)

## Decision
- **UI stack:** Build new and rewritten UI on **Svelte 5** (`runes: true`, strict TypeScript), **Bits UI** (headless interactive primitives), **Tailwind CSS v4** bound to semantic `--vpe-*` tokens (`tokens-vscode.css` for VS Code, `tokens-web.css` for Web), and **`lucide-svelte`** for icons, bundled with **Vite**.
- **Owned primitives:** Expose a small, closed set of styled primitives (`IconButton`, `Popover`, `Menu`, `SegmentedControl`, `Switch`, `Slider`) built over Bits UI + `--vpe-*` tokens; feature views compose primitives rather than writing ad-hoc overlays or raw styles.
- **Verifiers:** Gate UI changes on `svelte-check` (types, runes-only, compiler a11y/unused-CSS checks) and **Vitest Browser Mode** (real headless Chromium tests for layout, keyboard navigation, focus return, and theme tokens).
- **Boundaries stay intact:** `src/`, `media/playback/`, `media/platform/`, and `media/session/` remain framework-free; UI binds to `PageSession` and platform capabilities so the same UI runs in VS Code and as a standalone Web UI.

## Why
- **Eliminate error classes by design:** Hand-rolled popovers, menus, and per-feature CSS drift over time—especially across LLM-authored edits. Compiler-enforced runes + a11y checks, battle-tested headless ARIA/positioning (Bits UI), and token-only Tailwind utilities rule out those bug classes structurally.
- **Cheap, deep verification for autonomous agents:** `svelte-check` and real Chromium component tests run in seconds without launching VS Code, letting agents verify behavior, geometry, focus, and themes independently.
- **Native fit for a 60 fps media player:** Svelte 5's fine-grained reactivity updates exact DOM nodes without virtual-DOM re-render choreography or `useEffect` footguns.

## Discussed & rejected
- **Keeping Preact + thin hand-rolled wrappers (ADR 0004):** Keeps the bundle tiny, but hand-rolled overlay/menu/focus behavior and unconstrained CSS drift and create recurring edge-case bugs.
- **React 19 + Base UI / Radix:** Strongest ecosystem and v0 native output, but virtual-DOM re-rendering and `useEffect` / stale-closure footguns are a worse fit for a 60 fps media HUD, and maintainer prefers to avoid React.
- **Vue 3 + Reka UI / shadcn-vue:** Solid alternative with mature tooling, but Svelte 5's compiler-enforced runes, built-in compile-time a11y/unused-CSS checks, and zero-VDOM reactivity leave even less room for errors.
- **HTMX / Web Components (Lit) / Rust-WASM UI:** HTMX requires server-rendered HTML; Shadow DOM fights cascading VS Code theme tokens; WASM UI breaks native theming, accessibility, and fast DOM verification.
