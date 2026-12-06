---
name: prior-art-research
description: Run read-only deep technical research across this repository, cloned reference open-source repositories, and current web/docs sources, producing a citation-backed research note in .private-context/research/. Use before architectural debates, major refactors, or when evaluating how best-in-class players, frameworks, or tools solve a problem.
metadata:
  internal: true
---

# Prior-Art Research (Read-Only)

Gather concrete, citation-backed facts about how best-in-class projects and this codebase handle a problem before proposing designs.

**Rules:**
- Never edit tracked source files during research. Separate *Observed Facts* from *Implications*.
- All `.private-context/` paths mean the **root checkout's** folder (find root via parent of `git rev-parse --path-format=absolute --git-common-dir`), never a worktree-local copy.
- Reference clones are for reading only; never copy code from GPL or otherwise incompatible sources (`docs/licences.md`).

## 1. Frame the research questions

Before searching or cloning, state:
1. **Question:** What exact technical or architectural decision this research informs.
2. **Repo constraints:** Relevant limits from `AGENTS.md` (e.g. VS Code webview codec/SAB limits, MIT/LGPL licensing, layer boundaries) and existing `docs/adr/` records.
3. **Rubric (3–5 axes):** The exact dimensions to compare across every source (e.g. state lifecycle, teardown/memory, bundle footprint, testability, platform portability).

## 2. Gather evidence in parallel

Prefer primary source code over summaries:
- **Reference repos (best for libraries/players/tools):** Shallow-clone 2–3 strong OSS exemplars into `<root>/.private-context/references/<name>` (`git clone --depth 1 ...`). Never clone inside tracked directories.
- **This repository:** Inspect the relevant modules and `docs/adr/` to establish the real baseline.
- **Web / official docs:** Use targeted searches for platform specs, benchmarks, or recent breaking changes not visible in static code.

Fan out read-only research subagents in parallel—one per reference repo or domain axis—each answering the same rubric.

## 3. Enforce the evidence gate

Every factual claim in the output must cite a verifiable source:
- Local/cloned code: clickable path + line range (`file:line`).
- External docs/issues: exact URL and date/version where relevant.
- If something could not be verified from source, label it **Unverified** rather than guessing.

## 4. Write the compacted research note

Save to `<root>/.private-context/research/YYYY-MM-DD-<topic>.md` (keep under ~200 lines so it stays cheap to load in later phases):

```markdown
# Research: <Topic> (YYYY-MM-DD)

## Question & constraints
- **Goal:** ...
- **Hard constraints:** ...
- **Non-goals:** ...

## Current repo baseline (observed)
- `<path:line>` — ...

## Prior art comparison
| Axis | <Ref A> | <Ref B> | Implications for this repo |
|---|---|---|---|
| ... | ... (`file:line` / URL) | ... | ... |

## Key takeaways & open risks
- **Adopt / borrow:** ...
- **Avoid:** ...
- **Open unknowns (spike candidates):** ...
```

Present a brief summary and clickable link to the saved note before moving to design.
