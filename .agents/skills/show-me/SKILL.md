---
name: show-me
description: Explain architectures, data flows, state transitions, or proposed changes visually using concise diagrams and focused HTML artifacts instead of walls of text. Use when explaining how a subsystem works, when a `scope-contract` needs its diagram, or when the user asks to visualize something.
metadata:
  internal: true
---

# Show Me — Visual Architecture Diagrams

Replace long prose explanations with a scannable visual artifact plus 3–5 short bullets. Humans spot structural smells (duplicated helpers, broken boundaries, extra state stores) in seconds on a diagram and miss them in long diffs.

## 1. Pick the right visual format

| Context | Output |
|---|---|
| **Chat** (architecture, data flow, state machine, the `scope-contract` diagram) | Mermaid in markdown. When it needs more, one self-contained HTML file outside the repo (no external assets, fluid width, light and dark themes); give its path, never open it. |
| **Interactive UI / UX proposal** (player bar, panels, overlays, Compare) | Use the **`ui-mockup`** skill (`node tools/mockup/render-svelte.js`) so the preview is the real Svelte 5 workbench (`ui/src/workbench/`) with the real CSS — never hand-craft fake player UI HTML. |
| **Repo docs** (`docs/adr/`, PR descriptions) | Standard Mermaid (`flowchart LR/TD`, `sequenceDiagram`, `stateDiagram-v2`). |
| **Quick structural check** (dependency graph of real imports) | `node --require ./tools/svelte-from-ui.cjs node_modules/dependency-cruiser/bin/dependency-cruiser.mjs --config config/dependency-cruiser.cjs --output-type mermaid <dirs>`. Keep the `--require` preload: without it every import made from a `.svelte` file drops out of the graph. |

## 2. Anchor diagrams to this repo's layers

Keep labels consistent across sessions so diagrams are immediately comparable:

```text
Extension Host (src/)
   ↕  typed postMessage (media/unified-contracts.d.ts)
Webview Page (media/page/ composition root, media/session/ session core)
   ↕  signals & host/engine ports (ui/src/lib/)
Svelte 5 UI (ui/src/features/, ui/src/primitives/, media/*.css)
   ↕  adapters (EngineAdapter / HostAdapter / IPagePlatform)
Decoders (WebCodecs / WASM / Native FFmpeg)  OR  fakes (tools/mockup/fake-*.js, test/twin/)
```

## 3. Keep it tight

- A diagram of a proposed change marks **new**, **modified** and **untouched** nodes. The pre-code brief it belongs to
  (fence, out-of-scope list, Reuses vs. Introduces) is the `scope-contract` skill, not this one.
- One diagram per concept; split if it exceeds ~12 nodes.
- Never repeat in prose what the diagram already shows — use text only for open decisions, trade-offs, and file links.
