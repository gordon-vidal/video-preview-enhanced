# Copilot instructions

The instructions for every coding agent are in [AGENTS.md](../AGENTS.md) at the repository root
(Copilot reads it too); this file only repeats the essentials for features that read this file alone.

Strict TypeScript for new/rewritten modules (ADR 0005) and legacy JS elsewhere, keep dependencies
lean, never open a visible VS Code window or a browser, no personal data in tracked files, keep
working plans/notes in git-ignored `.private-context/` (never tracked `docs/`), update `CHANGELOG.md`
for user-visible changes and keep `README.md` short. Tests: [docs/TESTING.md](../docs/TESTING.md).
Product decisions: [docs/PRODUCT.md](../docs/PRODUCT.md).
