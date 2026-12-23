# Testing strategy (2026-11-20)

Five layers, numbered as in `node test/run.js` (`unit`, `engine`, `twin`, `vscode`, `perf`), each with one job. Lower layers carry the detail; real VS Code proves what a user sees.

| Layer | What it checks | Runs in | Parallel | Target time |
|---|---|---|---|---|
| 1. Unit | Pure logic: decoder choice, playlist/manifest parsing, time and frame math, settings, caches. Logic lives in small modules (not inside the page root `media/page/` / `engine.js`) so it can be tested alone. | Node | yes (all cores) | seconds |
| 2. Engine | The WebAssembly decoders in Node, no browser: frame-exact seeking, stepping, end of file, A-B loop, every format. Engine correctness may be proven here (2026-11-20). | Node | yes (all cores) | about a minute |
| 3. Webview twin | The production page (Svelte UI, `PageSession`, the page root `media/page/`) in headless Chromium over the real extension host: boot, host wiring, layout, focus, pointer, host round-trips. No VS Code, no GPU. | headless Chromium + Node | yes | about a minute |
| 4. VS Code | User scenarios in real VS Code on a hidden desktop (GPU decoding, WebGL, panels, icons, native ffmpeg, URLs, compare). Each scenario checks many things in one instance. Scenarios check correctness only, never speed, so load can't fail them. | real VS Code | 2-3 instances if WebGL2 stays stable (serial for now: see below) | minutes |
| 5. Performance | CPU, memory, start-up and frame rates, compared with the previous numbers. Not a pass/fail gate; run before a release or during performance work. | real VS Code | no: shares the VS Code lock with layer 4 and also holds the benchmark lock | as long as it takes |

## When what runs

- **While working** (everyone): the thin local loop. `npm run verify:fast` and `node test/run.js unit engine --changed`;
  run only what fails until it passes.
- **Before pushing a branch:** the thin loop again, plus **1–3 targeted layer-4 scenarios** only when the change
  touches a real-VS-Code boundary (GPU decoding, WebGL, native ffmpeg, panels: see the table below) — aim for
  **~5 minutes** on small fixes and **10 minutes at most** on larger changes. Name each chosen scenario with a
  one-line reason in your report or PR, so a reviewer can see what was left out. Rerun an individual layer-4 case or result with
  `--grep "^scenario/case$"` or `--grep "^scenario/case/result$"`. `--rerun-failed` selects failures from the newest
  saved report. The runner waits for CPU load to settle before each scenario. For a fast real-editor smoke pass (~3-4 min covering every real-VS-Code
  boundary: `seeking`, `multiview-native`, `picture-size`, `ui`), run `node test/run.js vscode --smoke`; keep the
  full layer-4 run for releases. `node test/run.js vscode --thin` runs independent checks over the core real
  VS Code boundaries; add `--serve` (`--thin --serve --grep <re>`) to reuse one warm hidden VS Code profile across
  serial thin runs from the same worktree (stop it with `--serve-stop`; run without `--serve` after editing
  extension code, so the extension host is fresh). `--changed` is only a hint: it selects by file name, and the core player files
  are in nearly every scenario, so it usually picks the whole layer.
- **Before a merge (CI, authoritative):** the pull request's required checks run the full static checks, layers 1-2
  on Linux and Windows, the twin, the `ui/` tests and the standalone web app (`npm run test:web`), the secret scan and the package dry run; `main` only accepts a
  pull request whose checks pass ([FACTORY.md](FACTORY.md) has the landing flow and the `main` ruleset).
- **Before a release:** everything, including layer 5 against the last release's numbers. Only a release must have
  everything working (maintainer, 2026-11-21): a side effect missed between releases is acceptable, the full run before
  the release catches it.

**Known dependencies** (guide for picking 1–3 relevant scenarios when you touch these — not a mandatory floor; add a line when a miss is found):

| You changed | Also run |
|---|---|
| Stepping, seeking, the decoder pool, end of file (`media/engine.js` seek paths, `media/pool.js`) | `seeking`, `playback` |
| Native ffmpeg transport or frame sizes (`src/ts/decode/native/`, `src/ts/frameserver.ts`, `sizeFramesToView`) | `native`, `picture-size-native` |
| Running commands (`run()` in `src/ts/ffmpeg/run.ts`, `src/ts/process-runner.ts`) | `native`, `clip-export` |
| Finding ffmpeg (`src/ts/ffmpeg-locator.ts`, `src/ts/ffmpeg-places.ts`, `src/ts/host-context.ts`) | `onboarding`, `remote-stream` |
| The host's notifications (`src/ts/notices/`: the "No ffmpeg found" prompt, the GPU test offer, the NVENC driver notice) and the setup list (`src/ts/setup-list.ts`) | `onboarding`, thin `vscode-platform/first-open-popup` |
| Drawn picture size, zoom, pan (`media/playback/picture-geometry.ts`, `media/playback/inspect.ts` geometry) | `picture-size`, `compare`, `inspect` |
| The viewer's host and Compare commands (`src/ts/viewer/`, `src/ts/unified-session.ts`, `src/ts/unified-sources.ts`, `src/ts/activation/`) | `compare`, `multiview`, `ui` |
| Remote stream (`src/ts/remotestream.ts`) | `remote-stream` |
| URLs (`src/ts/urlsource.ts`, `src/ts/sources/url/`) | `url`, `url-native` |
| The bar, panels, keys (`ui/src/features/PlayerBar.svelte`, `SettingsPanel.svelte`) | `ui` |
| The page and its workspace (the page root `media/page/`: `SveltePageView.ts`, `WorkspaceBridge.ts`, `WorkspaceModel.ts`) | `ui`, `compare`, `folder-rail` |
| Subtitles, tracks | `subtitles` |
| Folder rail, the bar's capsule, Autoplay, folder navigation (`src/ts/folder-rail.ts`, `media/session/FolderRail*.ts`, `ui/src/features/FolderRail.svelte`, `media/playback/autoplay.ts`) | `folder-rail`, `ui`, `compare` |
| The page lifecycle: ready, saved state, folder rail handoff, frame links (`media/session/VsCodePagePlatform.ts` and its parts) | `folder-rail`, `restore`, `remote-stream` |
| The start target: links and resume (`media/session/StartTarget.ts`, its wiring in `media/page/`) | `playback` (resume), `compare` (`compare_link`), `folder-rail` |
- **GitHub Actions:** static checks, layers 1-2, the twin, the `ui/` tests and `npm run test:web` on every pull request
  ([.github/workflows/ci.yml](../.github/workflows/ci.yml)). Real-VS-Code layer 4 stays local (needs a GPU).

## Test design and red-green-refactor

### Red → green → refactor
- **Bug fix (red → green, required):**
  1. Write a minimal test at the lowest layer that faithfully reproduces the failure.
  2. Run it (`node test/run.js <layer> --grep <re>`) against the unfixed code and verify it fails
     for the actual bug (if you already edited code, briefly stash/revert the fix to prove it fails).
  3. Implement the fix and re-run to confirm green.
  4. Mention the red → green verification in the PR / handoff.
- **Refactor (green → refactor → green):**
  1. Lock in the current contract with public-boundary tests before moving or rewriting internals.
  2. Refactor freely without editing those tests. If a boundary test breaks during a pure refactor,
     either behavior regressed or the test was coupled to internals.
- **New features:** red → green is optional — use it when it helps clarify the contract.
- **Deleting or updating existing tests:** never delete or loosen a failing test just to make a
  run pass. Only update a test when the product contract itself intentionally changed; pure
  **change-detector tests** *should* be removed or replaced once their observable behavior is
  covered at the public boundary (say why in the commit / handoff).

### Test public behavior, not implementation details
- **Target public seams only:** exported module functions, `WorkspaceModel` transitions, the page's
  session commands and host messages, the Svelte components in a real browser, `extension.js` commands/events over
  `mock_vscode.js`, or real VS Code in Layer 4.
- **No change-detector tests:** do not export private helpers solely for tests, inspect private
  fields/caches, or assert that internal helpers were called N times in a specific order. A clean
  internal rewrite should leave tests untouched.
- **Mock only external boundaries:** fake VS Code APIs, clocks/timers, filesystem, or network/links
  — not internal sibling modules of the unit under test.
- **Litmus test:** *"If I rewrite the internals of this module cleanly without changing what callers
  or users observe, does this test still pass?"* If not, test one level higher at the public seam.

### Test shape and quality

Reviews reject tests that break these rules (the `evaluate` skill's rubric). ESLint enforces the mechanical part on
`*.test.ts` in `test/vitest/` and `ui/test/` ([config/eslint.config.cjs](../config/eslint.config.cjs)): no `any`, no
`.only`/`.skip`, no real `setTimeout`/`setInterval`, no conditional or standalone `expect`, at most 8 expects per test,
an assertion in every test, and a valid title. These rules cannot be disabled inline; existing sites are grandfathered in
[config/eslint-suppressions.json](../config/eslint-suppressions.json) and may only shrink.

- **One behaviour per `test()`:** each case is named as a sentence about what a caller observes
  ("denies after the admission wait when the stopped job never exits"), grouped by unit in `describe`; tables of
  inputs use `it.each`. Never wrap a whole file, or a script of unrelated checks, in one `test()`.
- **Strict TypeScript, zero `any`:** Vitest files typecheck under `config/tsconfig.vitest.json` with `strict`. Use
  the module's real types and fakes that implement its interfaces; no `any`, `@ts-ignore` or `@ts-nocheck`. A cast
  is allowed only where a fake stands in for a platform type it cannot fully implement.
- **No real sleeps or polling:** time runs on `vi.useFakeTimers()` behind the unit's injected clock and moves with
  `vi.advanceTimersByTime`; async work is awaited on the promise or event that ends it. `afterEach` checks
  `vi.getTimerCount()` is 0 and restores real timers, so a leaked timer fails the test that leaked it.
- **Deterministic, exact assertions:** assert the value you know (`toBe`, `toEqual`,
  `toHaveBeenCalledExactlyOnceWith`), not `toBeTruthy` or `toBeDefined`; no unseeded randomness, wall-clock reads,
  real network, or dependence on test order, locale or machine.
- **Seen red:** a new test has failed once against broken code (the bug, or a deliberately broken line), so it
  can fail at all.

**Exemplar:** [test/vitest/gpu-session-arbiter.test.ts](../test/vitest/gpu-session-arbiter.test.ts). Copy its shape:
an injected clock on fake timers, an `afterEach` that fails on leaked timers, `vi.fn` spies on the callbacks the unit
calls out to, behaviour-named cases and exact expected results.

### Porting a legacy `test/host/*.js` test to Vitest

1. **Port only.** A port changes no production code. If the old test exposes a bug, fix it first in its own PR
   (red → green), then port in a separate 1–2 file PR whose assertions pass unchanged.
2. **List the behaviours first.** Read the legacy file and write down each behaviour it checks. Each becomes one
   `it()` with a sentence name; rewrite as behaviours, never wrap the whole file in one `test()`.
3. **Keep every assertion's strength.** An exact check stays exact, and the new file checks at least everything the
   old one did. Dropping a check needs the product contract that changed, named in the commit.
4. **Swap the harness, not the meaning.** `finish()`, hand-rolled runners and real `setTimeout` waits become Vitest
   hooks, fake timers and an injected clock; `assert` becomes `expect`.
5. **Type it strictly.** Import the module's real types and build fakes that implement them; no `any`.
6. **Prove it, then delete.** Break the code under test once and watch the new cases go red, restore it, run
   `npm run test:vitest`, and delete the legacy file in the same PR.

## UI and gesture tests without video

The webview UI is split three ways (AGENTS.md, Rules): **pure state** (`media/page/WorkspaceModel.ts` and the session
in `media/session/`), the **view** (the Svelte 5 player in `ui/`, mounted by `media/page/SveltePageView.ts`), and the
**engine and host** behind adapters (production: the decoders and `vscode.postMessage`; tests: `tools/mockup/fake-engine.js`
and `tools/mockup/fake-host.js`). CI holds the boundary: `config/dependency-cruiser.cjs` (`npm run verify:fast`; it also cruises
`ui/test` and `test/engine`, whose tests import other subsystems only through their `index.ts`, and the shipping
Svelte views in `ui/src`, which never import `media/page/` or `src/`) forbids `WorkspaceModel.ts` any import, and keeps `media/session/`, `media/ui/`, `media/platform/` (generic parts) and
`media/playback/` from importing each other's VS Code implementations (`session/VsCode*.ts`, `platform/vscode-*.ts`). It
sees imports only, not `window` globals read by the remaining plain scripts in `media/`.

### Parts

| Part | What | Where | Speed |
|---|---|---|---|
| **1A** Pure state | The workspace: capture, opens that join or replace, tile order, the clock's meta across frame rates | `test/host/workspace_model_test.js` | milliseconds |
| **1B** Svelte components | The player's components in real Chromium (`vitest-browser-svelte`): controls, menus, the rail, overlays, input routing | `ui/test/` (`npm --prefix ui test`) | seconds |
| **1E** Vitest unit tests | Node host and engine units on Vitest 5 (strict TypeScript, fake timers, `vi.fn`), linted by ESLint and boundary-checked by dependency-cruiser in `verify:fast`. Typechecked through `config/tsconfig.vitest.json`; config in `config/vitest.config.mts` | `test/vitest/` (`npm run test:vitest`; part of `verify:fast`) | seconds |
| **1D** Page simulator | Today's page (the root `media/page/` with a stand-in for the Svelte view, `fakeSvelteUi()` in `test/host/unified-page-fixture.js`) on the fake DOM over `test/sim/fake-decoder.js` and the virtual clock (`test/lib/virtual-clock.js`: vsync frames, timers, `Date.now`, `performance.now`); scripted cases for the playback fixes and seeded walks with replay invariants. Acts through the page's actions and session commands; asserts only intent, realised state (tab, transport, loading marks) and the decoder edge; expected pictures come from `test/sim/oracle.js` (fixture numbers and the documented Compare rounding), never from production helpers. `reboot()` starts the page again on the same DOM and `listenerDiff()` lists listeners left behind. Replay a walk: `VPE_SIM_SEED=<seed> node test/run.js unit --grep walk_sim`; `VPE_SIM_WALKS=<n>` for more walks, `VPE_SIM_TRACE=<n>` for a longer trace in `test/out/sim-*.jsonl`. Late answers (a keyframe index or an export grab after its clip was replaced, or after the page ended) at the same boundary. The session's page policy (restored snapshots, start targets, the end) at the same boundary, and the start target alone (`media/session/StartTarget.ts`: precedence, once, the clip's numbers). The tools (notice queue, inspection, frame capture over the platform's files and clipboard) on the fake DOM | `test/sim/`, `test/host/start_target_test.js`, `test/host/page_tools_test.js`, `test/host/player_unified_test.js`, `test/host/page_svelte_test.js` | seconds |
| **1C** Adapter contracts | One EngineAdapter / HostAdapter contract suite run against the mockup fakes (`tools/mockup/fake-engine.js`, `fake-host.js`) and the production adapters (`media/page/PageEngine.ts`, `media/session/VsCodeWebviewPort.ts`), plus production-only behaviour | `test/host/adapter_contract_test.js`, `test/host/production_adapters_test.js` | under a second |
| **1G** Page platform | The page's VS Code lifecycle behind `IPagePlatform` (`media/session/VsCodePagePlatform.ts`): every message it sends src/ (ready, shared prefs, folder rail seed and handoff answer, tile size) and the saved webview state pinned as JSON on the page simulator, and the platform alone (prefs echo, debounced save, frame links, handoff waiting for the clip, pagehide and hiding); the composition root's dispose order (final position, view, session, platform, port) and a boot that throws at any point (the platform's constructor, the mount, the host connect, ready): nothing runs on or listens, and it saves nothing. `tools/mockup/fake-platform.js` stands in for it in tool tests (`test/host/adapter_contract_test.js` checks it decodes another tab's prefs as the VS Code platform does) | `test/sim/platform_sim_test.js`, `test/host/page_platform_test.js` | under a second |
| **1E** DecoderPort contract | One suite (`test/lib/decoder_port_contract.js`: open, seek / step landing, generation stamps, `canServe`, hidden, play / pause, end, loop, close mid-flight) run against `FakeDecoderPort` and the frame player on the virtual clock, and in layer 2 against `media/engine.js` on WebAssembly (`test/engine/decoder_port.js`); the playback core over each layer-1 port through failure, fallback and teardown (`test/lib/core_route_checks.js`) | `test/unit/decoder_port_test.js` | seconds |
| **1F** Engine host seam | One ByteSource suite (`test/lib/byte_source_contract.js`: ranges, end of file, invalid ranges, abort, dispose) run against the VS Code and Blob sources; the block cache on a ByteSource; every message `media/engine.js` sends the VS Code host pinned as JSON, plus a web host without native ffmpeg ([ADR 0008](adr/0008-engine-host-and-byte-source.md)) | `test/unit/byte_source_test.js`, `test/unit/block_cache_test.js`, `test/host/engine_host_protocol_test.js`, layer 2 `test/engine/host_seam.js` | under a second |
| **2** Engine contract | Decoders, seeking, clocks, the frame stream, without the UI | `test/engine/` | seconds |
| **3** Webview twin | The production page and Svelte UI in headless Chromium over the real extension host: boot, wiring, layout, host round-trips | `test/twin/` (`node test/run.js twin`) | about a minute |
| **4a** Webview UI / gestures | Real Chromium DOM: layout, focus, pointer capture, letterboxed picture rects, event bubbling in the real page | `ui`, `compare`, `folder-rail` scenarios | about a minute each |
| **4b** Real-clip integration | Frame accuracy, decoder clocks, Compare sync across real videos, the decoders, real host messages (files, folder listing, Remote-SSH) | `playback`, `seeking`, `multiview`, `remote-stream`, ... | minutes |

Layer 4a still opens real clips today (there is no fake-media webview yet); it is listed apart because what it
must prove is the real-webview half of a gesture, not decoding.

### What runs in production

The viewer's page (the root `media/page/`, bundled to `media/dist/page-entry.js` and listed in `media/page-manifest.json`)
mounts the Svelte player (`media/dist/vpe-ui.js`) over the production adapters (`media/page/PageEngine.ts`,
`media/session/VsCodeWebviewPort.ts`, `VsCodePagePlatform.ts`) for one video and for several; 1C holds the fakes and
the production adapters to the same contract. What only a real webview shows (layout, focus, pointer capture,
letterboxed picture rects, decoding) is the twin and layer 4.

**New UI features from now on:**

1. Put the state in the session (`media/session/`) as a command, or in `media/page/WorkspaceModel.ts`, and test it there.
2. Build the control in `ui/src/` from the building blocks in [DESIGN.md](DESIGN.md) and test it in `ui/test/`.
3. Look at it in the Svelte workbench (`node tools/mockup/render-svelte.js`, `.agents/skills/ui-mockup/SKILL.md`).
4. Prove the page wiring in the twin (`node test/run.js twin`), then pick only the layer-4 scenarios that cover the
   real-webview boundary of the change (usually `ui`, plus `compare` or `folder-rail` when those change).

## Slow-link & remote UX invariants

When changing clocks, stepping, caching or streaming, verify the affected behavior under simulated
`slow-ssh` and `flaky-ssh` in Layer 1 or 2 with a virtual clock. A zero-latency local SSD run cannot
exercise RTT, bandwidth contention or blackouts. The Layer 1
[slow-link UX tests](../test/host/slow_link_ux_test.js) drive the production batcher and adaptation ladder over
virtual SSH links. They check tier changes over a virtual minute, the starting quality and stalls for a second
video, and seek delivery behind an outstanding batch. They also cover delayed first-frame delivery, coalesced
seeks and cancellation when a tab closes.

[Host wire and cleanup tests](../test/host/child_cleanup_test.js) exercise the 128 KiB video payload cap,
the 100 KiB JPEG thumbnail cap, and child-process teardown after tab disposal, overlapping seeks and URL
cancellation. [Engine contracts](../test/engine/unit.js) exercise fragmented packet assembly, playback phases,
clock monotonicity, A/V drift and frame ownership in Node.

## Rules

- The player lifecycle suite exercises webview-only reloads by booting two documents from the same HTML. It uses controlled promises for outstanding reads and early probes.

- A failure first runs alone; the full layer runs once when everything is believed fixed.
- A VS Code instance without WebGL2 is a broken instance, not a failed test: it is named and retried.
- A page error ends a wait at once; no test waits out a timeout after an error was reported.
- A flaky scenario is fixed at its root cause: a failing check always fails the run, and is never retried silently.
- Host tests that load the extension (`test/host/mock_vscode.js`) see an empty machine: `VPE_FFMPEG_SEARCH=off`
  keeps the usual ffmpeg folders (absolute ones like `/usr/bin` too) and a remote login shell out of the search. A
  test of the search deletes it and sets the folders' variables itself (`ffmpeg_found_test.js`).
- **Every layer 1-2 file says it finished.** Node exits 0 when its event loop empties, also while a case still
  awaits a promise that never settles, so an exit code alone does not prove the cases ran. Each file calls
  `finish('<summary>')` from `test/lib/finish.js` once its last case ran (a file skipped as a whole calls it in its
  skip branch); it prints `FINISHED <summary>`. The runner fails a file that exits 0 without that line ("exited
  without finishing", with its last output). Shared runners print it for their files (`test/engine/harness.js`
  `checks().done()`, `test/sim/runner.js`); `node:test` files call it from a top-level `after()` hook.
- **Dispose mid-interaction:** `watchTeardown(dom)` from `test/lib/teardown.js`, taken before the mount, asserts
  after a dispose that listeners and timers are back and no capture, drag class, open menu or `aria-expanded` is left.
  An owner built on the shared lifetime (`media/session/lifetime.ts`) runs `runTeardownContract(make)` from the same
  file: dispose before open, dispose mid-interaction with a reply answered after it, double dispose and remount after
  dispose, each on a fresh page; `trackFrames(dom)` adds pending animation frames to what it counts.
- Tests wait for the event or state they need; the deadline is a safety net sized from measured times, not a
  speed check (see "Time limits": tight enough that a hang shows in seconds to a minute, loose enough that a
  busy machine does not fail a good run).
- Generated test media must come out the same on every run and every ffmpeg version, or be checked after
  making it: ffmpeg 7+ runs its steps in threads, so how it interleaves streams can vary between runs
  (`test/bitmapsubs/make_media.js` forces time order and checks it).
- The engine runner prepares the shared track fixtures before starting parallel tests. The generator publishes
  each clip after ffmpeg succeeds and records the complete set. A missing stamp or a changed clip size causes
  regeneration.

## Time limits

A hang must show within seconds to a minute, not after minutes. Timeouts and stalls are counted apart from
failures (`TIMEOUT` / `STALLED` in the lines and the summary), and every message names the elapsed time and what
was waited for.

- **Mutation testing** (`npm run test:mutate`, [config/stryker.config.mjs](../config/stryker.config.mjs)): Stryker
  changes the code and reports each change the Vitest tests (`test/vitest/`) miss. Run it on demand on the modules
  you are working on (`-- --mutate <file>`, or `<file>:<from>-<to>` for a line range); it is not a gate, and neither
  `verify:fast` nor CI runs it. Node tests under `test/host/`, `test/unit/` and `test/engine/` do not count, so a
  survivor may already be caught there. Reports are written to `out/stryker/`.
- **Layers 1-2** (`test/layers.js`): each file has an explicit `timeout`: max(20 s, 3 x its median time, 1.5 x
  its slowest passed run), from the history in `test/out/*.json`. A file that prints nothing for its `stall`
  limit (default 30 s) is killed and reported `STALLED: no output for N s after: <last line>`; past the timeout,
  `TIMEOUT after N s; last output: <last line>`. Both kill the process tree (Windows job object).
- **Layer 4** (`test/vscode/budgets.js`): each scenario has a time budget, about 2.5 x its typical time + 30 s
  (3.5 x for native, remote, URL, HDR and many-video scenarios; min 90 s). Past it the scenario ends and reports
  `TIMEOUT after N s in <scenario>/<case>; waiting for <thing>`. Waits: a hook answer 10 s, the extension
  activating 45 s, first-picture and other waits as the case sets them. A page error still ends a wait at once;
  an instance without WebGL2 is retried, not failed. `VPE_BUDGET_SCALE=2` doubles every budget on a slow machine.
- The limits are measured on the maintainer's desktop. On CI (`CI` set) every timeout, stall limit and budget is
  multiplied by 3 (`test/lib/time_scale.js`; also the deadline of the mock vscode's `until()` in host tests): GitHub's Windows runners take 2-3x as long per file (4 files at once). `VPE_TIME_SCALE=<n>`
  sets the factor anywhere.
- **After a layer got slower or faster on purpose**, or a new test was added: `node test/tune_timeouts.js`
  rewrites the numbers from the recorded runs (a file with no history gets 60 s / 30 s stall until then).
  A test that fails only on a tight timeout in a normal run needs its number raised, not a retry.

## Commands

```
npm run verify:fast                  # static checks, also run by CI
node test/run.js unit engine --changed            # the thin local loop: layers 1-2 for the files changed against main
node tools/arch-inputs.js            # on-demand Git history, typecheck coverage and file sizes
node test/run.js                     # layers 1-4 (npm test)
node test/run.js unit engine         # layers 1-2 (npm run test:unit, test:engine): what CI runs
node test/run.js twin                # the webview twin (headless Chromium): also run by CI
node test/web/smoke.js               # the static web app (apps/web) built and started in headless Chromium (after npm run build)
node test/web/local-session.js       # the static web app playing numbered local files through the real engine (ffmpeg on PATH)
node test/web/file-replacement.js    # the same app replacing one file with another, a cancelled chooser and a file that cannot play; npm run test:web runs every file in test/web/
node test/run.js vscode              # layer 4 (npm run test:vscode)
node test/run.js vscode --smoke      # fast-merge layer-4 preset (~3-4 min, every real-VS-Code boundary)
node test/run.js perf                # layer 5 (npm run test:perf)
node test/run.js unit engine vscode --changed     # only what covers the files changed against main
node test/run.js engine --grep frames_            # only matching files / scenarios
npm run test:mutate -- --mutate media/session/AbRangeManager.ts  # on-demand mutation testing
```

`verify:fast` runs the Biome format check, typecheck, dependency rules (including the webview boundary), Knip, source syntax checks, and the personal-data
and Markdown link checks, and the doc-reference check (`tools/check-doc-refs.js`: backticked repo paths, `npm run` scripts
and `node` commands named in `AGENTS.md`, skills and `docs/` must exist). It also fails when a generated file is out of date: the bundles in `media/dist/`. The development tools require Node 20.19+ on the Node 20 line.
Dependency rules cover statically resolvable imports. Knip reports on `src/` and reads test imports
so test-only consumers count. Its CommonJS analysis can miss unused members in shorthand
`module.exports` objects when it ignores exports referenced in their own file. Review reported
exports against namespace and lazy consumers before removing them.

- **Layers 1-2** (`test/layers.js`): every file in its own process (a Windows job object kills its children
  on timeout), as many at once as there are logical CPUs, one line per file, the output of failed files, one
  summary; JSON in `test/out/<layer>-<time>.json`. `--changed` picks the files whose sources (named in
  `test/layers.js`, else read from the test file) contain a changed file; a changed `src/` or `media/` file
  that no test names runs the whole layer.
- **Layer 4** (`test/vscode/scenarios.js`, `test/vscode/README.md`): the scenarios of
  `test/vscode/scenario_list.js`; `--changed` picks them by `test/vscode/scenario_map.js`, and `--smoke` runs
  the fast-merge preset (`SMOKE` in `test/vscode/scenario_map.js`; `--smoke --explain` prints what it picks
  without starting VS Code). The opt-in `--thin` suite runs checks as `scenario/check` with a fresh fixture
  and a 60 s check budget (scaled like the other layer-4 budgets). Use `--grep '^scenario/check$'` for one
  check and `--release` with `--thin` to include file-icon checks.
- **Layer 5** (`test/perf/run.js`): benches of `test/perf/benches.js`, compared with `test/perf/results/`.
- **Svelte UI workspace** (`ui/`, [ADR 0010](adr/0010-svelte-ui-stack-and-verifiers.md)): its own package. It needs a
  Node version in the `engines` range of [`ui/package.json`](../ui/package.json) (Node 22.12+ for Vitest 5; the same floor applies to `npm run test:vitest` at the repo root). On a fresh machine run `npm ci` and then
  `npx playwright install chromium` inside `ui/` (headless Chromium only, no visible browser). `npm --prefix ui run check` (svelte-check: types, runes only, compiler a11y, warnings fail),
  `npm test` (Vitest Browser Mode in headless Chromium: geometry, keyboard, focus return, theme tokens, and no
  colour literals in `src/**/*.svelte`) and `npm run build`. CI runs the `ui/` tests; `verify:fast` does not.
- Run layers 4 and 5 through `test/run.js`. They share `vpe-vscode-lock` in the system temp directory
  across worktrees. A waiting runner prints the holder and starts after it releases the lock.
- CI (`.github/workflows/ci.yml`) runs `node test/run.js unit engine`, the twin, the `ui/` tests and `npm run test:web` (in the Twin & UI job); its job names
  are the required checks of [config/github-main-ruleset.json](../config/github-main-ruleset.json). The Publish
  workflow runs `node test/run.js unit engine`.
- Slow or flaky SSH link in a local window: `VPE_SIMULATE_LINK=slow-ssh` (and `VPE_SIMULATE_REMOTE`). Layers 1-2 use `src/ts/link-sim.ts` with `test/lib/virtual-clock.js`. `node test/perf/remote_link.js --link <spec> --clips <a,b,…>` measures opening, seeking, scrubbing, stepping and resuming in the headless twin over such a link; run it alone. `dip=<mbps>/<from ms>/<to ms>` in a spec slows the link down for a while.
- Change base for `--changed`: `VPE_BASE` (default `main`). VS Code: `VPE_CODE` or the portable build of
  `node test/vscode/get_code.js`.

## Synthetic reliability fixtures

Run `node test/media/make_heavy_media.js --quick` to make a roughly 100 MiB, ten-minute MP4
alongside small VFR, ten-second GOP, multi-track MKV and malformed MP4 fixtures. Omit
`--quick` for the default 3072 MiB target or choose a target with `--size-mb <MiB>`.
The generator uses FFmpeg with libx264. It builds missing files in the ignored
`test/media/.heavy/` cache or in the directory supplied with `--out <dir>`.
Files are published after generation succeeds and reused on later runs. Delete a
cached file to regenerate it.

Layers 1 and 2 include the deterministic chaos tests. Use
`node test/run.js unit engine --grep chaos --verbose` to run them alone. Set
`VPE_FUZZ_SEED` to change or reproduce the action sequence. The host checks kill real
FFmpeg children after native decode, Live transcode or clip export has started, then
check recovery and resource cleanup. The engine tests drive the WASM player with
FFmpeg presentation timestamps and reference pictures.

Set `VPE_HEAVY_MEDIA=1` for the engine run to add multi-GiB seeks. This creates the
default large fixture if missing, requires several GiB of free disk space, and checks
that seeks reach file offsets above 2 GiB while keeping decoded frames and input
reads bounded. CI uses only the small fixtures.

## Differential replay oracle

A refactor of the engine that must not change behaviour is checked against the engine it started from. The same
scripted traces ([`test/engine/oracle/traces.ts`](../test/engine/oracle/traces.ts)) run on the engine of a pinned commit
and on the working tree's, each through its own checkout's harness and playback core, and every observable outcome is
compared: pictures by presentation time and pixels, position and control acks, the frame the tab follows, what is served
from memory or asked of the decoder, sound (its samples, start and stop times, fades and volume), ends, errors, and what
is left after dispose.

```
node test/engine/diff_oracle.js                       # against the pinned baseline (runner.ts PINNED_BASELINE)
node test/engine/diff_oracle.js --baseline <git ref>  # or VPE_ORACLE_BASELINE
node test/engine/diff_oracle.js --grep "A-B loop"     # only matching traces
```

It prints the first event that differs per trace and exits 1; both records are in `test/out/oracle/last-run.json`. Time is
virtual and waits for the real decoder thread, so a record is the same on every run at any load: a difference is never a
flake. Run it on demand, not in CI: an intended change of behaviour differs from the baseline by design. It drives the
engine and the playback core, not the page root (`media/page/`), which the twin and the page simulator cover.
WebCodecs, the remote host and the native ffmpeg host with its frame stream are stand-ins, and sound goes through the
buffer-source sink only: the AudioWorklet sink has its own tests (`test/unit/audio_*_test.js`).

## Playback and seeking coverage

Layer 2's `formats_cases.js` covers the playback format matrix. For the WASM formats covered only there,
it checks the first picture, an advancing playback picture and a seek against ffmpeg, and requires decoded
audio. The `frames_*.js` suites cover WASM seek and step sequences, rounded timestamps and the last picture
when audio outlasts video. Since playback-core S1, the harness uses the page's `WorkspaceModel` to compute step targets
and a single-decoder copy of unified's deferred seek rule to dispatch directional frame seeks. The A–B
journeys use the session's `AbRangeManager` on presented frame numbers (`test/lib/ab-marks.js`), and the decoder wraps
itself. These tests cover the WASM decoder behavior. The harness can also install a strict TypeScript fake at the WebCodecs video
boundary while keeping the real engine and decoder worker. `frames_webcodecs_error.js` checks recovery at the
next keyframe, uninterrupted sound, and the logged software fallback after three decode errors.
`frames_webcodecs.js` checks the fake's codec lifecycle, the software path and host notice when support is
declined, a decode error during playback, delayed output at EOF, a seek that supersedes a pending flush,
and closure of all output frames and clones on disposal. `frames_remote_step.js` steps a paused Live transcode across
keyframes from the packets the page holds, on the oracle's scripted remote host and virtual clock. Layer 4 covers real WebCodecs decoding,
browser presentation, and webview input.

Layer 4's `playback` exercises H.264 and VP8 WebCodecs, device-dependent High 10 and 4:4:4 H.264 decoding,
odd-sized WebGL textures, WebCodecs video with AC-3 sound, video without audio and variable frame rates.
It also checks audio-only playback, rate changes, neighbour navigation, rotation, the fully decoded status, saved positions,
damaged and truncated files, and multichannel WebAudio. The separate `open-formats` scenario checks host
routing and playback across containers in the webview.

Layer 4's `seeking` keeps the exact-picture checks for H.264 WebCodecs and the MJPEG frame player, plus
HEVC seeking and stepping across a GOP on the real WebGL canvas. It also checks open-GOP fallback,
rounded H.264 timestamps, the End and Home keys, VP8 decoder flush and A-B loop controls.

## Run time and parallel instances

Layers 1-3 are the thin gate and layer 4 is the slow one: real VS Code runs its scenarios serially by default, and a
full run takes tens of minutes, so it stays a release-time and targeted check. Current times: the summary line of a run
and `test/out/`; the timeout limits are generated from them (see "Time limits").

**Parallel instances (layer 4):** `--parallel 3` (or `VPE_PARALLEL=3`) runs three instances side by side, but it is
not trusted: parallel full runs lost WebGL2 in some instances (the scenarios passed when run serially), so serial stays
the default (maintainer, 2026-11-21). A VS Code instance without WebGL2 is a broken instance, not a failed test: it is
named and retried.

## Known issues (quarantined)

Listed here, reported as KNOWN by the test (not failing it), and removed when the test reports that it passes.

- `test/engine/chaos.js` reports KNOWN only for a forward adjacency check expecting PTS 2.016667 s
  and landing on the verified picture at 2.050 s. This can occur in the VFR stepping fuzz, exact forward
  check, and forward setup of the exact backward check. The nominal-rate target in
  [`engine.js` `frameSeekTime`](../media/engine.js#L2598) can skip pictures in a dense VFR segment.
  Other failures, including picture and memory budget assertions, fail the suite. VFR seek and A–B
  fuzz runs independently, and the 10-second GOP fuzz remains required.

