# Fullscreen in the video player

Press **F**, double-click the video, or use the **Fullscreen** button to enter Theater. The video fills the VS Code
window. **F11** independently toggles operating-system fullscreen, so you can use both together.

```text
Theater hides tabs and the status bar in all VS Code windows. It closes this window's side bars
and panel and adds a temporary entry to your settings.json. Press F or Esc to exit fullscreen in all windows.

[ Enter fullscreen ]  [ Once ]  [ Dismiss ]
```

**Enter fullscreen** remembers your choice for future entries. **Once** enters for this session. The close button
(**Dismiss**) and **Esc** cancel. While the video is playing, controls hide after 2.5 seconds of inactivity.
Mouse movement, keyboard input, or moving focus shows them again.

Press **F** or **Esc** to exit Theater in all windows. An open player menu or panel consumes **Esc** first.
Theater also exits when you close the last active player or switch to an editor outside the video player.
Switching between player tabs keeps it on. **Video Preview Enhanced: Exit Fullscreen** in the Command Palette
also restores the settings after a crash, even when no player is open.

Theater restores user settings that still have the values it applied. Any settings you edited during Theater
keep your changes. Reopen the side bars and panel through VS Code when you need them.
