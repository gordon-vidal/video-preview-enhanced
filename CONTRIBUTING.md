# Contributing to Video Preview Enhanced

Bug reports, format samples that play wrong, and pull requests are welcome. By taking part you agree to the
[Code of Conduct](CODE_OF_CONDUCT.md). Security problems go through [SECURITY.md](SECURITY.md), not public issues.

Report a problem with the [issue template](https://github.com/gordon-vidal/video-preview-enhanced/issues/new/choose):
VS Code version, OS, local or remote, the decoder shown in ⓘ About this video, the output of
**Video Preview: Show Log**, and `ffprobe -hide_banner <file>`.

## Setup

You need Node.js 22.15+, Git with [Git LFS](https://git-lfs.com) (`git lfs pull` fetches the test videos), and ffmpeg
and ffprobe on `PATH` (plus Python 3 on Windows).

```
npm ci
npm --prefix ui ci            # the Svelte UI package has its own lockfile; npm ci at the root does not install it
npm run format                # Biome formats TypeScript, CSS and JSON (paths in biome.json)
npm run verify:fast           # format check, typecheck, dependency and dead-code checks, syntax, personal data, links
node test/run.js unit engine  # layers 1-2, what CI runs (layers: 1 unit, 2 engine, 3 twin, 4 vscode, 5 perf)
```

`npm ci` also points `core.hooksPath` at `.githooks` (personal-data and secret scan before each commit) unless you already set a hooks path of your own.

Run `npm run build` once, then press **F5** to start an Extension Development Host with your checkout, or try a branch in a throwaway profile
with `review.cmd <ref>` / `review.sh <ref>` ([docs/REVIEW.md](docs/REVIEW.md)).

## Where things are decided

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): the layers, the wire between host and webview, and the guardrails that enforce them.
- [docs/TESTING.md](docs/TESTING.md): test layers, commands and what to run before a pull request.
- [docs/PRODUCT.md](docs/PRODUCT.md): product behaviour. [docs/DESIGN.md](docs/DESIGN.md): look and UI tokens.
- [docs/adr/](docs/adr/): architecture decisions (accepted, with the superseded ones marked).

## How this repo is built

Most code here is written with AI agents, and trust comes from verification rather than from reading every line.
New and rewritten modules are strict TypeScript with explicit interfaces ([ADR 0005](docs/adr/0005-typescript-oop-and-headless-session.md)).
Every change passes a verification pyramid, cheapest signal first: static checks and boundary rules, unit and engine
tests in Node, the webview in headless Chromium, and real VS Code on a hidden desktop ([docs/TESTING.md](docs/TESTING.md)).
A bug a human finds becomes a failing test before it is fixed, and a branch is reviewed by a separate agent or person
that did not write it. Work lands through pull requests whose required CI checks must pass; a policy file decides which
diffs merge on their own and which wait for the maintainer ([docs/FACTORY.md](docs/FACTORY.md)).

### Type checking

The root installs two TypeScript packages until typescript-eslint supports TypeScript 7.1. `@typescript/native` is
TypeScript 7, the native compiler: every `tsc` run (the `typecheck:*` tasks of `verify:fast`, also `npm run typecheck:all`, and Vitest's typecheck) uses
it. `typescript` is an alias for TypeScript 6, kept only as the compiler API for everything that loads
`require('typescript')`, such as typescript-eslint, dependency-cruiser and our `tools/` (including `npm run typecheck`, whose JSDoc checks
rely on `strict: false` in `config/tsconfig.check.json`); TypeScript 7.0 has no such API. `ui/` stays on plain TypeScript 6 because svelte-check does not support 7 yet.
[test/vitest/toolchain.test.ts](test/vitest/toolchain.test.ts) fails if npm links the wrong `tsc` or the API moves to 7.0.

## Pull requests

Branch `<kind>/<topic>` from `main` (`fix`, `feat` and the other [kinds](docs/FACTORY.md#deterministic-landing)),
keep commits small with an imperative subject, and fill in the template. Without write access, open the pull request
from your fork; CI and the Policy gate run on it and the maintainer reviews and merges. Agents with write access land through
`node tools/land.js <branch>` after an independent review ([docs/FACTORY.md](docs/FACTORY.md#deterministic-landing)).
User-visible changes update `README.md` or `docs/` and add a line under **Unreleased** in `CHANGELOG.md`.
Do not change `version` in `package.json`: a version bump on `main` publishes a release. Contributions are licensed
under the project's [MIT licence](LICENSE).
