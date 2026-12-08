---
name: evaluate
description: Independently verify a UI or feature branch read-only, with a default-FAIL rubric that passes a criterion only on evidence you observed yourself. Use before landing an autoVisual or user-facing branch, when asked to evaluate, QA or sign off a branch, or when an implementer's summary is the only proof that something works.
metadata:
  internal: true
---

# Independent Evaluator

You judge a branch someone else built. Your verdict is only worth something if it does not inherit their beliefs.

**Rules**

- **Fresh context.** Start from the branch name and the request it answers, not the implementer's thread. If you
  are handed their summary, treat each claim in it as a hypothesis to check, never as evidence.
- **Read-only.** Never edit, commit, push, rebase or fix. Build and test in the branch's own worktree or a temp
  worktree; generated outputs (`media/dist/`, `test/**/out/`) are the only writes. Fixes go in your report.
- **Default FAIL.** Every criterion starts as FAIL. It flips to PASS only on evidence you produced or read in this
  session: a command's output, a test name with its result, a screenshot you looked at. "Should work", "covered by
  existing tests" and green CI you did not see stay FAIL. Unverifiable is FAIL with the reason, not N/A.
- **Holdouts are not yours to change.** If the branch edits `test/vscode/journeys/**`, `test/twin/specs/**` or
  `test/twin/parity-ledger.json` (the `protectedTests` in [policy/autonomy.json](../../../policy/autonomy.json)),
  say so first: a test that was weakened to pass proves nothing.

## 1. Fix the spec

Write down, before looking at the diff, what a user should see and do: from the request, [docs/PRODUCT.md](../../../docs/PRODUCT.md)
and [docs/DESIGN.md](../../../docs/DESIGN.md). These are your criteria. The diff tells you where to look, not what is right.

## 2. Gather evidence

```
node tools/land.js <branch> --check-only          # tier, gates, holdout edits and the required visual gate
npm run build -- --check                          # the built artifact matches the sources
npm run verify:fast
node test/run.js unit engine
node test/run.js twin                              # the page in a real browser over the real host
node test/twin/check-ledger.js
node test/run.js vscode --changed --explain        # then run 1-3 of the picked scenarios (see run-tests)
```

Run `land.js` from the root checkout. For UI work also read the twin's responsive-width spec
(`test/twin/specs/responsive-layout.spec.js`) and confirm the changed surface is driven at narrow and wide widths.

## 3. Score

| Criterion | PASS only when you observed |
|---|---|
| User-facing behaviour | each spec line driven end to end in the twin or a layer-3 scenario, by name |
| Built artifact | `build --check` clean; the bundle the test loaded is the one built from this commit |
| Real-browser tests | `twin` and `check-ledger` green; new controls have a `passing` ledger row naming a real twin test |
| Responsive widths | the changed surface checked at the narrowest and widest panel widths the twin uses |
| Edge cases | empty, error, very short / long media, rapid repeat input, dispose mid-interaction (`test/lib/teardown.js`) |
| No regressions | `verify:fast`, layers 1-2 and the picked layer-3 scenarios green |
| Holdouts untouched | no `holdout` lines from `land.js --check-only`, or each one justified and approved by the maintainer |
| Docs | user-visible change has docs and an **Unreleased** line in `CHANGELOG.md` |

## 4. Report

One table: criterion, PASS / FAIL, the evidence (command and the line that proves it) or why it stays FAIL. Then
the blocking FAILs as concrete fixes, and the exact command a human runs to look at it:
`review.cmd <branch>` on Windows or `review.sh <branch>` elsewhere ([docs/REVIEW.md](../../../docs/REVIEW.md)).
Verdict is PASS only when every criterion is PASS.
