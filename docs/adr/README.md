# Architecture Decision Records (ADRs)

Short, durable records of key product and architecture decisions.

## Records

- [0006: Theater fullscreen mode](0006-theater-fullscreen-mode.md)

## Rules

- **Keep every ADR super short** — a few tight bullet points, no essays.
- **Exact match to the maintainer:** capture what the maintainer actually decided, not an agent's extrapolation.
- **Maintainer sign-off required:** agents may draft an ADR (`Status: Draft`), but **never** mark it signed off until the maintainer explicitly approves the wording.
- **Show the whole text when asking for sign-off:** paste the complete ADR file verbatim in chat (a fenced block) with a
  clickable link to the file, and say what changes on sign-off. A summary, a paraphrase or a diff is not reviewable.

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

## Index

- [0007: The player owns playback state](0007-player-owned-playback.md)
- [0008: The engine talks to its host through EngineHost and ByteSource](0008-engine-host-and-byte-source.md) (proposed)
