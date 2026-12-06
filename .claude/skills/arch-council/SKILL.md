---
name: arch-council
description: Run a multi-model architectural council (isolated parallel proposals, anonymous peer red-teaming, and chairman synthesis preserving dissent) using cross-provider delegates in T3 Code. Use for high-stakes design choices, RFCs, or major refactors where single-model blind spots are costly.
metadata:
  internal: true
---

# Architecture Council (Multi-Model Debate)

Stress-test an important technical or architectural choice across distinct model families without anchoring bias or sycophancy.

**Skip this skill** for routine features or obvious fixes where a single model is faster.

All `.private-context/` paths mean the **root checkout's** folder (find root via parent of `git rev-parse --path-format=absolute --git-common-dir`).

## 1. Resolve the council lineup

Call `orchestrator_capabilities` once per thread before the first `delegate_task`. Resolve models in this order:
1. **User prompt:** Any models, providers, or thinking/effort levels named explicitly by the user.
2. **Local override:** If `<root>/.private-context/t3-workflow.md` contains an `## Architecture council lineup` section, use its configured providers, models, and thinking levels.
3. **Auto-discovery fallback:** Pick 2–3 **distinct model families** available in `orchestrator_capabilities` (e.g. one Codex, one Claude, one Antigravity/Gemini) at `high` or `medium` reasoning/thought effort.

The parent thread acts as **Chairman / Synthesizer** unless the user specifies otherwise.

## 2. Stage 1 — Isolated parallel proposals

Prepare one self-contained brief (inline the problem, constraints, Non-Goals, and a tight summary of any `<root>/.private-context/research/` findings—never make delegates guess).

Launch council members in parallel via `delegate_task` (`isolation: "shared"`, `role: "design"`, `mode: "async"`). None of them sees the others' outputs. Every brief must state:
- **Read-only:** do not edit any files; return the proposal as your reply.
- Recommended architecture and why it fits this repo's constraints.
- Exact boundaries / interfaces affected.
- Main failure modes, migration risks, and what it sacrifices (no "best practice" hand-waving).

Wait for completion wakeups (do not poll `task_status`).

## 3. Stage 2 — Anonymous peer red-teaming

Strip model/provider names from Stage 1 outputs and label them `Proposal A`, `Proposal B`, `Proposal C`.

Default to **one different-provider adversarial pass** to keep token cost sensible; escalate to a full round-robin across all seats only for high-stakes or sharply divided proposals. Launch fresh `delegate_task` run(s) (`isolation: "shared"`, `role: "review"`, `mode: "async"`) stating:
- **Read-only:** do not edit any files; return the critique as your reply.
- **Inversion prompt:** *Assume each proposal fails in production 6 months from now—what broke first?*
- Identify over-engineering, hidden lifecycle/teardown bugs, and unexamined assumptions.
- Rank the proposals and name the strongest element of each.

## 4. Stage 3 — Chairman synthesis (preserve dissent)

Synthesize into `<root>/.private-context/rfcs/YYYY-MM-DD-<topic>.md`:

```markdown
# RFC: <Topic> (YYYY-MM-DD)

## Context & non-goals
- ...

## Consensus
- Points all council members converged on.

## Strongest dissent & unresolved trade-offs
- **Disagreement:** <Topic>
  - **View A:** ...
  - **View B:** ...
  - **What would settle it:** (maintainer preference vs. quick spike)

## Recommended option (and alternatives)
1. **Recommended:** ... (pros, cons, what it sacrifices)
2. **Alternative:** ...

## Next step
- Maintainer decision needed on: ...
- Optional spike candidate (for `worktree-bakeoff`): ...
```

Present a compact summary (and a diagram via `show-me` if it spans >2 layers) with a clickable link to the RFC. Wait for maintainer direction before implementing or drafting an ADR.
