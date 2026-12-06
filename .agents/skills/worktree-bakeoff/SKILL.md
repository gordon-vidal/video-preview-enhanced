---
name: worktree-bakeoff
description: Run 2-3 time-boxed, throwaway architectural spikes in parallel isolated git worktrees via delegate_task and evaluate them against an objective scorecard. Use when an architectural debate hinges on unverified runtime behavior, bundle cost, ergonomics, or performance rather than theory.
metadata:
  internal: true
---

# Worktree Bake-Off (Parallel Throwaway Spikes)

Resolve genuine technical uncertainty by building 2–3 minimal, competing prototypes in isolated worktrees and measuring them side-by-side.

**Rules:**
- Spikes are **throwaway** experiments. Do not merge a messy spike straight to `main`—extract the measured learnings into an ADR and implement cleanly.
- All `.private-context/` paths mean the **root checkout's** folder (find root via parent of `git rev-parse --path-format=absolute --git-common-dir`).

## 1. Define the spike contract

Before spawning any delegate, verify you are launching from a **clean, committed base** (worktree delegates branch from the parent commit and exclude uncommitted edits) and lock down:
1. **The single question** the spike must answer (e.g. *"Does approach A or B keep hover-scrub frame latency <30ms with lower bundle cost?"*).
2. **2–3 competing approaches** (`spike/<topic>-a`, `spike/<topic>-b`, optionally `-c`—never name spikes `feat/` so they are not mistaken for landable branches).
3. **Time/scope box:** Minimal slice only—no polish, no unrelated refactors, no docs updates.
4. **Objective scorecard (3–5 metrics):** Split into delegate-measurable metrics (bundle delta, LOC touched, `npm run verify:fast`, Layer 1–2 tests, friction hit) and coordinator-measured serial metrics (runtime perf benchmarks or Layer 3 `test/vscode/` scenarios).

## 2. Launch parallel worktree delegates

Call `orchestrator_capabilities` once per thread if not already called. Check `<root>/.private-context/t3-workflow.md` if present to fan out across providers cleanly.

Launch one `delegate_task` per spike with `isolation: "worktree"`, `role: "implementation"`, `mode: "async"`:
- Inline the full spike contract and scorecard (git-ignored `.private-context/` files are absent in fresh worktrees).
- Instruct each delegate to keep changes minimal, build and run `npm run verify:fast` + Layer 1–2 tests only (**never** run Layer 3 `test/vscode/` or timing benchmarks inside parallel delegates), and return its build/test metrics, branch/commit SHA, worktree path, and honest assessment of friction hit.
- Do not poll `task_status`; wait for completion wakeups.

## 3. Measure serially & compare side-by-side

Once all delegates finish:
1. Inspect the actual diffs.
2. If the scorecard includes runtime perf benchmarks or Layer 3 (`test/vscode/`) scenarios, the **coordinator** runs them **serially, one spike worktree at a time** so measurements are not noisy and VS Code runs never collide.
3. Save the concise scorecard to `<root>/.private-context/research/YYYY-MM-DD-<topic>-spike.md`:

```markdown
# Spike Bake-Off: <Topic> (YYYY-MM-DD)

## Question & contract
- ...

## Scorecard
| Metric | Spike A (<approach>) | Spike B (<approach>) |
|---|---|---|
| Bundle / LOC delta | ... | ... |
| Measured perf / behavior (serial) | ... | ... |
| Friction / edge cases hit | ... | ... |
| Verification | ... | ... |

## Verdict
- **Winner / hybrid:** ...
- **What surprised us:** ...
- **Recommended next step:** Draft ADR (`adr-writer`) and implement cleanly from `main`.
```

## 4. Clean up disposable spikes

Present the scorecard and clickable link to the maintainer. Because spikes are unmerged by design (so `tools/gc-worktrees.js` skips them), remove the throwaway worktrees and branches explicitly **only after maintainer confirmation**:

```bash
git worktree remove <spike-worktree-path>
git branch -D <spike-branch>
```
