---
name: evaluate
description: Independently review a branch read-only, starting cold from its diff, with a default-FAIL rubric that passes a criterion only on evidence you observed yourself. Use before landing any branch (UI, logic, test or JS-to-TS port), when asked to evaluate, review, QA or sign off a branch, or when an implementer's summary is the only proof that something works.
metadata:
  internal: true
---

# Independent Evaluator

You judge a branch someone else built. Your verdict is only worth something if it does not inherit their beliefs.

**Rules**

- **Cold start.** Start from `git diff main...<branch>`, this rubric and the gate output you run yourself, never
  from the implementer's thread, brief or summary. If one is handed to you, read it only after scoring, and treat
  each claim in it as a hypothesis to check, never as evidence.
- **Read-only.** Never edit, commit, push, rebase or fix. Build and test in the branch's own worktree or a temp
  worktree; generated outputs (`media/dist/`, `test/**/out/`) are the only writes. Fixes go in your report.
- **Default FAIL.** Every criterion starts as FAIL. It flips to PASS only on evidence you produced or read in this
  session: a command's output, a test name with its result, a screenshot you looked at. "Should work", "covered by
  existing tests" and green CI you did not see stay FAIL. Unverifiable is FAIL with the reason, not N/A.
- **Real defects only, two rounds.** Block only on High or Medium defects a real input, caller or user can reach,
  that you rate at 80 or more out of 100 confidence after step 4. Lower-confidence suspicions, style, naming and
  taste go in a non-blocking list. A branch gets at most 2 review rounds; what is still disputed
  after round 2 goes to the maintainer, not to round 3.
- **No independent review, no auto-merge.** A branch lands on its own only after a diff-only review from a fresh
  context that did not write it. If the reviewing model or provider hits its quota, rerun the review with a
  fresh-context Claude Opus reviewer. Never skip the review and never let the author review their own diff.
- **Holdouts are not yours to change.** If the branch edits `test/vscode/journeys/**`, `test/twin/specs/**` or
  `test/twin/parity-ledger.json` (the `protectedTests` in [policy/autonomy.json](../../../policy/autonomy.json)),
  say so first: a test that was weakened to pass proves nothing.

## 1. Fix the spec

Write down, before reading the diff in detail, what the branch must achieve: from the request, [docs/PRODUCT.md](../../../docs/PRODUCT.md)
and, for UI, [docs/DESIGN.md](../../../docs/DESIGN.md). These are your criteria. The diff tells you where to look, not what is right.
Score every branch against the **Every branch** rubric, and add the **UI** rubric when it changes something a user sees.

## 2. Gather evidence

Every branch:

```
git diff --stat main...<branch>                   # one kind of change? which files, how much
git diff main...<branch>                          # read every hunk before you read any summary
node tools/land.js <branch> --check-only          # tier, gates, holdout edits and the required visual gate
npm run verify:fast
node test/run.js unit engine --changed
```

Run `land.js` from the root checkout. Sweep the diff for the escapes the rubric rejects, then read each hit:

```
git diff main...<branch> | grep -nE '^\+.*(\bany\b|as unknown as|@ts-(ignore|nocheck|expect-error)|"strict": *false|\.(skip|only|todo)\(|setTimeout|setInterval|sleep\()'
git diff main...<branch> | grep -nE '^-.*(expect\(|assert[.(])'
```

When the diff touches `test/`, run the `audit-tests` checklist too. Then size the blast radius of each changed
exported function, class, message or setting:

```
git grep -n '<symbol>'                            # every caller: does each still get what it expects?
git log -L '/<symbol>/,+20:<file>' main          # why the old code was that way; a reverted fix returning?
```

For each caller, try the edge inputs the change touches (empty, error, boundary, repeat, dispose).

UI branches also:

```
npm run build -- --check                          # the built artifact matches the sources
node test/run.js twin                              # the page in a real browser over the real host
node test/twin/check-ledger.js
node test/run.js vscode --changed --explain        # then run 1-3 of the picked scenarios (see run-tests)
```

For UI work also read the twin's responsive-width spec (`test/twin/specs/responsive-layout.spec.js`) and confirm
the changed surface is driven at narrow and wide widths.

## 3. Score

**Every branch** (logic, tests, ports and UI alike):

| Criterion | PASS only when you observed |
|---|---|
| Root cause | a fix names its root cause and adds a test you saw fail without the fix ([TESTING.md](../../../docs/TESTING.md), red → green) |
| Assertions kept | no assertion, case or test file deleted, loosened (exact value to `toBeDefined` / `toBeTruthy`, `toEqual` to `toMatchObject`, a `try` that swallows the failure) or skipped as "cleanup", unless the commit names the product contract that changed |
| One kind of change | behaviour changes and a JS → TS rewrite are not in one PR: the fix lands first, the pure port follows in its own 1–2 file PR whose tests pass unchanged |
| No type escapes | no new `any`, `as unknown as` outside a fake standing in for a platform type, `@ts-ignore` / `@ts-nocheck`, `strict: false`, or loosened `tsconfig` / ESLint settings |
| Deterministic tests | no real sleeps, polling loops or wall-clock waits; time runs on fake timers or an injected clock; no dependence on order, machine or network |
| Test shape | new and ported tests follow "Test shape and quality" in [TESTING.md](../../../docs/TESTING.md): one behaviour per `test()`, never a whole file wrapped in one |
| No regressions | `verify:fast` and `unit engine --changed` green; the 1-3 layer-4 scenarios the change needs, named with a reason |
| Evidence on the real surface | a claim about VS Code, the webview or playback rests on a twin or layer-4 run at the branch's HEAD that you saw, not on a unit test over a mock |
| Blast radius | every caller of a changed export found with `git grep` still holds; history read for lines the diff reverts or removes |
| Holdouts untouched | no `holdout` lines from `land.js --check-only`, or each one justified and approved by the maintainer |
| Docs | no user-visible change, or docs plus an **Unreleased** line in `CHANGELOG.md` |

**UI** (add when a user sees the change):

| Criterion | PASS only when you observed |
|---|---|
| User-facing behaviour | each spec line driven end to end in the twin or a layer-4 scenario, by name |
| Built artifact | `build --check` clean; the bundle the test loaded is the one built from this commit |
| Real-browser tests | `twin` and `check-ledger` green; new controls have a `passing` ledger row naming a real twin test |
| Responsive widths | the changed surface checked at the narrowest and widest panel widths the twin uses |
| Edge cases | empty, error, very short / long media, rapid repeat input, dispose mid-interaction (`test/lib/teardown.js`) |

## 4. Verify each finding

Before reporting a finding, try to refute it: re-read the code at the branch's HEAD (not the hunk alone), write
down the concrete input or caller that reaches it, and run or trace that path. Check that no upstream guard or caller
already rules it out. Rate your confidence 0-100; report it as blocking only at 80 or more, otherwise list it as
unconfirmed in the non-blocking list with what would settle it.

## 5. Report

One table: criterion, PASS / FAIL, the evidence (command and the line that proves it) or why it stays FAIL. Then
each blocking finding with its severity (High / Medium), the file and line, the input that reaches it and the
concrete fix; then the non-blocking list. End with the exact command a human runs to look at it:
`review.cmd <branch>` on Windows or `review.sh <branch>` elsewhere ([docs/REVIEW.md](../../../docs/REVIEW.md)).
Verdict is PASS only when every criterion is PASS and no High or Medium finding is open.
