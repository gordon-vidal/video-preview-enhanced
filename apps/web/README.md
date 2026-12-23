# apps/web

The static site at [vekplayer.com](https://vekplayer.com), served by Cloudflare as static files. `/` is a landing page
with no script; `/frame-by-frame-player` is the same player page as the VS Code extension, run entirely in the browser.
Videos never leave the browser.

- **Composition root:** [`src/main.ts`](src/main.ts) boots the page with `WebPagePlatform` and `BlobEngineHost`. It
  reads those classes from the page bundles in `media/dist/` (loaded in [`media/page-manifest.json`](../../media/page-manifest.json)
  order) and imports their types only, so no engine, session or platform code is copied here.
- **Static site:** [`tools/build-web.js`](../../tools/build-web.js) assembles `dist/` from the package inventory the
  VSIX check also reads ([`src/ts/package-inventory.ts`](../../src/ts/package-inventory.ts): the page document's assets
  from [`media/page-manifest.json`](../../media/page-manifest.json), the decoder and its workers from
  [`src/ts/decoder-assets.ts`](../../src/ts/decoder-assets.ts), the LGPL notice, licence and build definition, and the
  project licences) and renders the player's page with the extension's own page document. The web policy (URLs from
  the site root, `/media/...`, so a page works at any path; no editor host) lives in `tools/build-web.js` only. [`src/start.ts`](src/start.ts) boots the page and
  reports `<html data-vpe-web="ready">` (or `failed`); [`test/web/smoke.js`](../../test/web/smoke.js) serves `dist/`
  with `_headers` in headless Chromium and checks that start, the mounted page and that the head's four early decoder
  fetches finish with complete bodies, then turns each check red with a missing start script, page bundle or
  WebAssembly and a WebAssembly slower than the bound. No test media is copied.
- **Routes:** the player's page is staged twice, as `frame-by-frame-player.html` and `frame-by-frame-player/index.html`:
  Cloudflare answers `/name` from the first and `/name/` from the second, and with the folder alone it would redirect
  `/name`, the canonical address, to `/name/`. Both carry the same canonical link. `tools/build-web.js` also writes
  `sitemap.xml` and `robots.txt`; a new page is a route there, in the sitemap and in the header.
- **Landing page:** [`src/landing.html`](src/landing.html) and [`src/landing.css`](src/landing.css), on top of
  `site.css` and the theme's tokens alone. Its policy allows no script. It shows only tools that
  exist. The first screen
  has one action, the button that opens the player; the picture beside it is an annotated figure and not a link. Up to
  960 px wide it is flat, under the button, and its two labels are a plain list.
- **Pictures of the player:** `src/player-preview.webp`, `src/player-preview-narrow.webp` (700 px and less) and
  `src/og-preview.jpg` (`og:image` on both pages) are captures by
  [`tools/shoot-web-preview.js`](../../tools/shoot-web-preview.js); run it again when the player's look changes. The
  film in them is *Tears of Steel*, (CC) Blender Foundation | mango.blender.org, CC BY 3.0, cropped and re-encoded
  ([`test/media/LICENSES.md`](../../test/media/LICENSES.md)); the landing page credits it under the picture.
- **Footer:** both pages share [`src/footer.html`](src/footer.html).
- **One search per page:** `/` is about the brand and playing local files, and holds privacy, formats and VS Code;
  `/frame-by-frame-player` is about stepping and links to those sections instead of repeating them. The landing page's
  JSON-LD names the web app and the extension's source code with one author and no other tie between them.
- **Page layout:** `tools/build-web.js` puts the site header first (destinations only: never a file action, file name or
  setting, never a link to a page not built yet), then [`src/player.html`](src/player.html), which holds the hero, the
  framed `#vpe-svelte` and the reading sections, and adds the title, description, canonical, Open Graph and JSON-LD head
  (a `WebPage` about the app, and a `FAQPage` read from the page's own FAQ entries, so the two cannot differ). The site is
  branded **VEK Player**; **Video Preview Enhanced** names the VS Code extension only. The mark and the tab
  icon are the extension's icon, [`media/icon.svg`](../../media/icon.svg), copied as is; the colours are in `site.css`. It sets
  the web theme (`vpe-theme-web-dark` from [`ui/src/styles/tokens-web.css`](../../ui/src/styles/tokens-web.css)) on
  `<html>`. [`src/file-bar.ts`](src/file-bar.ts) is the player's file bar, inside the frame above the player: empty, its
  one "Open video…" button sits centred over the stage; loaded, the file's name sits beside it and is cut short before
  the button. [`src/site.css`](src/site.css), staged as is, lays the page out: with no file the hero and the frame share
  the first screen; with one the frame takes all of it below the header; in the player's own fullscreen (F, `body.maxi`,
  answered by the web host) it fills the window. [`src/file-drop.ts`](src/file-drop.ts) opens a file dropped anywhere on
  the page. [`src/page-scroll.ts`](src/page-scroll.ts) leaves the scrolling keys to the browser while the player is empty
  or mostly out of view. [`test/web/precision-page.js`](../../test/web/precision-page.js) checks the header in every
  state, both widths, and the bar's cancel, failure and pagehide.
- **Opening a file:** [`src/local-file-host.ts`](src/local-file-host.ts) is the web host. The "Open video…" button
  (keyboard-reachable, in the file bar right after the header's links) opens the browser's file chooser and hands it a `File`, which it keeps in `WebClipFiles` under the clip's id, and once the page is ready it sends the
  session state the extension's host sends (one clip, its name and size). A later file, and the rollback after one that
  cannot play, is the same session state for that clip alone: the one tile takes it at frame 0, paused. The file that played before is
  kept until the new clip's decoder reports its first picture (`BlobEngineHost`'s `playing` report); if it reports
  `cannotPlay` instead, the previous clip comes back at its last `pos` (a `goto`) and a status in the file bar says why (a live region that stays mounted, with a Dismiss button). Each decoder reads its file through
  `BlobEngineHost`; the file and its name never leave the tab. The page reads the classic scripts' modules through
  `VpeUnified.browserWidgets`, as the extension's page does. [`test/web/local-session.js`](../../test/web/local-session.js)
  (also run by `npm run test:web`, after the smoke test) opens through that button, by pointer and by Tab then Enter or
  Space, numbered clips it makes with ffmpeg in a temporary folder (H.264 through WebCodecs, MPEG-4 Part 2 through the
  WebAssembly decoder) and reads each frame number off the screen while it steps, plays, pauses and jumps to both
  ends. [`test/web/file-replacement.js`](../../test/web/file-replacement.js) replaces one clip with another across both
  decoders, cancels the chooser while paused and playing, and opens a file that cannot play between two that can; it
  also checks that no request names a file or carries a body and that no file name is stored. WebCodecs needs a secure
  context: `localhost` or HTTPS.
- **Browser host:** `WebPagePlatform`'s capabilities (`WEB_BROWSER`) are the session's: no folder, native ffmpeg,
  Live transcode or Compare (`maxVideos: 1`) and no host commands (`hostCommands: false`: settings page, Open video
  URL…, system player, A–B exports), so the shared page leaves those actions out. A browser without
  `navigator.deviceMemory` gets the small-device memory budget of [`media/engine/mem-budget.ts`](../../media/engine/mem-budget.ts).
  [`test/web/hardening.js`](../../test/web/hardening.js) checks both, 360×640 to 1280×800 layouts and focus, that
  reserved browser shortcuts pass through, real sound after Play, a seek, a loop and a replacement, rapid A→B→C picks,
  and that no file name reaches a request, the console, storage, IndexedDB, CacheStorage, a cookie or the address.
- **Hover preview:** the shared seek bar's hover picture is the extension's (`media/thumbs.js` behind the page's
  `drawPreview`); the canvas says `data-pending` until a decoded picture of the pointed place is drawn, then
  `data-painted` with that picture's `data-frame`. [`test/web/hover-preview.js`](../../test/web/hover-preview.js)
  reads the number off the preview canvas: pending while the preview decoder cannot start, about 25 % and 75 % with the
  stage on frame 0, a fast sweep that settles on its last place, and a replacement under a still pointer.
- **Detail ruler:** `WEB_BROWSER` sets `detailRuler: true`, so the shared shell mounts
  [`ui/src/precision/DetailRuler.svelte`](../../ui/src/precision/DetailRuler.svelte) under the stage while the bar is
  docked. The extension sets `false` and keeps its layout. The ruler only seeks the session (`seekFrame`): while
  paused it shows the requested frame, while playing the clock's time. A drag's fractional position stays local to
  the gesture. Its geometry (scale bounds, ticks, label thinning, drag anchoring, keys, height) is the pure
  [`ui/src/lib/detailRuler.ts`](../../ui/src/lib/detailRuler.ts). [`test/web/detail-ruler.js`](../../test/web/detail-ruler.js)
  reads numbered pictures off the screen while it zooms, drags, clicks, steps by keys, resizes at 420×720 and
  1280×800 and replaces the clip.
- **Precision navigation:** the ruler's row below,
  [`ui/src/precision/PrecisionNav.svelte`](../../ui/src/precision/PrecisionNav.svelte), edits the position as a time
  or frame, jumps 10 frames, 1 s or 5 s (Shift+arrow on the ruler uses the same size) and undoes the last deliberate
  seek. The ruler owns the seek history and keys it by the clock clip, so a replacement starts empty; single-frame
  steps are not recorded. Parsing, jumps and history are the pure
  [`ui/src/lib/precisionNav.ts`](../../ui/src/lib/precisionNav.ts); time to frame is `frameAt` from
  [`media/playback/timeline.ts`](../../media/playback/timeline.ts). Without a known rate the row says
  **Timing unknown** and offers nothing. [`test/web/precision-navigation.js`](../../test/web/precision-navigation.js)
  reads numbered pictures off the screen after typed positions, jumps, drags and undo, and replaces the clip.
- **Wheel:** `WebPagePlatform` asks for the browser wheel bindings (`wheelPolicy`, read by the stage in
  [`ui/src/lib/stageWheel.ts`](../../ui/src/lib/stageWheel.ts)): only the plain wheel over a paused picture steps,
  by the same amount as the bar's buttons, once per notch or once a trackpad's scroll adds up to one.
  The browser keeps Ctrl, Cmd, Shift and Alt wheels (page zoom, sideways scroll), the bars beside the picture, empty
  space, panels and the wheel while playing. The extension keeps its own bindings ([docs/keys.md](../../docs/keys.md)).
  `test/web/local-session.js` steps by the wheel over the picture and checks that the bars do not.
- **Picture and playback controls:** speed, volume, mute, picture zoom and pan are the shared page's (the bar, the
  keys in [docs/keys.md](../../docs/keys.md), Settings › Zoom and a drag on the zoomed picture); nothing here adds a
  second copy. [`test/web/controls.js`](../../test/web/controls.js) measures the clock's rate at 0.5×, 1× and 2×
  (also after a replaced file), hears the 440 Hz tone go and come back with M and the mute button and drop with the
  volume slider, scales, pans and fits the picture on screen, checks that Ctrl/Cmd + = - 0 and Ctrl/Cmd+wheel over
  the picture, speed and volume stay the browser's, and that each keyboard change is announced (live region,
  `aria-pressed`, `aria-valuetext`).
- **Inspection:** the Tools sidebar's Pixel inspector, Scopes and Media info are the shared page's; nothing here
  reads pixels itself. [`test/web/tools-inspection.js`](../../test/web/tools-inspection.js) checks the read-out's
  pixel and colour against ffmpeg's upright frame at Fit, zoomed and panned, and for a file turned 90°, and that
  turning the inspector off or replacing the file leaves no stale overlay, read-out or stage listener.
- **A–B loop:** the marks are the session's (A and B keys, Backspace, the seek bar and picture menus); the clock's
  decoder repeats the range itself, B for its whole frame and never a picture after it. [`test/web/ab-loop.js`](../../test/web/ab-loop.js)
  reads every frame the screen paints over three or more passes on both decoders, hears the 440 Hz tone in each, then
  clears the range while playing and replaces the file under a set range.
- **Headers:** [`public/_headers`](public/_headers) sets COOP/COEP (`same-origin` / `require-corp`). The current
  decoder does not need them; WebAssembly threads (`SharedArrayBuffer`) will. Under `require-corp`, any third-party
  script must be served from our own domain.
- **Privacy boundary:** the extension has no telemetry ([docs/privacy-and-security.md](../../docs/privacy-and-security.md)).
  Anything web-only, analytics included, is a dependency of this package and lives under `apps/web/`. Nothing in
  `src/`, `media/` or `ui/` imports from here, and `.vscodeignore` excludes `apps/**` (checked by
  `tools/check-vsix-assets.js`).
- **Workspace:** this is an npm workspace of the root package, so `npm ci` at the root installs it and the root
  `package-lock.json` pins its dependencies. The root stays the extension package; `vsce package` ships the same files
  as before.

From a fresh checkout, in this order (`src/*.js` and `media/dist/` are generated by `npm run build`; the build and
the smoke test name that step when it was skipped):

```
npm ci && npm --prefix ui ci          # Node 22.15+, Git LFS; also installs this workspace
cd ui && npx playwright install chromium && cd ..   # once per machine, for the smoke test
npm run build                         # src/*.js from src/ts and media/dist/ bundles
npm run typecheck --workspace apps/web
npm run build --workspace apps/web    # typecheck, then tools/build-web.js into dist/
node test/web/smoke.js                # rebuilds dist/ first; --no-build serves the existing one
node test/web/local-session.js        # ffmpeg on PATH; rebuilds dist/ first; --no-build uses the existing one
node test/web/file-replacement.js     # the same, for replacing, cancelling and a file that cannot play
```
