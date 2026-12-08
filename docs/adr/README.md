# Architecture Decision Records (ADRs)

Short, durable records of key product and architecture decisions.

ADRs are the numbered files in this folder (`NNNN-<short-topic>.md`). Each file's **Status** line says whether
it is a draft or signed off. When two records disagree, the higher number wins.

## When to write one

Only when there is a real forcing function: a stack or boundary choice, a public contract, a recurring failure class,
or a trade-off future contributors would otherwise re-litigate. Not for routine bug fixes, minor refactors,
dependency bumps or hypothetical future flexibility.

## Rules

- **Keep every ADR super short** — a few tight bullet points, no essays.
- **Everything is a trade-off:** state what is gained *and* what is accepted; never justify a choice with "best practice" alone.
- **Next number and supersedes:** take the next free `NNNN` (re-check against `main` before committing) and say which earlier ADR it supersedes, if any.
- **Never hand-maintain an ADR list** here or in `AGENTS.md`; this folder is the list.
- **Use the template below verbatim**; no extra sections.
- **No private leakage:** no private notes, personal data or internal codenames.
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
