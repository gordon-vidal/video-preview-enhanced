---
name: orchestrate
description: Coordinate multi-agent, cross-provider work in T3 Code using isolated worktrees, a shared coordination board, and independent cross-provider reviews. Use for multi-slice features, refactors spanning >2 layers, or whenever parallel implementation and review across different models beats a single linear session.
metadata:
  internal: true
---

# Orchestrate — Cross-Provider Swarm Pattern

A harness-agnostic coordinator playbook for T3 Code (works from Antigravity, Claude Code, or Codex). Uses `delegate_task` with isolated worktrees so different providers can implement, test, and review in parallel without colliding.

**Skip this skill** for small or tightly coupled edits where a single agent in one worktree is faster.

## 1. Check routing & capabilities

1. Call `orchestrator_capabilities` once per thread before the first `delegate_task`.
2. If `.private-context/t3-workflow.md` exists locally, read it for model-routing, effort, and quota-pacing preferences. Otherwise pick the strongest available models per role and prefer fanning out **across** providers rather than stacking parallel delegates on one provider.

## 2. Lock boundaries before fanning out

1. Split the goal into **disjoint slices** (explicit file ownership per worker so merges stay clean).
2. Write down the shared interface contracts (types, `postMessage` shapes, CSS tokens, or invariants) before spawning implementers. For >2 files or a new UI surface, follow the `show-me` skill first.
3. For multi-wave tasks (>2 delegates), keep a lightweight coordination board in `.private-context/swarm-<topic>.md` (git-ignored):
   - **Goal & non-goals**
   - **Interface contracts** (exact paths and signatures)
   - **Slice table** (`slice | owner/provider | branch/worktree | status | findings`)
   - Point every delegate to this file (read-only) so workers share one ground truth.

## 3. Delegate cleanly

- **Editing workers:** use `delegate_task` with `isolation: "worktree"` and `mode: "async"`. Never create a child's worktree in the shell or ask the child to check out branches.
- **Read-only research / review:** `isolation: "shared"` is fine when no edits are made.
- **Self-contained brief:** every `task` prompt must state:
  1. Goal and exact **owned files** (and files it must not touch).
  2. Relevant interface contracts or pointers to `.private-context/swarm-<topic>.md`.
  3. Exact verification command (e.g. `npm run verify:fast` + targeted `node test/run.js unit --grep <name>`).
  4. Expected return format (summary of edits, commit SHA / branch, test results, open risks).
- **No polling:** after launching async delegates, never poll `task_status` or sleep in a loop—wait for completion wakeups. Cancel unneeded delegates with `task_cancel`.

## 4. Independent cross-provider review

- Review significant slices with a **different provider/model** than the implementer (`role: "review"`), giving the reviewer the branch/commit range, goal, and any deliberate trade-offs.
- **Fix small review findings directly** in the coordinator instead of spawning another delegate. Only launch a fresh `delegate_task` for substantial rework or a full re-check.

## 5. Repo parallelism & integration rules

- **Parallel safe:** `npm run verify:fast` and Layer 1–2 tests (`node test/run.js unit engine`) can run concurrently in separate worktrees.
- **Serial only:** Layer 3 (`test/vscode/`) must never run in two worktrees at once. Run targeted Layer 3 scenarios once in the coordinator after integrating slices.
- **Status reporting:** whenever >1 delegate is in flight, end user updates with a compact status line per slice (`Done` / `Running` / `Queued`).
- **Landing:** follow `AGENTS.md` landing rules (verify integrated branch with `npm run verify:fast` + required tests; wait for maintainer approval before merging features/refactors/UI changes to `main`).
