# 0006: Theater fullscreen mode

- **Status:** Accepted

## Decision

- Theater replaces Zen Mode as the single player fullscreen implementation. VS Code?s F11 remains independent.
- Save a snapshot before overriding user settings at Global scope. On exit or crash recovery at activation, restore
  only values still matching the overrides.
- Reuse the player notice for first entry. Remember confirmation in global state and offer entry without remembering.

## Discussed & rejected

- Keeping Zen Mode as a second mode duplicates the fullscreen paths and relies on state unavailable to extensions.
- Workspace overrides would modify `.vscode/settings.json`.
- Unconditional startup reset would erase genuine user preferences.
- A wake lock is outside the scope of Theater.
- A modal on every entry interrupts a frequently used shortcut.
