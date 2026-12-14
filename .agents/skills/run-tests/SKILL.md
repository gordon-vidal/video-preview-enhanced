---
name: run-tests
description: Choose and run the right test layer for a change in Video Preview Enhanced (host/engine Node tests, the twin, the standalone web app, hidden-desktop real VS Code scenarios, performance). Use when verifying a change, before a PR or merge, or when a test fails.
metadata:
  internal: true
---

# Run the right tests

Source of truth: `docs/TESTING.md` (layers, timing) and `test/vscode/README.md` (scenario runner).
Read them if a command below fails; if they disagree with this file, they win and this file needs fixing.

## 1. Pick by what changed

| Changed | Run |
|---|---|
| `src/ts/` host logic (decide, probe, sequence, urlsource ...) | `npm run test:vitest -- <name>` for its `test/vitest/` suite, `node test/run.js unit --grep <name>` for a `test/host/` one, then `node test/run.js unit engine` |
| `media/*.js` logic (engine, subtitles, timestretch, inspect, hdr ...) | `node test/run.js unit engine --changed` |
| Decoder behaviour, seeking, formats | `node test/run.js engine` plus scenario `seeking` / `playback` |
| Player UI, panels, compare, scopes | `node test/run.js twin` first; a layer-4 scenario only for what the real editor shows (`test/vscode/README.md`) |
| Standalone web player (`apps/web`, `tools/build-web.js`) | `npm run test:web` (after `npm run build`) |
| `test/host/*_test.js` (test-only) | `node test/run.js unit --grep <name>` + `npm run verify:fast` |
| Anything before a merge | the thin loop (`verify:fast`, `unit engine --changed`); 1-3 layer-4 scenarios only when the change touches a real-VS-Code boundary, each named with a reason |
| Before a release | `npm test` (full layers 1–4) + layer 5 (`node test/run.js perf`) |

## 2. Commands

```
node test/run.js unit engine                     # layers 1-2 (what CI runs), all cores
node test/run.js unit engine --changed           # only what the changed files need
node test/run.js unit --grep <name>              # one failing host test (guarded with timeout + stall kill; never run bare `node test/host/...`)
node test/vscode/get_code.js                     # once: pinned portable VS Code into test/vscode/.code
node test/run.js vscode --smoke                  # fast-merge layer-4 preset (~3-4 min)
node test/run.js vscode --thin                   # independent checks over the ten core VS Code boundaries
node test/run.js vscode --thin --serve --grep <re>   # same, reusing one warm hidden profile across serial runs
node test/run.js vscode --serve-stop             # close the warm profile
node test/vscode/status.js                       # who holds the locks, newest log tail and verdict (instead of polling)
node test/run.js vscode --grep "^seeking$"       # one scenario or case; see test/vscode/README.md
npm test                                         # full layers 1-4, before a release only (not before every merge)
node test/run.js perf                            # layer 5 only: holds the lock, run alone
npm run test:web                                 # standalone web app in headless Chromium (test/web/)
```

## 3. Workflow

1. Run the one failing test until it passes. Layer 4 only for a real-editor boundary: **1-3 targeted scenarios**
   covering the exact behaviour you changed (about 5 minutes, 10 at most), never the whole layer before a merge.
2. Rerun an individual layer-4 case or result with `--grep "^scenario/case$"` or `--grep "^scenario/case/result$"`.
   `--rerun-failed` uses the newest saved run. The CPU load guard runs before each scenario.
   While iterating on one thin check, `--thin --serve` keeps the hidden VS Code profile warm between runs
   (closed after two idle minutes or `--serve-stop`); drop `--serve` after editing extension code so the
   extension host starts fresh.
3. Layer 4 is Windows only and runs on a hidden desktop. Never start VS Code or a browser visibly.
   Where there is no GPU or desktop (CI, Linux), do not run it: say so in the PR instead.
4. Test videos are Git LFS: if a test fails on a tiny "pointer" file, run `git lfs pull`.
5. A "WebGL2 is not available" instance is broken, not a failed test: the runner retries it and marks
   `retried`. Do not paper over real failures with retries; report flaky scenarios.
6. Report what ran and what did not (layer, counts, failures) in the PR.

## 4. Test design

Red, green, refactor and what a test may touch: [docs/TESTING.md](../../../docs/TESTING.md#test-design-and-red-green-refactor)
and the `write-tests` skill. Never weaken a failing test to make a run pass, and never retry a flaky one silently.

## Pitfalls

- A new layer 1-2 test file ends with `finish('<summary>')` from `test/lib/finish.js` after its last case (and in
  a whole-file skip branch); without that `FINISHED` line the runner reports "exited without finishing" even on
  exit 0 (docs/TESTING.md, Rules).

- `avi_scan_test.js` is skipped by the runner (needs input files); that is expected.
- Layer 5 numbers are only comparable through `test/benchq.js`; never run it alongside layer 4.
- New scenario: add `test/vscode/cases/<name>.js` (shape in `test/vscode/README.md`); keep it
  correctness-only, never speed.
