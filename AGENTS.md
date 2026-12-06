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
| `src/` | Extension host (Node, CommonJS); strict-TS sources in `src/ts/` compile to `src/<name>.js` (`npm run build:host`) |
| `media/` | Webview viewer: `player-ui.js` UI controller, `player-state.js` pure state, `engine.js` |
| `media/page/`, `media/session/`, `media/platform/`, `media/ui/` | Strict-TS page root (composition), session core, engine host seam, UI components (bundled to `media/dist/`) |
| `ui/` | Svelte 5 UI package ([ADR 0010](docs/adr/0010-svelte-ui-stack-and-verifiers.md)) |
| `media/libav-vpe/` | Prebuilt WebAssembly decoder (do not hand-edit; rebuilt from `build/libav/`) |
| `test/` | Layers 1-2 (`host/`, `engine/`, `sim/` ...), layer 3 real VS Code (`vscode/`), clips in `media/` (Git LFS) |
| `docs/` | User docs, `PRODUCT.md`, `DESIGN.md`, `TESTING.md`, `RELEASING.md`, `REVIEW.md`, `adr/` |
| `tools/` | Checks, builds, mockup harness (`tools/mockup/`), hooks; `review.cmd` / `review.sh` are for humans only |

## Commands

```
npm ci                                            # Node 20+, Git LFS, ffmpeg on PATH; also in fresh worktrees
npm run build                                     # rebuild all 5 TS/UI bundles in parallel (--check to verify)
npm run verify:fast                               # typecheck, bundle checks, dependency-cruiser, knip, syntax, hygiene, links
node test/run.js unit engine                      # layers 1-2, what CI runs (CI=true before a merge)
node test/run.js vscode --thin --serve --grep <re>    # layer 3 on a hidden desktop, warm profile (Windows)
```

Strategy, layers and scenario choice: [docs/TESTING.md](docs/TESTING.md) and the `run-tests` skill. Before a merge:
layers 1-2 plus 1-3 targeted layer-3 scenarios (about 5 minutes, 10 at most), each named with a reason in the PR.
Never run bare `node test/host/...`, layer 4 or two VS Code runs at once.

## Rules

- **Worktrees:** work in your own fresh worktree, branch `fix/<topic>` or `feat/<topic>` from `main`; never edit
  feature code in the root checkout or reuse another task's worktree. Clean up merged work with `node tools/gc-worktrees.js --apply`.
- **No visible launches:** never open a visible VS Code or browser (`tools/hooks/block-visible-launch.js` provides a
  best-effort guard in Claude Code and Antigravity); layer 3 runs only through `test/vscode/`. Hand changes to humans with a runnable `review.cmd` / `review.sh`
  command for the exact branch (`--dirty`, scenario flags: [docs/REVIEW.md](docs/REVIEW.md)).
- **Private stays private:** no personal data (e-mails, home paths, machine names, tokens), internal codenames or
  `.private-context/` content in tracked files, commits, PRs or issues. Plans and notes go in `.private-context/`
  (git-ignored; read its `README.md` if present); tracked `docs/` stays evergreen.
- **Landing work & never publish:** no PR ceremony is needed by default (only open a PR for risky/large changes
  needing Linux CI first or when asked). Verified red→green bug fixes (reproduced failing, verified fixed with
  `verify:fast` + tests) and tasks the maintainer approves up front may be merged straight into `main`, pushed
  (`git push origin main`), and cleaned up (`node tools/gc-worktrees.js --apply`). Other work (features, refactors,
  UI changes) waits for maintainer approval before merging and pushing. Never change `version` in `package.json` /
  `package-lock.json` (merging a bump to `main` publishes), tag, force-push, or publish unless explicitly asked.
  Commit as the preconfigured identity.
- **Make references viewable:** always link every file, ADR, or doc you mention as a clickable path, and quote
  short files or decisions inline when asking for sign-off.
- **Code:** new and rewritten modules are strict TypeScript + OOP with explicit interfaces
  ([ADR 0005](docs/adr/0005-typescript-oop-and-headless-session.md)); formatting follows `.editorconfig`. Short-lived
  child processes go through `ProcessRunner` (`src/ts/process-runner.ts`), never a bare `spawn`.
- **Tooling & dependencies:** research what domain experts use first; prefer battle-tested libraries, off-the-shelf
  tools, and strict automated verifiers (compiler checks, real-browser component tests) over hand-rolled equivalents
  whenever they eliminate drift and let agents verify changes independently.
- **Harness hygiene:** never edit `AGENTS.md` or skills mid-task during feature/bug work; when corrected or blocked by
  a harness bug, append a 1-line note to the root checkout's `.private-context/harness-inbox.md` (find root via
  `git rev-parse --path-format=absolute --git-common-dir` parent). Save reusable ad-hoc probe/batch scripts to its
  `.private-context/scratch-tools/` (check there first) for periodic promotion via `harness-dream`.
- **No comments, except traps:** a one-line note where a "simplification" would break (platform quirk, measured
  number, invariant) and JSDoc types in legacy JS. Decisions go in `docs/adr/`.
- **Teardown:** anything a widget starts (listeners, timers, drags, pointer capture, open menus, animations, pending replies) must end itself when its own lifetime ends; test dispose mid-interaction with test/lib/teardown.js.
- **Fix root causes:** bug fixes start red (a failing test), then green; ask whether the bug is one of a class and
  fix small systemic causes in the same change. Every fix report says what the root cause was.
- **Anti-drift:** never hand-maintain lists of files, counts or ADRs in docs; link the folder or command. Stale
  text is a bug: delete it rather than patching on top.
- **Diagram first:** before unscoped edits touching more than 2 files or a new UI surface, show a compact diagram
  plus a "Reuses vs. Introduces" check (`show-me` skill).
- **Product and UI:** `docs/PRODUCT.md` is product truth (contradictions need the maintainer). One look:
  [docs/DESIGN.md](docs/DESIGN.md) card tokens in `media/player.css`. Keep UI shell, pure state and engine
  separate; UI work goes through the mockup harness (`ui-mockup` skill). Do not restyle the player unasked.
- **Docs:** `README.md` is the Marketplace page: short, measured claims only. User-visible change = docs plus a line
  under **Unreleased** in `CHANGELOG.md`.
- **Licences:** MIT extension, LGPL decoder; never bundle GPL or non-free codecs ([docs/licences.md](docs/licences.md)).
  Test media must be openly licensed and credited in `test/media/LICENSES.md`.

## Skills

Canonical location: `.agents/skills/<name>/SKILL.md` (mirrored to `.claude/skills/` via `node tools/sync-skills.js`, checked by `verify:fast`). Skill triggers are read directly from each skill's frontmatter.
