---
name: deep-arch
description: End-to-end architectural research and decision workflow that composes prior-art-research, arch-council, optional worktree-bakeoff, and adr-writer with human checkpoints between stages. Use for major architectural changes, new subsystems, or high-stakes technical trade-offs.
metadata:
  internal: true
---

# Deep Architecture Workflow (Meta-Skill)

Orchestrate deep research, multi-model debate, optional throwaway spikes, and durable ADR capture for high-stakes technical decisions—without burning context or running ahead of the maintainer.

**Skip this skill** for small/localized tasks; invoke one of the atomic skills solo when you only need a single stage.

## Pipeline & Artifacts

All `.private-context/` paths below refer to the **root checkout's** folder (find root via parent of `git rev-parse --path-format=absolute --git-common-dir`), so artifacts persist across worktrees.

```text
0. Constraint Lock  ──►  1. prior-art-research        ──►  2. arch-council          ──►  3. worktree-bakeoff (opt.)         ──►  4. adr-writer
                         <root>/.private-context/          <root>/.private-context/      <root>/.private-context/               docs/adr/NNNN-*.md
                         research/                         rfcs/                         research/*-spike.md
```

**Hard rule:** Pause for maintainer sign-off at every stage boundary. Never auto-advance through all stages in one turn.

## Stage 0 — Constraint Lock

Before researching or debating, check whether constraints are already clear (e.g. from a prior constraints discussion or an existing note in `<root>/.private-context/`). If not, ask at most 3–5 sharp questions to pin down:
- Target outcome & explicit **Non-Goals**.
- Hard constraints (platform/VS Code limits, bundle/perf budget, licensing, migration cost).
- What existing `docs/adr/` records or boundaries are in play vs. open to change.

## Stage 1 — Prior-Art Research (`prior-art-research`)

Follow the `prior-art-research` skill to study this repo's baseline plus 2–3 reference repos/sources against a shared rubric.
- **Checkpoint:** Share the summary + link to `<root>/.private-context/research/YYYY-MM-DD-<topic>.md`. Ask if the evidence looks complete or if another angle needs digging before convening the council.

## Stage 2 — Multi-Model Debate (`arch-council`)

Follow the `arch-council` skill using the Stage 1 research note as shared input.
- **Checkpoint:** Share the RFC summary (`<root>/.private-context/rfcs/YYYY-MM-DD-<topic>.md`), highlighting **Strongest Dissent** and open trade-offs. Ask the maintainer:
  - Ready to decide now? → Skip to Stage 4.
  - Still uncertain on a runtime/ergonomic question? → Proceed to Stage 3.

## Stage 3 — Throwaway Spike Bake-Off (`worktree-bakeoff`, optional)

Only run when Stage 2 leaves a concrete empirical question that prose cannot settle. Follow `worktree-bakeoff` to prototype the top 2–3 contenders in isolated worktrees and compare objective metrics.
- **Checkpoint:** Share the scorecard (`<root>/.private-context/research/YYYY-MM-DD-<topic>-spike.md`), confirm winner/hybrid, and clean up throwaway worktrees after maintainer sign-off.

## Stage 4 — Lock Decision & Handoff (`adr-writer`)

Follow `adr-writer` to draft `docs/adr/NNNN-<short-topic>.md` (`Status: Draft`) and quote it inline for maintainer sign-off.

Once signed off, hand off a crisp **implementation brief** (goal, ADR link, touched layers, acceptance checks) meant for a **fresh implementation thread** (or `orchestrate` if the implementation spans multiple slices) so coding starts with a clean context window.

## Resuming mid-pipeline

If `<root>/.private-context/research/` or `<root>/.private-context/rfcs/` already has artifacts for the current topic, read them first and resume from the next incomplete stage instead of redoing earlier work.
