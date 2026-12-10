---
name: audit-tests
description: Audit test changes read-only for weakened assertions, routed-around code paths, common LLM test smells and nondeterminism. Use whenever a diff touches test files, and before landing a test port.
metadata:
  internal: true
---

# Audit test changes

Read-only: report findings, never edit. The standard you audit against is "Test shape and quality" in
[docs/TESTING.md](../../../docs/TESTING.md); the anti-cheating check below comes first because a test that was
bent to pass proves nothing.

## 1. Gather

```
git diff --stat main...HEAD -- test
git diff main...HEAD -- test src media
git diff main...HEAD -- test | grep -nE '^[-+].*(expect\(|assert[.(]|\.(skip|only|todo)\(|toBeCloseTo|toMatchObject|toBeTruthy|toBeDefined|catch)'
```

For each test file changed, open the `main` version beside it: `git show main:<path>`.

## 2. Anti-cheating: did the test move toward the code?

For every modified or deleted assertion, compare with `main` and flag (High) when it:

- **accepts more:** exact value to `toBeTruthy` / `toBeDefined` / `toMatchObject` / `toContain`, a wider tolerance
  or range, an expected value rewritten to equal the current output, a removed case or `it.each` row;
- **stops running:** `.skip`, `.only`, `.todo`, an early `return`, a `try` / `catch` that swallows the failure,
  a condition that skips on some machines;
- **routes around the real path:** a fake or `vi.mock` now stands where `main` ran real code, the input changed so
  the broken branch is no longer reached, or production code gained a test-only branch (`process.env.VITEST`, a
  magic input, an exported internal).

Each is acceptable only when the commit names the product contract that changed.

## 3. Smells

| Smell | Flag when |
|---|---|
| Assertion roulette | one `it()` checks several unrelated behaviours; a failure would not say which broke. Split it. |
| Magic numbers | a literal expected value with no visible origin (`expect(x).toBe(4170)`); derive it from the fixture or name it. |
| Useless test | the assertion restates the setup or the fake (`expect(fake.calls).toHaveLength(1)` after calling the fake; `expect(x).toBe(x)`); nothing in the unit could make it fail. |
| Duplicate assert | the same check repeated in one test or across cases with no new input. |
| Unfaithful fake | the fake drops writes, always succeeds, answers fixed data regardless of input, or does not `implements` the real interface. |
| Mock behaviour | the test asserts what a mock returns or how often an internal helper was called, not what a caller observes. |

## 4. Determinism

Flag real `setTimeout` / `sleep` waits, polling loops, `Date.now()` / `performance.now()` read outside an injected
clock, unseeded `Math.random`, real network or ports, dependence on test order, locale, timezone or machine, and
any test file without the `afterEach` leaked-timer check when it uses fake timers.

## 5. Report

One row per finding: severity (High: the test can pass while the behaviour is broken; Medium: it can flake or hides
which behaviour broke; Low: readability), `file:line`, what the `main` version checked, and the concrete fix. Say
"no findings" when there are none, with the commands you ran.
