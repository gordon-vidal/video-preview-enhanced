# Architecture Decision Records (ADRs)

Short, durable records of key product and architecture decisions.

## Records

- [0001: Pragmatic JS + scoped `checkJs` and testable seams](0001-js-checkjs-and-testable-seams.md)
- [0002: Live transcode (unified local and remote H.264 stream)](0002-live-transcode.md)
- [0003: Compare Spotlight Layout, Grouped Bar Capsule & Direct Gestures](0003-compare-spotlight-and-gestures.md) (draft)
- [0004: Webview UI Framework, Overlay Engine & Phased Migration](0004-webview-ui-framework-and-build.md)
- [0005: Strict TypeScript, OOP Boundaries & Headless Session Layer](0005-typescript-oop-and-headless-session.md)
- [0006: Theater fullscreen mode](0006-theater-fullscreen-mode.md)
- [0007: The player owns playback state](0007-player-owned-playback.md)
- [0008: The engine talks to its host through EngineHost and ByteSource](0008-engine-host-and-byte-source.md)
- [0009: One NoticeCoordinator for the host's notifications](0009-notice-coordinator.md) (draft)

## Rules

- **Keep every ADR super short** — a few tight bullet points, no essays.
- **Exact match to the maintainer:** capture what the maintainer actually decided, not an agent's extrapolation.
- **Maintainer sign-off required:** agents may draft an ADR (`Status: Draft`), but **never** mark it signed off until the maintainer explicitly approves the wording.

## Template (`NNNN-<short-topic>.md`)

```markdown
# NNNN: <Short title>

- **Status:** Draft | Signed off by maintainer (YYYY-MM-DD)

## Decision
- <1–2 concise bullets stating what was decided>

## Why
- <1–2 concise bullets stating the core reason>

## Discussed & rejected
- <Alternative> — <why it was rejected>
```
