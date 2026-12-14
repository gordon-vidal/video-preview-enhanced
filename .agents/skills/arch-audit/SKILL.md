---
name: arch-audit
description: Run a read-only architectural health audit (dependency boundaries, dead code, code duplication, git churn/coupling, and ADR alignment) and present a visual Health Report. Use periodically, before milestones, or when checking for structural drift and anti-patterns.
metadata:
  internal: true
---

# Architectural health audit (read-only)

Zoom out from single diffs to the shape of the whole repository. Never edit during an audit: report findings and
the smallest fix or ADR for each, and the maintainer decides what to act on.

## 1. Signals

```bash
npm run arch:check          # verify:fast (types, boundaries, cycles, knip) plus jscpd duplication
node tools/arch-inputs.js   # 60-day churn, co-change coupling, largest files
```

## 2. Hotspots against `docs/adr/` and AGENTS.md

- **Duplication:** parallel menu, popover, clamp or render helpers and `jscpd` clones that should share one owner.
- **Boundaries:** files in different layers that keep changing together without a contract between them;
  imperative DOM or CSS drift (`innerHTML` templates, `z-index` ladders, injected markup duplicating static HTML).
- **Stale constraints:** workarounds piling up behind a rule or ADR that no longer fits.

## 3. Public-surface & bloat check

- `README.md`, `CONTRIBUTING.md`, `THIRD_PARTY_NOTICES.md` and `docs/comparison.md` still match the code, the
  dependencies and measured runs.
- Orphaned scripts in `tools/` (nothing in `package.json`, docs, CI or tests calls them) and superseded result
  dumps in `test/bench/`.
- Stale rules, paths, file lists or counts in `AGENTS.md`, `CLAUDE.md` or `.agents/skills/`.

## 4. Report

A one-page `show-me` report: a scorecard (boundary violations, unused items, duplication, top churn hotspot), the
top 3-5 smells ranked by leverage with linked files and the smallest fix, and any rule or check worth adding or
pruning.
