# Architecture Decision Records (ADRs)

Short, durable records of key product and architecture decisions.

ADRs are the numbered files in this folder (`NNNN-<short-topic>.md`). Each file's **Status** line says where it
stands (vocabulary below). When two records disagree, the higher number wins.

## Status vocabulary

| Status | Meaning |
|---|---|
| `Proposed` | Drafted, not yet approved by the maintainer. |
| `Accepted (YYYY-MM-DD)` | Approved by the maintainer on that date (a date-less `Accepted` predates dates). |
| `Superseded by [ADR NNNN](NNNN-<topic>.md)` | Replaced; keep the file, add `(<scope>)` when only part of it was replaced. The newer record carries a `Supersedes:` line. |
| `Deprecated` | No longer applies and nothing replaces it. |

Progress notes, phase checklists and "done so far" lists do not belong in an ADR; track them outside it.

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
- **Maintainer sign-off required:** agents may draft an ADR (`Status: Proposed`), but **never** mark it `Accepted` until the maintainer explicitly approves the wording.

## Template (`NNNN-<short-topic>.md`)

```markdown
# NNNN: <Short title>

- **Status:** Proposed | Accepted (YYYY-MM-DD) | Superseded by [ADR NNNN](NNNN-<topic>.md) | Deprecated

## Decision
- <1–2 concise bullets stating what was decided>

## Why
- <1–2 concise bullets stating the core reason>

## Discussed & rejected
- <Alternative> — <why it was rejected>
```
