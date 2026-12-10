---
name: scope-contract
description: Fence a change before editing - allowed files, explicit out-of-scope list, size budget, exact verification commands and a split order for large work. Use before editing any task expected to touch more than 2 files or 200 lines, and before any migration or port.
metadata:
  internal: true
---

# Scope contract

`show-me` shows the shape of a change; this contract fences it. Write it once, before the first edit, in the same
message as the diagram when there is one. It needs no separate approval unless the user asked for one.

## 1. Write the contract

```text
Scope contract: <task>
Goal:         <one sentence a reviewer can check>
Kind:         refactor | behaviour | port | docs        (one per PR)
Allowed:      <globs, e.g. src/ts/probe*.ts, test/vitest/probe*.test.ts>
Out of scope: <tempting neighbours you will not touch, and why>
Budget:       <= <N> files, <= <N> changed lines         (aim for 400; 1000 is the humanGate size limit)
Verify:       <exact commands, e.g. npm run verify:fast; node test/run.js unit engine --changed>
Split:        <only when large: PR 1 ..., PR 2 ...>
```

The size limit and the classes that wait for a human are in [policy/autonomy.json](../../../policy/autonomy.json)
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
