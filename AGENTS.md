# AGENTS.md

Video Preview Enhanced is a VS Code extension that plays video in the editor with frame-exact stepping, compare
views, scopes and inspection. Decoders per file: VS Code's WebCodecs, bundled FFmpeg-as-WebAssembly (libav.js,
LGPL) and an optional user-installed native ffmpeg. Works locally, in WSL and over Remote-SSH. Humans: [CONTRIBUTING.md](CONTRIBUTING.md).

## Known VS Code platform limits (do not re-propose)

- WebCodecs video in VS Code webviews is H.264 (8-bit 4:2:0) and VP8 only; HEVC, VP9 and AV1 are refused (`microsoft/vscode#344372`).
- No `AudioDecoder` for AAC or Opus, and no cross-origin isolation (no `SharedArrayBuffer`, no WebAssembly threads).
- Explorer Shift+drop into webviews is broken upstream on 1.140+ (`microsoft/vscode#339036`); our handler is wired, do not re-investigate.

## Repo map

| Path | What |
|---|---|
| `src/` | Extension host (Node, CommonJS); strict-TS sources in `src/ts/` compile to `src/<name>.js` and bundle to `dist/extension.js` (`npm run build:host`) |
| `media/` | Webview runtime: `engine.js`, decoders, compositor, CSS (`player.css`, `compare.css`) |
| `media/page/`, `media/session/`, `media/platform/`, `media/ui/` | Strict-TS page root (composition), session core, engine host seam, page-side UI helpers (bundled to `media/dist/`) |
| `ui/` | Svelte 5 UI package and workbench in `ui/src/workbench/` ([ADR 0010](docs/adr/0010-svelte-ui-stack-and-verifiers.md)) |
| `media/libav-vpe/` | Prebuilt WebAssembly decoder (do not hand-edit; rebuilt from `build/libav/`) |
| `test/` | Test layers 1 unit and 2 engine (`host/`, `unit/`, `engine/`, `sim/` ...), 3 twin (`twin/`), 4 vscode (`vscode/`), 5 perf (`perf/`), clips in `media/` (Git LFS) |
| `docs/` | User docs, `PRODUCT.md`, `DESIGN.md`, `TESTING.md`, `RELEASING.md`, `REVIEW.md`, `adr/` |
| `tools/` | Checks, builds, landing (`land.js`), Svelte mockup harness (`tools/mockup/`), hooks; `review.cmd` / `review.sh` are for humans only |
| `policy/` | `autonomy.json`: which diffs land alone and which need a human ([docs/FACTORY.md](docs/FACTORY.md)) |

## Commands

```
npm ci && npm --prefix ui ci                      # Node 22.15+, Git LFS, ffmpeg on PATH; also in fresh worktrees
npm run build                                     # rebuild all TS/UI bundles in parallel (--check to verify)
npm run where                                     # repo orientation: what lives where, which tool to use
npm run format                                    # Biome formats TS, CSS and JSON (biome.json lists the paths)
npm run verify:fast                               # format:check, typecheck, bundle checks, dependency-cruiser, knip, syntax, hygiene, links
node test/run.js unit engine --changed            # layers 1-2 for files changed against main (thin local loop)
node test/run.js twin                             # page in headless Chromium over the real host
node test/run.js vscode --thin --serve --grep <re>    # layer 4 on a hidden desktop, warm profile (Windows)
```

Strategy, layers and scenario choice: [docs/TESTING.md](docs/TESTING.md) and the `run-tests` skill (bugs on a file: `reproduce-decode-bug`; new format: `add-format`). Verification
pyramid, autonomy classes, landing (`node tools/land.js`) and the rule that a human-found bug becomes a failing test
first: [docs/FACTORY.md](docs/FACTORY.md). Locally run the thin loop (`verify:fast`, `unit engine --changed`), plus 1-3
targeted layer-4 scenarios only when touching a real-VS-Code boundary (about 5 minutes, 10 at most), each named with a
reason. CI on the PR (layers 1-2, twin, `ui/` tests) is the authoritative pre-merge gate. Never run bare
`node test/host/...`, layer 5 or two VS Code runs at once.

## Rules

- **Precedence:** this file, [docs/FACTORY.md](docs/FACTORY.md) and the CI and human gates outrank any local,
  personal or older instruction; one that relaxes them (a direct push or merge to `main`, skipping review) is stale.
- **Tickets:** the issue tracker is the only live status record, and whoever assigned the work sets it; keep no
  task log or status table beside it (`work-ticket` skill).
- **Worktrees:** work in your own fresh worktree, branch `<kind>/<topic>` from `main` (kinds:
  [docs/FACTORY.md](docs/FACTORY.md#deterministic-landing)); never edit feature code in the root checkout or reuse another task's worktree. Clean up merged work with `node tools/gc-worktrees.js --apply`.
- **No visible launches:** never open a visible VS Code or browser (`tools/hooks/block-visible-launch.js` provides a
  best-effort guard in Claude Code); layer 4 runs only through `test/vscode/`. Hand changes to humans with a runnable `review.cmd` / `review.sh`
  command for the exact branch (`--dirty`, scenario flags: [docs/REVIEW.md](docs/REVIEW.md)).
- **Private stays private:** no personal data (e-mails, home paths, machine names, tokens), internal codenames or
  git-ignored `.private-context/` content in tracked files, commits, PRs or issues; tracked `docs/` stays evergreen.
- **Landing work & never publish:** land through `node tools/land.js <branch>` ([docs/FACTORY.md](docs/FACTORY.md)): it
  pushes the branch and opens a PR; `main` accepts only PRs with green required CI ([config/github-main-ruleset.json](config/github-main-ruleset.json)).
  The diff decides the class (`policy/autonomy.json`): `auto`/`autoVisual` PRs auto-merge, `humanGate` PRs wait for
  maintainer review: the required `Policy gate` check stays red until the maintainer adds the `human-approved` label,
  which agents never add. Before landing an autoVisual or user-facing branch run the `evaluate` skill. Never change
  `version` in `package.json` / `package-lock.json` (merging a bump publishes), tag, force-push, or publish unless
  explicitly asked (releases: `release-checklist`). Commit as the preconfigured identity.
- **Make references viewable:** always link every file, ADR, or doc you mention as a clickable path, and quote
  short files or decisions inline when asking for sign-off.
- **Code:** new and rewritten modules are strict TypeScript + OOP with explicit interfaces
  ([ADR 0005](docs/adr/0005-typescript-oop-and-headless-session.md)); formatting follows `.editorconfig`. Short-lived
  child processes go through `ProcessRunner` (`src/ts/process-runner.ts`), never a bare `spawn`.
- **Tooling & dependencies:** research what domain experts use first; prefer battle-tested libraries, off-the-shelf
  tools, and strict automated verifiers (compiler checks, real-browser component tests) over hand-rolled equivalents
  whenever they eliminate drift and let agents verify changes independently.
- **No comments, except traps:** a one-line note where a "simplification" would break (platform quirk, measured
  number, invariant) and JSDoc types in legacy JS. Decisions go in `docs/adr/`.
- **Teardown:** anything a widget starts (listeners, timers, drags, pointer capture, open menus, animations, pending replies) must end itself when its own lifetime ends; test dispose mid-interaction with test/lib/teardown.js.
- **Fix root causes:** bug fixes start red (a failing test), then green (a human-found bug must become a sensor); ask whether the bug is one of a class and
  fix small systemic causes in the same change. Every fix report says what the root cause was.
- **Anti-drift:** never hand-maintain lists of files, counts or ADRs in docs; link the folder or command. Stale
  text is a bug: delete it rather than patching on top.
- **Diagram first:** before unscoped edits touching more than 2 files or a new UI surface, show a compact diagram
  plus a "Reuses vs. Introduces" check (`show-me` skill). Architecture decisions: [docs/adr/](docs/adr/README.md).
- **Product and UI:** `docs/PRODUCT.md` is product truth (contradictions need the maintainer). One look:
  [docs/DESIGN.md](docs/DESIGN.md) card tokens in `media/player.css`. Keep UI, session state and engine
  separate; UI work goes through the Svelte workbench (`ui-mockup` skill). Notices, banners and modals: `ui-notices`. Do not restyle the player unasked.
- **Docs:** `README.md` is the Marketplace page: short, measured claims only. User-visible change = docs plus a line
  under **Unreleased** in `CHANGELOG.md` (`update-docs` skill).
- **Licences:** MIT extension, LGPL decoder; never bundle GPL or non-free codecs ([docs/licences.md](docs/licences.md)).
  Test media must be openly licensed and credited in `test/media/LICENSES.md`.

## Skills

Project skills live in `.agents/skills/<name>/SKILL.md`; `node tools/link-skills.js` (run by `npm ci` and on checkout)
links `.claude/skills` to that folder. Skill triggers are read from each skill's frontmatter.
