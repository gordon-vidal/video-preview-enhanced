# AGENTS.md

Instructions for coding agents (Claude Code, Codex, Copilot, Cursor, ...). Humans: see
[CONTRIBUTING.md](CONTRIBUTING.md). Nearest-file rules win; the user's prompt wins over this file.

## Project

Video Preview Enhanced is a VS Code extension that plays video in the editor (MP4, MKV, MOV, AVI,
WebM, WMV, MXF ...) with frame-exact stepping, compare views, scopes and inspection tools. Three
decoders, picked per file: VS Code's WebCodecs (H.264/VP8), a built-in FFmpeg-as-WebAssembly
(libav.js, LGPL) and an optional native ffmpeg the user installs. Node extension host (src/)
plus a webview viewer (`media/`, with `media/ui/` bundled into `media/dist/webview-ui.js`, and the bar's host-rendered
first paint into `media/dist/bar-html.js`, via `npm run build:ui`, ADR 0004). Works locally, in WSL and over Remote-SSH.

### Known VS Code platform limits (do not re-propose)

- **WebCodecs video is H.264 (8-bit 4:2:0) and VP8 only:** VS Code explicitly allowlists only H.264
  and VP8 in webviews (`src/vs/base/common/media.ts`, `microsoft/vscode#344372`). Even though stock
  Electron supports HEVC, VP9, and AV1, real VS Code webviews return unsupported for all three.
  Already built, measured, and dropped.
- **WebCodecs audio & WASM threads:** Real VS Code webviews do **not** support `AudioDecoder` for
  AAC or Opus, and webviews are not cross-origin isolated (no `SharedArrayBuffer`, so no pthreads
  in WebAssembly).
- **Explorer Shift+drop into webviews blocked on VS Code 1.140+:** Upstream regression
  (`microsoft/vscode#339036`) prevents cross-origin Explorer drags from reaching webview `drop`
  handlers. Our handler is already wired up; do not re-investigate or build diagnostic branches for it.

## Repo map

| Path | What |
|---|---|
| `src/` | Extension host (Node, CommonJS): activation, custom editor, the viewer's host (`unified-viewer.js`, `unified-session.js`, `unified-sources.js`), ffmpeg setup, remote streaming, settings |
| `src/ts/` | Strict-TS host modules, compiled to `src/<name>.js` by `npm run build:host`; `tools/check-host-js.js` refuses new hand-written host JS (`tools/host-js-allowlist.txt` lists the old ones) |
| `media/` | Webview viewer (browser scripts, workers): `player-unified.js` (the page's boot), `player-state.js` (trimmed pure layout-geometry `deriveUi` & workspace/tab mirror helpers for `player-unified.js` / mockup / sim), `player-ui.js` (UI controller over Engine/Host adapters), `engine.js`, scopes, thumbs; `media/session/` is the headless strict-TS session core (ADR 0005, bundled to `media/dist/session-core.js` by `npm run build:session`; mandatory in `player-ui.js` since phase 1B-4 — owns Compare, capture, toasts, transport, A–B, picture and shared prefs through `VsCodeHostAdapter`; the page's VS Code lifecycle (ready, saved state, prefs sync, folder rail handoff, frame links, pagehide) sits behind `IPagePlatform` / `VsCodePagePlatform` with `VsCodeWebviewPort` as the wire; `player-unified.js` is the composition root: it builds the session (`PageSession`) and the platform, lends both to the view, routes each host message (platform, session, view) and disposes view, session, platform, port in that order; and it reaches `media/playback/` (which still runs the decoders) through `PageMediaEngineAdapter`); `media/platform/` is the engine's strict-TS host seam (`EngineHost`, `ByteSource`, block cache; `media/dist/platform-core.js` by `npm run build:platform`, ADR 0008); `media/libav-vpe/` is the prebuilt WebAssembly decoder (do not hand-edit) |
| `test/host/`, `test/engine/` | Layers 1-2: Node tests. `node test/run.js unit engine` runs them |
| `test/sim/` | Layer 1 page simulator: today's page over fake decoders on a virtual clock, scripted cases and seeded walks (docs/TESTING.md, 1D) |
| `test/vscode/` | Layers 3-4: real VS Code on a hidden desktop (Windows). `cases/` are the scenarios |
| `test/subtitles`, `test/timestretch`, `test/inspect` | More Node unit tests that CI runs |
| `test/media/` | Test clips (Git LFS) and generators; licences in `test/media/LICENSES.md` |
| `docs/` | Public user docs, `PRODUCT.md` (product truth), `DESIGN.md` (look and UI tokens), `TESTING.md` (test truth), `RELEASING.md`, `REVIEW.md`, `adr/` (signed-off decisions) |
| `tools/`, `review.cmd`, `review.sh` | Maintainer helpers (`tools/mockup/` = reusable interactive UI mockup harness: real CSS/bar/state and the shared `media/player-ui.js` controller over a fake engine and host; `review.cmd` / `review.sh` = visible review profile; humans only) |
| `build/libav/` | Scripts that rebuild the WebAssembly decoder (Linux/WSL only; rarely needed) |
| `.private-context/` | Git-ignored maintainer notes, local only (see below) |

## Setup

Node 20+, Git, Git LFS (`git lfs pull` for test videos), ffmpeg and ffprobe on `PATH`, Python 3 on
Windows. Run `npm ci` from the repo root (and in fresh worktrees before `build:ui` or `verify:fast`).

## Tests

Strategy, layers and rules: [docs/TESTING.md](docs/TESTING.md). It is the source of truth; commands
live there and in [test/vscode/README.md](test/vscode/README.md), not here. If they disagree, fix
the docs. Quick reference:

```
npm run verify:fast                     # typecheck, dependency-cruiser, knip, syntax, personal-data, links
npm run arch:check                      # verify:fast + jscpd duplication scan
node test/run.js unit engine            # layers 1-2 (what CI runs), all cores
node test/run.js vscode                 # layer 3, Windows only, hidden desktop
node test/run.js vscode --grep <re>     # matching scenarios, cases or results
node test/run.js unit engine vscode --changed   # a hint only: by file name, usually picks everything
npm test                                # layers 1-3 (before a release, not before every merge)
```

**Choose your layer-3 scenarios yourself** (maintainer, 2026-11-21): before a merge run layers 1-2 as CI does
(`CI=true node test/run.js unit engine`) plus **1–3 targeted layer-3 scenarios** covering the exact behavior you changed — aim for **~5 minutes** on small fixes
and **10 minutes at most** on larger changes (use the "Known dependencies" table in `docs/TESTING.md` as a
guide, not a mandatory floor). List each chosen scenario with a one-line reason in your report or PR. Do not
run the whole layer just to be safe: only a release has to have everything working, and the full run before a
release catches what a merge missed. Rerun a single case or result with
`--grep "^scenario/case$"` or `--grep "^scenario/case/result$"`. Use `--rerun-failed` for failures in the
newest saved report. Avoid running layer 3 alongside CPU-intensive work.

Layer 4 (performance) runs only through `node test/run.js perf` (it holds the lock) and only
before releases or in performance work.

## Guard rails

- `.claude/settings.json` denies `git add` of `.private-context` and `git add -f`, and runs
  `tools/hooks/block-visible-launch.js` to block commands that open a visible VS Code or browser.
  Other agents: obey the same rule (`review.cmd` / `review.sh` is for humans; automated VS Code
  runs go only through the hidden-desktop runner in `test/vscode/`). When handing changes to a
  human to try out, always give a ready-to-run `review.cmd` / `review.sh` command targeting the
  exact branch/commit — include `--dirty` for uncommitted edits and any scenario flags needed to
  land straight on the change (e.g. `--first-run` for the setup guide, `--no-ffmpeg` for ffmpeg
  setup, `--link <preset>` for Remote-SSH; see [docs/REVIEW.md](docs/REVIEW.md)).
- CI runs gitleaks (secret scan of full history) and the personal-data check. Optional local hook:
  `git config core.hooksPath .githooks` (see [CONTRIBUTING.md](CONTRIBUTING.md)).

## Rules

- **Diagram + pushback before big edits**: before unscoped changes touching >2 files or a new UI
  surface, show a compact architecture/flow diagram (`.claude/skills/show-me/SKILL.md`) plus a
  "Reuses vs. Introduces" check (delegated briefs executing an approved ADR or explicit spec are
  already scoped). If you catch yourself duplicating a helper, adding imperative DOM/CSS
  syncing, or working around an `AGENTS.md` constraint, stop and flag it first.
- **Handoff & UX checklist**: whenever handing changes to a human to try out, always (1) name the
  changed files and branch/worktree, (2) give a complete, runnable `review.cmd` / `review.sh`
  command targeting that exact branch (`--dirty` if uncommitted, plus scenario flags like
  `--first-run` or `--no-ffmpeg`), and (3) show any open questions and copyable/visual UI inline
  in chat (never buried in a file). For VS Code / Electron webview quirks, check upstream VS Code
  issues and "Known VS Code platform limits" above before building diagnostic branches.
- **Fix the cause, not just the symptom**: every bug, review finding or surprising behaviour is a
  question about the design, not only about the line that failed. After the red → green fix, ask:
  - Is this one instance of a class? Look for the same pattern elsewhere and for the missing piece
    that let it happen (an unclear owner, scattered state, a duplicated helper, a silent failure).
  - What established practice would rule the whole class out, and are we using it?
  - How do mature, state-of-the-art players and tools solve the same problem, and what can we adopt
    or learn from them?
  Fix small systemic causes in the same change; propose larger ones (with a short design note or ADR
  draft) instead of rewriting unasked. Leave the code you touch cleaner and closer to the project's
  current conventions than you found it. When a lesson applies beyond this change, propose an
  update to this file, a skill or an automated check, and prune rules that no longer hold.
  Every fix report or PR says what the root cause was and what was done about it, or why it was a
  one-off.
- **Testing & red → green**: run single tests via `node test/run.js <layer> --grep <re>` (never bare
  `node test/host/...`). Bug fixes require a failing reproduction first (red → green); refactors lock
  observable public behavior first; never test internals or weaken/delete failing tests. Full rules:
  `.claude/skills/run-tests/SKILL.md` and [docs/TESTING.md](docs/TESTING.md#test-design-and-red-green-refactor).
- Do not run layer 4 or several VS Code instances while another run is active.
- **No personal data in tracked files, commits, PRs or issues**: no e-mail addresses, home-directory
  paths (`C:\Users\<name>`, `/home/<name>`), machine names, tokens, private notes. CI scans for it.
- Commit as the preconfigured identity (the GitHub noreply address); do not change `git config`.
  Do not push, merge or force-push unless asked.
- `README.md` is the only Marketplace and GitHub landing page: keep it short and user-facing; put
  detail in `docs/`. User-visible change = README/docs update plus a line under **Unreleased** in
  `CHANGELOG.md`. README claims and numbers must match a measured run.
- `docs/PRODUCT.md` is the product source of truth. A change that contradicts it needs the
  maintainer's decision first.
- **One look ([docs/DESIGN.md](docs/DESIGN.md))**: every floating surface uses the card tokens in `media/player.css`
  (background, blur, radius, shadow); no per-surface values, no new look-alike surfaces. Build new UI from the
  guide's building blocks first; a new message is a toast or a notice. `test/host/unified_css_test.js` fails on a card
  that sets its own values; change the token instead. The guide grows: when you find a drift it does not cover, settle
  it with the maintainer and add the rule (and a check where possible).
- **UI changes & 3-way separation**: keep **UI shell** (`media/ui/PlayerBar.tsx`, `media/player.css`,
  `media/compare.css`), **pure state** (`media/player-state.js`), and **decoder/host engine**
  cleanly separated (see [docs/TESTING.md](docs/TESTING.md)). Do not restyle or rearrange the
  player on your own. Always contribute UI/UX work to the reusable mockup harness
  (`tools/mockup/render.js`, UI wiring in `media/player-ui.js`, following
  `.claude/skills/ui-mockup/SKILL.md`), and open a PR or ask first.
- **Child processes**: run short-lived commands through `ProcessRunner` (`src/ts/process-runner.ts`, or `run()` in
  `src/ffmpeg.js`), never a bare `spawn`: it always settles, stops the whole tree and is disposed with the extension.
- Code: 2 spaces, LF, about 120 columns (`'use strict'` in legacy JS). New and rewritten modules
  use **strict TypeScript + OOP with deep, explicit interfaces** ([ADR 0005](docs/adr/0005-typescript-oop-and-headless-session.md)):
  small single-responsibility classes (`private`/`readonly` fields, constructor DI, `dispose()`),
  discriminated-union commands/events, zero `any` on public boundaries, and behavioral unit tests
  (delete internal-coupled legacy tests as modules are rewritten). Keep dependencies lean, and
  propose a dependency or build-system change whenever it clearly pays for itself. Put logic in
  small modules a Node test can load without VS Code or a browser.
- **No comments, except traps** (maintainer, 2026-11-30). Agents read every comment as context, and comments go
  stale. Allowed: a one-line trap next to code that breaks if "simplified" (a platform quirk, a measured number, a
  contract or invariant callers rely on), and JSDoc type annotations in legacy JS (`npm run typecheck` reads them).
  Prefer a failing test over a trap comment. No narration of what the code does, no history, no pointers to plans.
  Decisions go in `docs/adr/`, plans and notes in `.private-context/`. A wrong comment is deleted, not fixed.
- **Stale is a bug**: when you find a comment or doc that no longer
  matches the code, fix or delete it in the same change (or a follow-up commit on the branch).
  Delete outdated text rather than adding "update:" paragraphs on top.
- Test media must be openly licensed (no NC/ND) and credited in `test/media/LICENSES.md`;
  prefer generating clips.
- **Licences**: the extension is MIT; the bundled decoder is FFmpeg under LGPL 2.1+ (plus dav1d, zlib).
  Never bundle GPL or non-free ffmpeg builds or codecs; the decoder stays a replaceable, separate
  file set with its build definition (`media/libav-vpe/vpe-fragments.json`, `THIRD_PARTY_NOTICES.md`,
  [docs/licences.md](docs/licences.md)). Changing the decoder build needs the notices updated.
- Releases and publishing are the maintainers' decision ([docs/RELEASING.md](docs/RELEASING.md));
  merging a version bump in `package.json` to `main` publishes automatically (Publish workflow), so
  **version bumps happen only when the maintainer explicitly says so**: never change `version` in
  `package.json` / `package-lock.json` on your own, not even on a branch, and never run the workflow or tag.

## Commits, worktrees and PRs

- **Worktree isolation (keep the root checkout clean on `main`):** never run `git checkout -b` or
  edit feature/fix code in the root checkout (only small `AGENTS.md`/doc edits may commit straight
  to `main`). Always use your own fresh worktree (`t3_worktree_handoff` / `delegate_task` with
  `isolation: "worktree"` in T3 Code, or `git worktree add` when standalone). **Never `cd` into or
  reuse another task's worktree.**
- Branch `fix/<topic>` or `feat/<topic>` from `main`. Small commits, imperative subject ("Seek bar:
  keep the hover picture on release"), body says why. Fill in `.github/pull_request_template.md`:
  what and why, which tests you ran, checklist. CI (host tests on Linux and Windows, syntax check,
  `vsce package` dry run, personal-data and link checks) must pass. Say in the PR what you did not run
  (layer 3 needs a GPU and runs locally).
- **Clean up worktrees immediately:** as soon as a branch is merged into `main`, discarded (e.g.
  throwaway `diag/*`), or a delegated child's work is landed, remove its local worktree
  (`git worktree remove`; use `--force` only after verifying nothing but untracked `.githooks/*`
  remains), delete the merged local branch (`git branch -d`), and run `git worktree prune`. Never
  force-delete (`-D`) unmerged work.

## Public docs vs. private context

Keep tracked `docs/` lean and evergreen — **never** commit working notes, scratchpads, plans, or
reviews into `docs/` (do not recreate `docs/notes/` or `docs/review/`).

- **Tracked `docs/` (public, evergreen only):**
  - User documentation (`docs/features.md`, `docs/formats.md`, `docs/keys.md`, `docs/commands-and-settings.md`, `docs/remote.md`, `docs/ffmpeg.md`, `docs/urls.md`, `docs/faq.md`, `docs/performance.md`, `docs/privacy-and-security.md`, `docs/licences.md`, `docs/agents.md`, `docs/comparison.md`)
  - Maintainer source-of-truth specs (`docs/PRODUCT.md`, `docs/DESIGN.md`, `docs/TESTING.md`, `docs/RELEASING.md`, `docs/REVIEW.md`)
  - Signed-off architectural decisions (`docs/adr/`)
- **Git-ignored `.private-context/` (local only):**
  - Everything else: implementation plans, work-in-progress design notes, audits/reviews, test
    inventories, bug-hunt journals, research, competitor/SEO notes, before/after screenshots,
    handover, roadmap, environment notes, and drafts.

If `.private-context/` exists at the repo root, read its `README.md` and `AGENTS.md` (if present)
first. It is private: never copy, quote or summarise it into tracked files, commits, PRs, issues,
logs or chat shared outside this machine. If it is absent, work from the public docs only.

## Skills

Project skills live in `.claude/skills/<name>/SKILL.md` (auto-discovered by Claude Code; other
agents should read the relevant `SKILL.md` directly before running tests, debugging decode issues,
adding a format, releasing, updating docs, writing user-facing notices, building UI mockups,
explaining architectures visually, or auditing codebase health): `run-tests`, `reproduce-decode-bug`,
`add-format`, `release-checklist`, `update-docs`, `ui-notices`, `ui-mockup`, `show-me`, `arch-audit`.
