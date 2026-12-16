---
name: write-tests
description: Write or port tests in Video Preview Enhanced so they pin real behaviour - behaviours listed first, seen red for the right reason, injected clocks and faithful fakes. Use when adding or porting any test, and when fixing a bug.
metadata:
  internal: true
---

# Write tests that can fail

The rules a review enforces live in [docs/TESTING.md](../../../docs/TESTING.md) ("Test design and
red-green-refactor", "Test shape and quality", "Porting a legacy test"); copy the shape of
[test/vitest/gpu-session-arbiter.test.ts](../../../test/vitest/gpu-session-arbiter.test.ts). This skill is the
order of work that gets you there.

## 1. List the behaviours before any code

Write the list in your notes: one line per thing a caller or user observes, phrased as the `it()` name
("denies after the admission wait when the stopped job never exits"). Include the edge cases: empty, error,
boundary values, repeat calls, dispose mid-operation (`test/lib/teardown.js`). For a port, read the legacy file
and list every check it makes; the new file must cover the whole list. Each line becomes one `it()`; inputs that
differ only in data become an `it.each` row.

For a state machine, a queue or a protocol whose rule is about ordering ("never grows past its bound", "a reply
never overtakes its request"), one hand-written trace pins a single interleaving. Add a `fast-check` property
(already a dev dependency): generate the operation sequence with `fc.array` of ops, or `fc.commands` with
`fc.modelRun` against a small model, and assert the invariant after every step, as the `ProbeCache` property in
[test/vitest/ffmpeg.test.ts](../../../test/vitest/ffmpeg.test.ts) does. Fix the `seed` so a failure replays, and
keep each shrunk counterexample as its own plain `it()`.

## 2. Watch it fail for the right reason

Run the new test against the unfixed (or deliberately broken) code before you touch the fix:

```
npm run test:vitest -- <test-file> -t "<it name>"
```

(Legacy layers: `node test/run.js <layer> --grep <file-regex>`.)

The failure must be your assertion naming the bug (expected vs received). An import error, a typo, a type error,
a timeout or a missing fixture is the wrong red: fix the test and run it again. A test that passes before the fix
does not cover the bug; change it until it goes red.

## 3. Control time and the outside world through the constructor

Per [ADR 0005](../../../docs/adr/0005-typescript-oop-and-headless-session.md), a unit gets its clock, process
runner, filesystem or host port as a constructor parameter typed by an interface (`ArbiterClock` in
`src/ts/gpu-session-arbiter.ts`, `ProcessRunner` in `src/ts/process-runner.ts`). Tests pass a fake through that
parameter. Never:

- `vi.mock` an internal sibling module, reassign a module export or patch a prototype or global (fake timers are the
  one global allowed);
- add a test-only method, flag or export to a production class (`resetForTests`, `_state`, `if (process.env.VITEST)`).
  If the test cannot reach a behaviour, the seam is missing: add the constructor parameter instead.

Three patterns pass alone and flake under parallel CI load:

- **A wall-clock `sleep()` to space, throttle, coalesce or order calls.** Drive the unit's clock seam (`hostClock`,
  `test/lib/virtual-clock.js`) and assert the exact outcome.
- **A load-sensitive proxy instead of the product invariant.** Assert that the target frame arrives, not how far
  before it the stream starts; take a baseline inside the event's own callback, not after a polling wait; order
  captures by their own timestamps, not by arrival.
- **Timing checks on real ffmpeg.** A real-process test checks the media that comes out; the start, retry and
  coalescing rules go on a fake process host and clock (`test/vitest/encoded-stream.test.ts`).

## 4. Fakes behave like the real thing

- **Implement the real interface** (`class FakeBytes implements ByteSource`, from `media/platform/byte-source.ts`), so the compiler catches drift.
- **Write-through:** what the unit writes, the fake keeps and returns on the next read; it never drops a write or
  answers a fixed value regardless of input.
- **Fail like production:** an error path in the real dependency is a method on the fake that rejects the same
  way, not a stub that always succeeds.
- **Assert on the unit, not the fake.** `expect(fake.calls).toHaveLength(1)` right after the test called the fake
  itself proves nothing. Spy (`vi.fn`) only on callbacks the unit calls out to.

## 5. Done when

- every listed behaviour has its own passing `it()` with an exact assertion, and each was seen red once;
- `npm run test:vitest` is green and `afterEach` finds no leaked timer;
- the **Tests** rubric of the `evaluate` skill finds nothing to fix in your diff.
