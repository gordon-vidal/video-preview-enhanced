---
name: harness-dream
description: Run a model-agnostic consolidation pass over recent agent friction, local transcripts (Claude Code, Codex, Antigravity), and harness files to prune bloat and promote recurring learnings. Use weekly, after a milestone, or when asked to dream, consolidate learnings, or audit agent instructions.
metadata:
  internal: true
---

# Harness Dream — Model-Agnostic Consolidation

Periodic maintenance pass that turns observed friction into lean, general harness improvements without mid-task rule sprawl. Works identically across Claude Code, Codex, and Antigravity using only local files.

## 1. Orient & Lint

1. Measure the always-loaded budget: `AGENTS.md` line count (hard cap: **100 lines**) and skill count under `.agents/skills/`.
2. Run the off-the-shelf skill spec validator:
   ```powershell
   npx --yes -p @skillland/validator skillland check .agents/skills skills
   ```
3. Flag any errors, BOMs, broken paths, or stale references before looking at new learnings.

## 2. Gather Signal (All Providers + Inbox)

1. Read `.private-context/harness-inbox.md` (unprocessed friction notes captured mid-task).
2. Scan recent local transcripts across all active providers (last 7–14 days, read-only):
   - Claude Code: `~/.claude/projects/*video-preview*/*.jsonl`
   - Codex: `~/.codex/sessions/**/*.jsonl` (filtered to this repo `cwd`)
   - Antigravity: T3 brain `transcript.jsonl` files
   - If installed locally, prefer `agento11y`, `ccgauge`, or `agent-traces` over ad-hoc parsing.
3. Extract only **recurring patterns** (seen at least twice, or a clear hook/tool bug):
   - Repeated user corrections or undo requests
   - False-positive hook blocks or recurring command errors
   - Marathon sessions (more than 100 tool calls) and their top time/turn sinks (e.g. inline script churn, repeated full test runs)
   - Zombie or misfiring skills

## 3. Consolidate & Route (Lowest-Cost Layer Wins)

For each earned pattern, pick the lowest-cost durable fix—never dump everything into `AGENTS.md`:

| Pattern type | Destination |
|---|---|
| Deterministic rule (style, imports, guard, dead link, BOM) | Linter, `tools/verify-fast.js`, or hook — **delete any prose rule it replaces** |
| Multi-step workflow or domain checklist | `.agents/skills/<name>/SKILL.md` |
| Cross-project preference (all repos) | Global rules (`~/.claude/CLAUDE.md` + `~/.codex/AGENTS.md`) |
| Universal, non-derivable repo invariant | `AGENTS.md` — written as a general principle, never tied to one file or ADR |

## 4. Prune, Sync & Propose

1. Enforce the **100-line budget** on `AGENTS.md`: delete stale, redundant, or code-enforced lines before adding new ones.
2. Run `node tools/sync-skills.js` and `npm run verify:fast` in a fresh worktree.
3. Move processed lines in `.private-context/harness-inbox.md` under `## Processed (YYYY-MM-DD)`.
4. Present a concise report + diff for maintainer approval — never auto-merge instruction changes.

## Example Output

```text
Dream summary (2026-12-06):
- Promoted to code: fixed block-visible-launch.js heredoc false positives (5 blocked calls in logs).
- Fixed skill lint: stripped BOM from run-tests, removed angle brackets in orchestrate/show-me.
- Pruned AGENTS.md: removed duplicate Skills table (-12 lines; now 86/100 lines).
- Deferred (1 occurrence only): left in harness-inbox.md for next cycle.
```
