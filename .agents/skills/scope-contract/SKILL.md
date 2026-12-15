---
name: scope-contract
description: Write the one pre-code brief that fences a change before editing - diagram, Reuses vs. Introduces, allowed files, explicit out-of-scope list, size budget, exact verification commands and a split order for large work. Use before editing any task expected to touch more than 2 files or 200 lines, and before any migration or port.
metadata:
  internal: true
---

# Scope contract

This is the only pre-code brief: `show-me` supplies its diagram, and `architecture-acceptance` adds ownership fields to
it when shared behaviour moves. Write it once, before the first edit, in the thread or PR description. It needs no
separate approval unless the user asked for one.

## 1. Write the contract

```text
Scope contract: <task>
Goal:         <one sentence a reviewer can check>
Kind:         refactor | behaviour | port | docs        (one per PR)
Shape:        <compact show-me diagram: new vs. modified vs. untouched nodes>
Reuses:       <existing primitives, contracts and seams it builds on>
Introduces:   <new state, messages, helpers or overlays, each with the reason reuse does not fit>
Allowed:      <globs, e.g. src/ts/probe*.ts, test/vitest/probe*.test.ts>
Out of scope: <tempting neighbours you will not touch, and why>
Budget:       <= <N> files, <= <N> changed lines         (aim for 400)
Verify:       <exact commands, e.g. npm run verify:fast; node test/run.js unit engine --changed>
Split:        <only when large: PR 1 ..., PR 2 ...>
```

Push back before code when **Introduces** holds a second copy of a helper, imperative DOM or CSS syncing, or a way
around an `AGENTS.md` constraint. The classes that wait for a human are in [policy/autonomy.json](../../../policy/autonomy.json)
and [docs/FACTORY.md](../../../docs/FACTORY.md). Name verification commands from [docs/TESTING.md](../../../docs/TESTING.md)
and the `run-tests` skill, including the 1-3 layer-4 scenarios with a reason when the change crosses a real VS Code
boundary.

## 2. Split when it does not fit

When the work mixes kinds or breaks the budget, plan separate branches in this order and never bundle them:

1. **Refactor only:** add the seam (constructor parameter, interface, extracted module); existing tests pass
   unchanged.
2. **Behaviour:** the fix or feature, red test first (`write-tests`).
3. **Pure port:** JS to TS or a test port, 1-2 files, assertions unchanged
   ([TESTING.md](../../../docs/TESTING.md#porting-a-legacy-testhostjs-test-to-vitest)).

Each PR lands on its own; the next starts from `main` after it merges.

## 3. Hold the fence

- Needing a file outside **Allowed** is a stop: update the contract and say why before editing it, or note it as
  follow-up work.
- Before handing off, check the result against the contract:

```
git diff --stat main...HEAD
```

  Every path matches an **Allowed** glob, the totals fit the **Budget**, and every **Verify** command was run with
  its result in the report.
