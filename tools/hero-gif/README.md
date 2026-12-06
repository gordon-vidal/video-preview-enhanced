# README images

Makes every picture in `media/marketing/` in one style: the real player UI (`tools/mockup`) over pre-decoded
*Tears of Steel* frames, inside a drawn VS Code window, rendered frame by frame on a virtual clock in headless Edge or
Chrome. Nothing here ships in the extension.

```
node tools/hero-gif/make.js                 # all images
node tools/hero-gif/make.js remote compare  # some of them
node tools/hero-gif/make.js hero --stills   # one frame in 8 to .cache/hero-frames/, no GIF
```

| Image | Timeline / panels | Shows |
|---|---|---|
| `hero.gif` | `mockup/hero-timeline.js` | Open from the Explorer with sound, seek previews, stepping, Start Compare into a Split Wipe, then quick shots |
| `remote-ssh.gif` | `mockup/remote-timeline.js` | A file on the server: plays at once, Live chip and info card, seeks that feel local |
| `compare.gif` | `mockup/compare-timeline.js` | Grid, Spotlight, Split Wipe, zoom together, steps in sync |
| `everyday.jpg` | `mockup/stills.js` | Subtitles, folder rail, a frame link from a terminal |
| `pro-tools.jpg` | `mockup/stills.js` | Scopes and Codec X-ray, cropped from screenshots of the real player |

Rerun after a UI change: the pages load the current CSS, bar and `media/player-ui.js`.

- **One annotation system:** `mockup/stage.js` owns the captions (title plus a blue sub-line), the cursor, click rings,
  key chips and highlight boxes, and the camera (`focus` follows the cursor, `look` holds a point). Timelines only
  script what happens when; the stills use the same type and colours.
- **First run:** downloads the official *Tears of Steel* 1080p release (about 540 MB) into `tools/hero-gif/.cache/`
  (git-ignored), or set `HERO_TOS` to a local copy. Two screenshots of the real player (Scopes, Codec X-ray) are taken in
  hidden VS Code through `test/vscode/screenshot.js`; run `node test/vscode/get_code.js` first or set `HERO_CODE` to a
  `Code.exe`.
- **Needs:** ffmpeg on `PATH`, Edge or Chrome (`HERO_BROWSER` to override), and gifsicle (from `PATH`, else
  `npx gifsicle@5.3.0`).
- **Storyboard:** one story per GIF, nothing shown twice; the hero gives the breadth, each section GIF goes deep on one
  job. Captions are a short verb phrase, each beat at least 1.5 s. Check a change with `--stills` before a full render.
- **Size:** keep `hero.gif` under 8 MB and the others under about 4.5 MB. The lossy gifsicle pass halves a GIF; each second of
  footage costs about 0.45 MB.
- **Footage:** credits in [docs/licences.md](../../docs/licences.md). Change clips only to openly licensed ones (no NC / ND).
