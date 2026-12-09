## What and why

<!-- What does this change, and why? Link the issue: "Fixes #123". -->

## How it was tested

<!-- Which tests you ran (see docs/TESTING.md), and what you checked by hand: OS, VS Code version, files / decoders. -->

- [ ] `npm run verify:fast` and `node test/run.js unit engine` (layers 1-2; `npm test` also runs layers 3-4)
- [ ] Other Node tests touched by the change (`test/subtitles`, `test/timestretch`, `test/inspect`, ...)
- [ ] Real VS Code scenarios covering the change (`test/vscode`, Windows), or checked by hand in the Extension Development Host

## Checklist

- [ ] `CHANGELOG.md` has a line under **Unreleased** for user-visible changes
- [ ] `README.md` / `docs/` updated if behaviour, settings or claims changed
- [ ] No new runtime dependencies; any new test media is openly licensed and credited in `test/media/LICENSES.md`
