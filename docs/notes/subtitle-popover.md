# Subtitle popover and overlay

The CC button anchors the Subtitles popover. The same track list and controls appear under Settings > Subtitles.
The Settings page includes a Back from Subtitles button and offers Load subtitle file when the clip has no tracks.

```text
                Picture
         Centered subtitle cue
                          +----------------------+
                          | Off / track choices  |
                          | Load subtitle file   |
                          | Size      - 100% +   |
                          | Background Outline Box|
                          | Delay       - 0 ms + |
                          +----------------------+
                                      CC
```

The bottom text region moves up while the CC popover overlaps the picture. Size and Background changes in a gap
show a temporary Subtitle preview. Picture subtitle tracks keep their authored positions and disable look controls.
The Size and Delay groups provide Down, Up and Reset buttons with accessible labels. The track list is a Subtitles
radio group and Outline and Box announce their pressed state. Press C to toggle, V to cycle, G or H to adjust delay,
or Escape to dismiss the popover.

Run `node tools/mockup/render.js --scenario subtitles --out subtitle-mockup.html` for a demo with styled cues
followed by a silent gap. The mockup feeds a sidecar into the same session, panel and overlay as the player.
