# README images

Makes every picture in `media/marketing/` from the real Svelte player: the extension host and the player page run in the
webview twin (`test/twin/`), headless Edge or Chrome records them inside a drawn VS Code window, frame by frame on the
wall clock, with a cursor, key chips and captions on top. Nothing here ships in the extension.

```
node tools/hero-gif/make.js                 # all images
node tools/hero-gif/make.js remote compare  # some of them
node tools/hero-gif/make.js hero --stills   # preview MP4 and contact sheet only, no GIF
node tools/hero-gif/make.js shots           # redo the full-window pictures the hero cuts to
```

| Image | Source | Shows |
|---|---|---|
| `hero.gif` | `timelines/hero.js` | Open from the Explorer, seek previews, stepping, Start Compare into a Split Wipe, quick shots |
| `remote-ssh.gif` | `timelines/remote.js` | 4K HEVC under a simulated Remote-SSH window: real Live transcode, Quality chip, Info card, local-feeling seeks |
| `compare.gif` | `timelines/compare.js` | Four videos in a grid, Spotlight, Split Wipe, zoom together, synced steps |
| `everyday.jpg`, `pro-tools.jpg` | `lib/stills.js` | Subtitles, folder sidebar, a frame link; the waveform scope and Codec X-ray |

- **Real UI:** nothing is mocked in the player. Compare, Scopes, X-ray, subtitles and the Live transcode run for real; the
  stage only draws the VS Code window (`lib/window.js`, Dark Modern values for the `--vscode-*` variables) and the annotations
  (`lib/stage-client.js`). Setup between two shots (starting a Compare) is cut out of the recording (`Recorder.cut`).
- **First run:** downloads the official *Tears of Steel* 1080p release (about 540 MB) into `.cache/` (git-ignored), or set
  `HERO_TOS` to a local copy, and encodes the excerpt clips the player opens.
- **Needs:** ffmpeg on `PATH` (the remote GIF runs its native Live transcode), Edge or Chrome (`HERO_BROWSER` to override;
  the bundled Chromium has no H.264 and plays slower than real time), `npm --prefix ui ci`, and gifsicle (from `PATH`, else `npx gifsicle@5.3.0`).
- **Check:** `out/` (git-ignored) holds a preview MP4 and a contact sheet per GIF; look at them before committing.
- **Size:** about 5 MB per GIF at 10 fps and 720 px, then a lossy gifsicle pass.
- **Footage:** credits in [docs/licences.md](../../docs/licences.md). Change clips only to openly licensed ones (no NC / ND).
