---
name: ui-mockup
description: Build, update, and preview realistic interactive UI mockups in the Svelte 5 workbench (real components, real CSS, fake engine and host). Use whenever proposing, changing, or reviewing player or Compare UI/UX.
metadata:
  internal: true
---

# Realistic UI Mockups in the Svelte Workbench

Never hand-craft throwaway HTML/CSS for UI proposals. The player UI is a Svelte 5 package ([ADR 0010](../../../docs/adr/0010-svelte-ui-stack-and-verifiers.md)); the workbench mounts the same components and CSS as production on deterministic fakes:

1. **Components (`ui/src/features/`, `ui/src/primitives/`)**: the player bar, stage, panels, Folder Rail, notices. Shared plumbing (signals, host/engine ports, input routing, keys) is in `ui/src/lib/`.
2. **Real styles (`media/player.css`, `media/compare.css`, `ui/src/styles/`)**: tokens, spacing and responsive rules never drift from production.
3. **Workbench (`ui/src/workbench/`)**: `Workbench.svelte` plus `demo.ts` (a scenario per UI state) and `demoInspect.ts`. It draws only the simulated VS Code chrome and a scenario selector.
4. **Fakes (`tools/mockup/fake-engine.js`, `fake-host.js`, `fake-platform.js`)**: canvas frames instead of decoders, a fake folder tree and host protocol.
5. **Harness (`tools/mockup/render-svelte.js`)**: builds the workbench with Vite into one self-contained HTML file for `html_preview` / `html_render`.

Page-level wiring (boot, host messages, layout in the real page) is proven separately in the webview digital twin (`test/twin/`, `node test/run.js twin`); see [docs/FACTORY.md](../../../docs/FACTORY.md).

## Workflow for any UI/UX task

1. Change the component in `ui/src/` (state in `ui/src/lib/`, never in the harness); add or update a Vitest test in `ui/test/`.
2. Add or update a scenario in `ui/src/workbench/demo.ts` (extend the fakes when the UI needs a new host answer).
3. Run the UI tests:
   ```bash
   npm --prefix ui test
   ```
4. Generate and preview inline in T3 Code:
   ```bash
   node tools/mockup/render-svelte.js --scenario spotlight --out .tmp/mockup.html
   ```
   Then call `html_preview` → `html_render` with the generated HTML so the maintainer can interact with the real components before any host or decoder wiring is touched. Delete the `.tmp/` file before committing. Needs `npm --prefix ui ci` once.
5. Prove the page wiring with `node test/run.js twin` when messages, layout or boot change.

## Flags

```bash
node tools/mockup/render-svelte.js --scenario <id> --theme dark --out path/to/out.html
```

Scenario ids are the `ScenarioId` type in `ui/src/workbench/demo.ts`.

## Rules

- Follow [docs/DESIGN.md](../../../docs/DESIGN.md): cards use the shared tokens (background, blur, radius, shadow), messages are a toast or a notice.
- Keep `ui/` free of VS Code and decoder code: everything outside the page goes through the host and engine ports in `ui/src/lib/`.
- When changing bar buttons, tile overlays or Compare layouts, change the workbench scenario in the same change so the mockup stays a truthful, living prototype.
- UI sources are `autoVisual` in `policy/autonomy.json`; do not restyle the player unasked.
