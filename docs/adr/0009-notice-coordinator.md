# 0009: One NoticeCoordinator for the host's notifications

- **Status:** Signed off by maintainer (2026-12-06)
- **Builds on:** [0005](0005-typescript-oop-and-headless-session.md)

## Decision

- **One `NoticeCoordinator` per extension host** (strict TypeScript, `src/ts/notices/`) shows every notification the
  host raises on its own: the ffmpeg setup prompt (`SetupPrompt`), the GPU test offer and the NVENC driver notice.
  Callers `request()` a typed notice; nothing else calls `show*Message` for them. One notice on screen at a time.
- **Each notice is a spec:** priority, key, eligibility, text and actions, stored record, action. Priority order:
  something works worse now (NVENC driver) › setup (ffmpeg prompt) › tips (GPU test); same class: oldest first.
- **Every blocking state ends on its own:** a toast that VS Code hides into the notification centre gives no signal,
  so "showing" ends after a focused-window budget (taken from VS Code's own popup timeouts) and frees the slot. Eligibility is checked
  again before showing and when an answer arrives; × is an answer value (`closed`), and a late answer never overwrites
  a newer one.
- **Re-asking replaces, never stacks:** the ffmpeg prompt asks on every newly opened video until answered; VS Code
  closes an identical earlier notification, and the replaced one stores nothing.
- **Answers are stored per machine** (`HostContext`: this computer, each WSL distro, each remote host); existing keys
  and shapes stay readable and unchanged.
- **Out of scope:** replies to the user's own commands, modal confirmations and progress (the user waits for them),
  and the in-player notices and toasts (one owner per tab already, ADR 0005). No overall per-session limit.

## Why

- Each notice kept its own pending flag; a hidden toast never settles, so its flag silenced later notices. One owner
  with bounded states removes that class of bug, and a new notice is one spec instead of another flag.

## Discussed & rejected

- **Keep per-notice flags:** the stuck-pending bug is built in and grows with each notice.
- **Only VS Code's own queue:** no order or dedupe between our notices, and no "Don't Show Again" scoped per machine.
- **A notice centre inside the player:** needs an open tab, and host facts (driver, remote ffmpeg) concern every tab.
