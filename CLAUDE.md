@AGENTS.md

Claude Code reads `AGENTS.md` only when there is no `CLAUDE.md`; the import keeps one source of truth.
Shared permissions and the guard hook: `.claude/settings.json` (Antigravity mirror: `.agents/hooks.json`).
Project skills live canonically in `.agents/skills/` and are synced to `.claude/skills/` via `node tools/sync-skills.js`.
