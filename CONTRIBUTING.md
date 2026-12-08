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
npm run verify:fast           # typecheck, dependency and dead-code checks, syntax, personal data, links
node test/run.js unit engine  # layers 1-2, what CI runs
```

Run `npm run build` once, then press **F5** to start an Extension Development Host with your checkout, or try a branch in a throwaway profile
with `review.cmd <ref>` / `review.sh <ref>` ([docs/REVIEW.md](docs/REVIEW.md)).

## Where things are decided

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): the layers, the wire between host and webview, and the guardrails that enforce them.
- [docs/TESTING.md](docs/TESTING.md): test layers, commands and what to run before a pull request.
- [docs/PRODUCT.md](docs/PRODUCT.md): product behaviour. [docs/DESIGN.md](docs/DESIGN.md): look and UI tokens.
- [docs/adr/](docs/adr/): signed-off architecture decisions.

## Pull requests

Branch `fix/<topic>` or `feat/<topic>` from `main`, keep commits small with an imperative subject, and fill in the
template. User-visible changes update `README.md` or `docs/` and add a line under **Unreleased** in `CHANGELOG.md`.
Do not change `version` in `package.json`: a version bump on `main` publishes a release. Contributions are licensed
under the project's [MIT licence](LICENSE).
