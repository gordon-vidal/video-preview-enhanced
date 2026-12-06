---
name: adr-writer
description: Draft a concise, repo-compliant Architecture Decision Record in docs/adr/ following docs/adr/README.md. Use after an architectural choice is settled (from research, a council RFC, a spike, or maintainer discussion) so future sessions respect the decision and its trade-offs.
metadata:
  internal: true
---

# ADR Writer

Distill a settled architectural choice into a short, durable record in `docs/adr/`.

## 1. Apply the YAGNI gate

**Do not** write an ADR for routine bug fixes, minor refactors, dependency bumps, or hypothetical future flexibility. Write one only when there is a real forcing function (stack/boundary choice, public contract, recurring failure class, or trade-off future agents would otherwise re-litigate).

## 2. Check existing ADRs and conventions

1. Read `docs/adr/README.md` and list `docs/adr/` to find the next sequential number (`NNNN`) and check whether this supersedes an earlier ADR.
2. **Never hand-maintain an ADR list** in `docs/adr/README.md` or `AGENTS.md` (anti-drift rule).

## 3. Draft the ADR (`Status: Draft` only)

Create `docs/adr/NNNN-<short-topic>.md` using the template in `docs/adr/README.md` **verbatim** (do not invent extra sections or drift from the README format).

- **Where to write:** Write the draft on a `feat/<topic>` worktree branch, or commit docs-only to `main` once signed off—do not leave uncommitted drafts sitting on `main`. Re-check the next `NNNN` number against `main` before committing.

## 4. Enforce quality rules

- **Super short:** Tight bullets matching `docs/adr/README.md`, no essays.
- **Everything is a trade-off:** Never justify a choice with vague "best practice" claims—state what is gained *and* what is accepted/sacrificed.
- **Exact match to maintainer intent:** Capture what the maintainer actually decided, not agent extrapolation.
- **No private leakage:** Never reference `.private-context/` paths, personal info, or internal codenames in `docs/adr/`.
- **Never self-approve:** Leave `- **Status:** Draft` until the maintainer explicitly approves the wording; only then update it to `Signed off by maintainer (YYYY-MM-DD)`.

Quote the drafted ADR inline and link the file path so the maintainer can sign off in one reply.
