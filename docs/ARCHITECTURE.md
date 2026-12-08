# Architecture

High-level design of Video Preview Enhanced. Decisions live in [docs/adr/](adr/README.md), product truth in
[PRODUCT.md](PRODUCT.md), and testing strategy in [TESTING.md](TESTING.md). For a live map of folders and
commands, run `npm run where`.

## System shape

Two isolated runtimes communicate strictly through a shared, schema-validated message wire. Neither runtime
imports the other; domain logic stays independent of VS Code and the DOM so it can be tested headless and
reused across targets.

```mermaid
flowchart LR
  subgraph Host["Extension Host (Node)"]
    COMP["Composition & VS Code Adapters"]
    VIEW["Viewer & Session Orchestration"]
    MEDIA["Native Decode, Transcode & Sources"]
    COMP --> VIEW --> MEDIA
  end

  WIRE["Typed Wire Contracts<br/>(shared runtime schemas)"]

  subgraph Page["Player Runtime (Browser / Webview)"]
    SESS["Headless Session State"]
    UI["Svelte 5 UI Views"]
    ENG["Decode Engine<br/>(WebCodecs + LGPL libav WASM)"]
    SESS <--> UI
    SESS <--> ENG
  end

  Host <-- "postMessage" --> WIRE
  WIRE <--> Page
```

## Core principles

- **Strict runtime boundaries:** VS Code API calls are isolated to the host adapter boundary; webview code
  never imports Node or `vscode`; shared wire contracts have no platform dependencies.
- **Headless domain cores:** Session state, decoder orchestration, and media logic depend on narrow ports
  (clock, process host, panel/platform adapters) so they run deterministically without a DOM or editor.
- **Cheapest correct decoder:** Each file picks between WebCodecs, bundled LGPL WebAssembly (`libav.js`),
  or an optional user-installed `ffmpeg` (local, WSL, or Remote-SSH). See [formats.md](formats.md) and
  [ffmpeg.md](ffmpeg.md).
- **Zero-telemetry privacy boundary:** The extension makes no network requests of its own and sends no
  telemetry; user-initiated URL playback is the only outbound traffic. See
  [privacy-and-security.md](privacy-and-security.md).

## Automated enforcement

Architectural rules are enforced automatically rather than by convention — `npm run verify:fast` checks
strict TypeScript projects, lint rules, dependency boundaries, wire-schema coverage, bundle freshness, dead
code, and personal-data hygiene. Multi-layer verification (unit/property tests, headless Chromium twin, and
targeted real VS Code scenarios) is documented in [TESTING.md](TESTING.md) and [FACTORY.md](FACTORY.md).
