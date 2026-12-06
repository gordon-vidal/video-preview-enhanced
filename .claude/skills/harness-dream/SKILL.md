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

## 2. Gather Signal (All Providers + Inbox + Scratch Tools)

1. Read `.private-context/harness-inbox.md` (unprocessed friction notes captured mid-task).
2. Inspect `.private-context/scratch-tools/` (uncommitted ad-hoc scripts created during recent sessions).
3. Scan recent local transcripts across all active providers (last 7–14 days, read-only):
   - Claude Code: `~/.claude/projects/*video-preview*/*.jsonl`
   - Codex: `~/.codex/sessions/**/*.jsonl` (filtered to this repo `cwd`)
   - Antigravity: T3 brain `transcript.jsonl` files
   - If installed locally, prefer `agento11y`, `ccgauge`, or `agent-traces` over ad-hoc parsing.
4. Extract only **recurring patterns** (seen at least twice, or a clear hook/tool bug):
   - Repeated user corrections or undo requests
   - False-positive hook blocks or recurring command errors
   - Marathon sessions (more than 100 tool calls) and their top time/turn sinks
   - **Tool crystallization candidates:** scripts in `.private-context/scratch-tools/` or repeated inline `node -e`/`python` probes re-invented across sessions (e.g. snapshot inspection, harness probing)
   - Zombie or misfiring skills

## 3. Consolidate & Route (Lowest-Cost Layer Wins)

For each earned pattern, pick the lowest-cost durable fix—never dump everything into `AGENTS.md`:

| Pattern type | Destination |
|---|---|
| Deterministic rule (style, imports, guard, dead link, BOM) | Linter, `tools/verify-fast.js`, or hook — **delete any prose rule it replaces** |
| Recurring ad-hoc probe or helper script (used 2+ times) | **Crystallize** into `.agents/skills/<name>/scripts/` or `tools/`; delete one-off scratch scripts |
| Multi-step workflow or domain checklist | `.agents/skills/<name>/SKILL.md` |
| Folder-specific convention (e.g. Svelte 5 in `ui/`) | Subdirectory `AGENTS.md` (e.g. `ui/AGENTS.md`) so other tasks pay zero tokens |
| Cross-project preference (all repos) | Global rules (`~/.claude/CLAUDE.md` + `~/.codex/AGENTS.md`) |
| Universal, non-derivable repo invariant | Root `AGENTS.md` — written as a general principle, never tied to one file or ADR |

## 4. Human-in-the-Loop Triage, Prune & Sync

1. **Present proposals before editing:** list each candidate change with its evidence (transcript count, inbox note, or scratch-tool usage) and ask the maintainer to approve, tweak, or drop each item.
2. Enforce the **100-line budget** on root `AGENTS.md`: delete stale, redundant, or code-enforced lines before adding new ones.
3. Apply only approved changes in a fresh worktree, run `node tools/sync-skills.js`, `npm run verify:fast`, and `@skillland/validator`.
4. Move processed lines in `.private-context/harness-inbox.md` under `## Processed (YYYY-MM-DD)`, append a row to its `## Scorecard Trend` table, and delete rejected one-off scripts from `.private-context/scratch-tools/`.
5. Leave the branch ready for maintainer review — never auto-merge harness changes.

## Example Output

```text
Dream summary (2026-12-06):
- Promoted to code: fixed block-visible-launch.js heredoc false positives (5 blocked calls in logs).
- Fixed skill lint: stripped BOM from run-tests, removed angle brackets in orchestrate/show-me.
- Pruned AGENTS.md: removed duplicate Skills table (-12 lines; now 86/100 lines).
- Deferred (1 occurrence only): left in harness-inbox.md for next cycle.
```
