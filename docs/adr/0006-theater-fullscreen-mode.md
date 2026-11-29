# 0006: Theater fullscreen mode

- **Status:** Accepted

## Decision

- Theater replaces Zen Mode as the single player fullscreen implementation. VS Code?s F11 remains independent.
- Save a snapshot before overriding user settings at Global scope. On exit or crash recovery at activation, restore
  only values still matching the overrides. Each participating window refreshes its ownership every 10 seconds.
  Restore after the last live owner leaves or after all heartbeats expire. Keep failed restorations for retry.
- Serialize shared state changes between extension hosts using a lock and a committed copy in extension storage.
  The copy gives each host a current record even when its global-state cache has yet to receive the update.
- Reuse the player notice for first entry. Remember confirmation in global state and offer entry without remembering.

## Discussed & rejected

- Keeping Zen Mode as a second mode duplicates the fullscreen paths and relies on state unavailable to extensions.
- Workspace overrides would modify `.vscode/settings.json`.
- Unconditional startup reset would erase genuine user preferences.
- A wake lock is outside the scope of Theater.
- A modal on every entry interrupts a frequently used shortcut.
