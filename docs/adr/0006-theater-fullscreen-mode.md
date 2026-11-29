# 0006: Theater fullscreen mode

- **Status:** Accepted

## Decision

- Theater replaces Zen Mode as the single player fullscreen implementation. F11 toggles window fullscreen independently.
- Save the originals in the application-scoped Global setting `videoPreviewEnhanced.fullscreen.saved` before any
  override. Local and Remote-SSH windows read the same setting. A joining window applies missing overrides without
  replacing the original snapshot.
- Exit in any window restores values still matching the overrides and clears the shared setting. Keep failed
  restorations for retry. After a crash, an active player can exit with F or Esc. **Exit Fullscreen** also works
  without a player. Activation alone leaves the shared setting in place.
- Reuse the player notice for first entry. Remember confirmation in global state and offer entry without remembering.

## Discussed & rejected

- Per-window heartbeat ownership split local and Remote-SSH state, expired live sessions during sleep, and could
  leave an incomplete entry after a crash. Its lock could collide with another service or fail on unwritable storage.

- Keeping Zen Mode as a second mode duplicates the fullscreen paths and relies on state unavailable to extensions.
- Workspace overrides would modify `.vscode/settings.json`.
- Unconditional startup reset would erase genuine user preferences.
- A wake lock is outside the scope of Theater.
- A modal on every entry interrupts a frequently used shortcut.
