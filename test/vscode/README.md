# The extension in a real VS Code (hidden desktop): layers 4 and 5

```
node test/run.js vscode                             # layer 4: every scenario (docs/TESTING.md)
node test/run.js vscode --changed                   # the scenarios that cover your changes (scenario_map.js)
node test/run.js vscode --grep '^seeking$'          # one scenario; --list shows the selected steps
node test/run.js vscode --grep '^playback/playback/resume/position$'
node test/run.js vscode --grep '^(seeking|native|ui/ui)$'   # several names: only those scenarios start
node test/run.js vscode --rerun-failed
node test/run.js vscode --thin                       # thin checks in thin/
node test/run.js vscode --thin --grep '^webcodecs/step-exact$'
node test/run.js vscode --thin --serve --grep '^webcodecs/step-exact$'
node test/run.js vscode --serve-stop
node test/run.js vscode --thin --release             # include file-icons
node test/run.js vscode --nightly                   # full serial run, then history report
node test/run.js vscode --parallel 2                # instances side by side (see "Parallel" below)
node test/run.js perf                               # layer 5: start-up, CPU, memory, fps (test/perf/run.js)
node test/vscode/get_code.js                        # once: a pinned portable VS Code in test/vscode/.code
```

- **Portable VS Code:** with `test/vscode/.code/<PINNED>` present it is used, not the user's install (whose
  background updater makes new instances stall). `VPE_CODE=<Code.exe>` picks another one.
- **Silent:** every test window starts with Chromium's `--mute-audio` (the AudioContext clock still runs);
  `VPE_AUDIBLE=1` lets it play sound.
- Windows only. Needs Python 3 on PATH (standard library only), ffmpeg on PATH (reference frames, test clips,
  and the native-ffmpeg scenarios), no admin rights. Nothing appears on the screen.
- The layer 4 and 5 commands above acquire the same `%TEMP%\vpe-vscode-lock` directory across worktrees.
  They print which runner holds the lock while waiting. The runner records the layer's process before
  allowing it to start, and locks are cleared when the recorded processes have exited. A lock created by hand, with or without an `owner.txt` note, is honored for 40 minutes
  unless its holder removes it first. Listing scenarios or benchmarks does not acquire the lock.

## Thin scenarios

`--thin` selects the core layer-4 scenarios.
Each check closes the previous editors, resets the test profile's state, applies its settings and
environment, and opens its own fixture. The Web Audio check sends a trusted click to the hidden editor over its local DevTools connection.
Each result is named `scenario/check`. `--rerun-failed` uses the
newest report for the selected suite. `--release` adds the file-icon scenario to a thin run.

`--serve` selects the thin suite and reuses one hidden VS Code profile across serial thin runs from the same worktree. The owner
process publishes the profile in `out/hidden-serve.json` and closes it after two idle minutes or
`--serve-stop`. The machine-wide lock records the owner through shutdown. The next incompatible
runner waits for that owner to exit before starting VS Code. Run without `--serve` after editing extension code to get a fresh extension host.

## Scenarios (layer 4)

`scenarios.js` runs the scenarios of `scenario_list.js`. A scenario is one VS Code instance (fresh profile, own
hidden desktop) that runs several cases from `cases/` one after another, grouped by user journey. Before each
case the runner closes all editors and, through the extension's test hook, sets that case's settings
(`settings` hook), the extension host's environment (`env` hook: the `VPE_*` test switches, PATH with or
without ffmpeg, `VPE_FFMPEG_SEARCH=off` so the usual install folders are not searched) and clears the stored state (`resetState`), so every case starts as on a fresh profile. A
step's `only` / `skip` (regex on the case's result names) leave out results that live in layer 2 or 5
from the result list. Results are named `<scenario>/<case>/<result>`; the JSON goes to
`out/scenarios-<time>.json`.

A `FAIL` or `TIMEOUT` explains itself: under its line the runner prints (and saves as `diagnostic` in the JSON) the
problems, the expected and actual values a check recorded with `ok.expect(actual, expected, what, { tol })`, the last
page state with its pane size, the last Compare replies, and the recent log of that case without the state replies
([diagnostics.js](diagnostics.js)). A later failure of the same case adds only its expected / actual values.

An anchored scenario or case name selects everything under that name. An exact result path selects its step and
result. Broader result regexes can enter additional steps to evaluate dynamically named results.
`--sub <re>` matches full result names and intersects with `--grep`. A check can still run setup shared
with other results in its case. `--rerun-failed` uses the latest saved report and selects case or scenario
scope for failures recorded at those levels. Reports also record scenarios left unstarted by a load refusal,
so a rerun can pick them up. Generated media is prepared by the cases on demand.

The JSON records the first line of `ffmpeg -version`. Before starting a scenario, the runner waits up to five
minutes for CPU load to fall to 25% or less. It names the busiest processes when refusing to start. `--force`
bypasses the wait. A failed check is labelled from its last ten appearances: a regression when it failed in all of them
or the last three in a row, flaky when failures mix with passes (`failLabel` in `tools/flake-report.js`).
`node tools/flake-report.js --scenarios` reports fail rates over this worktree's saved history, excluding skips.
`npm run test:flakes` (`tools/flake-report.js`) reads the saved layer 1-2 and layer 4 reports, finds tests that both passed and failed on the same clean commit, and lists the flakes to fix first.

To schedule a nightly run, configure Windows Task Scheduler to run Node with arguments
`test/run.js vscode --nightly` and the checkout as the working directory. Use a session with GPU access and
the same PATH as a manual run. Nightly mode uses the shared VS Code lock and prints the history report even
when checks fail.

Correctness only: no case judges fps or how long something takes. Waits are generous and end as soon as the
condition holds; a page error (uncaught error, unhandled rejection) ends a wait at once (`lib.pageError`), and
a page without WebGL2 ends every wait of that instance at once (`hidden.js`). Such an instance is broken, not
failing: its VS Code logs go to `out/nogl-*`, and the scenario runs once more in a fresh instance (its
results say `retried`); twice in a row is a failure.

Typical time is the seed `node test/tune_timeouts.js` turns into `budgets.js` until saved runs exist.

| Scenario | Cases | Journey | Typical time |
|---|---|---|---|
| `open-formats` | open-formats | A user without ffmpeg opens each kind of file: the right decoder (GPU for H.264 / VP8 in every container, WebAssembly for the rest), it plays, a paused seek lands | 146 s |
| `playback` | playback | Opening every container and codec, sound-only files, speed, next / previous file, rotation, resume, damaged and cut files, multichannel sound | 167 s |
| `autoplay-loop` | playback_autoplay, playback_loop, short_loop | Autoplay and loop: a file starting at PTS 3600, sound longer than the picture, a sound-only loop, short loops replayed from memory | 62 s |
| `seeking` | seeking | Frame stepping, seeking, the ends of a file and the A-B loop on the GPU decoder, the frame player and the WebGL picture | 176 s |
| `inspect` | inspect, keyconflicts | Go to frame / time, pixel inspector, zoom, stats, frame links, HDR tone mapping, seek-bar thumbnails, X-ray; VS Code keybindings that collide with the player keys | 94 s |
| `scopes-export` | scopes_export | Waveform, parade, vectorscope and histogram; A-B frame export and Save Frame | 77 s |
| `subtitles` | subtitles | Picture subtitles (PGS, DVD, DVB) and embedded text subtitles with sound-track switching | 59 s |
| `ui` | ui, ui_jumps, ui_jumps_settings, ui_info, ctxmenu | The bar and panels: accessibility, keys, panels, speed, time formats, jump sizes (panel and settings), About this video, the context menu | 132 s |
| `compare` | modes, compare_ui, compare_metrics | Compare mode: entering and leaving, the bar, tiles, views, the Tools grid, identical-picture RGB readback, offset-driven difference scanning | 90 s |
| `multiview` | multiview, multiview-short-loop | Play together: grids of 2-4, lockstep, offsets, the sync clock and sound, a short loop | 68 s |
| `multiview-transcode` | multiview-transcode | Live transcode in Compare, shared bitrate and returning one tile to original video | — |
| `multiview-native` | multiview-native, multiview-native-fallback | Play together with native ffmpeg: tile sizes, the frame server and its budget, resizing, the message fallback | 38 s |
| `multiview-large` | multiview-large | More than 4 videos: 9 then 16 GPU / built-in tiles with one shared renderer; lockstep, offsets, clock, play, remove, add, close | 36 s |
| `multiview-large-native` | multiview-large-native | 9 and 16 native ffmpeg tiles: cell-sized frames over WebSockets on one port, the budget, offsets, playing in step, a seek through a resize | 44 s |
| `native` | open-native, native-transfer, native-transfer-resize, native-transfer-fallback, ui_info_native | With ffmpeg: native decoding plays, frames sized to the picture and grown on resize / zoom, the message fallback, About this video | 102 s |
| `invisible` | perf-invisible | Work a user never notices: a hidden native tab stops ffmpeg, paused players read only about 1 s ahead, the frame loop rests while paused | 83 s |
| `restore` | perf-invisible, startup-restore | A window reload restores the player tabs; a background tab doesn't decode until it is shown | 102 s |
| `seek-preview` | seek_preview, seek_preview_native | The seek-bar picture: hover, drag, release on the exact frame (WebAssembly and native) | 73 s |
| `hdr` | hdr_output, hdr_output_forced, hdr_output_forced_native | HDR output: the display probe, tone mapping on SDR, Dolby Vision, PQ / HLG on an HDR canvas (built-in and native 10-bit) | 95 s |
| `wheel-step` | wheel_step, wheel_step_native | Paused mouse-wheel steps on 4K HEVC 10-bit (2 s keyframe interval, about 45 Mbit/s) and the 4K PQ clip: rapid and slow notches back and forward land on exactly the frame (built-in, native, native HDR output) | about 150 s |
| `onboarding` | onboarding-ffmpeg, onboarding, onboarding-found | The "No ffmpeg found" prompt on every opened video, one at a time (none with ffmpeg, also outside PATH), the decoder rule | 33 s |
| `url` | url_stream | Open Video URL: MP4, HLS (TS, fMP4, AES, qualities, subtitles), DRM and web pages refused, DASH and live need ffmpeg | 111 s |
| `url-native` | url_stream_native, url_stream_native_mp4 | Open Video URL with ffmpeg: HLS, DASH, live, HEVC MP4 natively; H.264 MP4 stays on the GPU | 97 s |
| `remote-stream` | remote_stream, remote_stream_long, remote_stream_fallback | Remote windows: formats the GPU decoder can't play are re-encoded to H.264 by ffmpeg; seeks, scrubbing, the quality ladder, pixel tools | 139 s |
| `file-icons` | file_icons, file_icons_pixels_dark-100, file_icons_pixels_light-100, file_icons_pixels_dark-120, file_icons_pixels_dark-m1, file_icons_pixels_dark-z2 | Explorer icons for the formats VS Code has none for, as Seti draws .mp4 / .avi (dark, light, zoom -1..2); .mkv still opens in the player | 46 s |

**--changed:** `scenario_map.js` picks the scenarios whose `sources` (in `scenario_list.js`) contain a changed
file, or that run a changed case file. A changed file under `src/` or `media/` that no scenario names, or the
layer-4 machinery itself (`scenarios.js`, `lib.js`, `hidden.js`, ...), runs every scenario.
A case file that fails to load is reported (not skipped) and also runs every scenario. `--changed` prints each picked
scenario with its reason (a changed source, a changed case file, or a "Known dependencies" rule of docs/TESTING.md,
mirrored in `DEPENDENCIES` in `scenario_map.js`); `node test/run.js --explain` prints that and runs nothing.

**Where the time goes:** a run ends with one line splitting the instance time into launch (start to activated), reset
(between cases), exec (the cases), shutdown and retries (a first instance without WebGL2: its whole run plus the wait
before the fresh one). `ms` of a scenario is its total wall time including a retry. The same numbers are in the JSON
(`phases`, and per scenario `launchMs`, `resetMs`, `execMs`, `shutdownMs`, `retries`, `retryMs`, `otherMs`). With
`--parallel` the phase sums exceed the wall time.

**Parallel:** `--parallel N` (or `VPE_PARALLEL`) runs N instances at once, each with its own profile and
hidden desktop. The default is **1** (serial): parallel full runs lost WebGL2 in some instances (each passed in its
fresh instance), and the rule is to keep parallel only after a full run with none. The cause is open: a single
instance lost WebGL2 too, so GPU load from other programs may be the cause rather than parallel instances. Measure
again on an idle machine (`node test/run.js vscode --parallel 3`); with no WebGL2 losses, make 3 the default
(`VPE_PARALLEL`, or the default in `scenarios.js`).

### Writing a case

A module in `cases/<name>.js` exports `{ name, settings?, env?, ffmpeg?, run: async (vs, h) => [{ name, ok,
problems }] }` (or an array of them); add it as a step to a scenario in `scenario_list.js` (and its sources).
`ffmpeg: true` gives the extension native ffmpeg (`videoPreviewEnhanced.ffmpegPath` and PATH); otherwise the
extension has none. `h` has `MEDIA, sleep, fwd, esc, openClip, closeClip, playClip, seconds, quick, ffmpeg, hook,
scenario` (`h.scenario` is set in layer 4, unset in layer 5: measure only when it is unset); `vs` has
`send(json)` (test hook commands, below), `mark()`, `lines`, `waitLog(re, { from, timeout })` and `cli(args)`.
`lib.js` has the player handle: `lib.open(vs, h, lib.clip('s_h264.mp4'))`, `P.state()`, `P.seek(t)`,
`P.expectFrame(k)` (the player says k and the picture is ffmpeg's frame k: `test/lib/frames.js`), `P.waitState`.
Record results with `lib.recorder()` (`R.run(name, fn)`) so a scenario can leave some out. Clips come from
`test/media/make_cases_media.js` (into `test/media/cases/`). A case leaves no editor open and doesn't rely on
state another case left (the runner resets settings and stored state, not the files a case writes).

**Hooks the cases use** (test only, VPE_LOG set): `{name, action}` lines in `<VPE_LOG>.cmd` go to the player as
debug messages: `seek step pause play rate key report wcprobe tool panel modesReport scrub`, for compare `mode key
offset clock sound step play pause seek sync report`, and the probes in `debugProbe` (media/player-probe.js): `state`
(toast, pill, message, canvas, tracks, subtitle overlay, scopes, thumbnail, X-ray ... as one JSON line), `thumb`
(the picture as 64x36 luma), `pixels`, `scopesDump`, `dom` (mouse / pointer / wheel event at a point), `hdrcaps`,
`hdrpixels`, `gotoText`, `track`, `click`. `key` takes `ctrl` and a `target` selector. In the extension
(src/ts/debug-cmd.ts): allowed `command`s, `openUrl`, `compareFiles` / `compareAdd` / `compareReplace` /
`compareWith`, `tabs`, and for the scenarios `settings` / `env` / `resetState` (each answers `debug done <id>`).
`VPE_EXPORT_DIR` and `VPE_SAVE_DIR` replace the folder and save dialogs of frame export and save frame;
`VPE_TOTALMEM=<bytes>` sizes the decoder pool and frame caches as for a machine with that much memory;
`VPE_HDR_FORCE=1` takes the HDR output path on an SDR display; `VPE_NATIVE_TRANSPORT=fail` refuses the frame
server; `VPE_RS_ENCODER` picks the remote-stream encoder. Nothing here runs without VPE_LOG.

## Performance (layer 5)

`test/perf/run.js` runs the benches of `test/perf/benches.js`: VS Code benches are scenarios run with the full
measurements (`h.scenario` unset), each in a fresh instance (start-up per decoder path, memory, play fps, loop fps,
native transfer, the invisible optimisations, cpu-4k per ffmpeg method, remote-stream soak, transfer benches);
Node benches are the decode-route benchmark, the thumbnail worker and the ffmpeg probe. Every number is printed
with its change against the previous result of the same bench on the same machine (`test/perf/results/`);
GROSS requires both the 50% relative regression threshold and a change above the metric's noise floor (25 ms for
timings, 20 MB for memory and one unit for rates and load percentages). The comparison excludes `othersLoad`.
The run holds the benchmark lock of `test/benchq.js`, so nothing else
measures meanwhile, and `test/run.js` waits for it before layers 2 and 4. Run it on a quiet machine: a bench
started while other processes use more than 25 % CPU is marked "under load" and not counted.

## Tools

- `activation.js`: how a file passed when VS Code starts opens (below).
- `remote_ssh.js`: the remote-stream cases against a real SSH host.
- `screenshot.js`, `capture_window.py`: window captures (the file-icon cases use them).
- `review.cmd` / `review.sh` `[branch|commit|file.vsix]` (repo root) opens a fresh visible VS Code with the change installed:
  see [docs/REVIEW.md](../../docs/REVIEW.md).

## How it works

- `hidden_launch.py` creates a Windows desktop (`CreateDesktopW`, same session, no admin) and starts
  a program on it (`STARTUPINFO.lpDesktop = "WinSta0\<name>"`) with an environment from a JSON file
  (`null` removes a variable). Windows on that desktop are never shown, and every child process
  stays on it. Desktops are per session and vanish when their last process exits.
- `hidden.js` makes a temporary profile (`--user-data-dir`, `--extensions-dir`, quiet settings,
  `.mp4`/`.webm` associated with the extension's editor), starts `Code.exe` on the hidden desktop
  with this checkout as `--extensionDevelopmentPath` and `VPE_LOG` set, and removes the
  `VSCODE_*` / `ELECTRON_RUN_AS_NODE` variables an agent inside VS Code inherits (with
  `ELECTRON_RUN_AS_NODE=1`, Code.exe runs as plain Node; with `VSCODE_IPC_HOOK_CLI`, the CLI talks
  to the parent VS Code).
- Files are opened with VS Code's CLI (`Code.exe <cli.js> --reuse-window <file>`), also started on
  the hidden desktop: if it found no running instance, the one it starts is hidden too.
- The extension's test hook (only with `VPE_LOG`) reads JSON lines appended to `<VPE_LOG>.cmd` once
  it has logged `activated:`. Everything the extension and its webviews log lands in `VPE_LOG`, which
  the runner tails.
- Each launch and CLI call runs inside a Windows job. Closing the job terminates its entire process
  tree, including descendants whose parent has already exited. The runner waits for the launchers
  to exit before deleting the profile (`--keep` keeps it).

## Files on the first command line (activation)

`node test/vscode/activation.js` checks how a file passed when VS Code starts opens. Result on VS Code 1.146:

| Start | Opens in the extension? |
|---|---|
| Fresh profile, file on the first command line (dev path or installed copy) | No: VS Code's default (binary) editor |
| Same window, the file forwarded afterwards with the CLI | Yes |
| The same profile restarted with a file on the command line | Yes |
| Fresh profile with `workbench.editorAssociations` for the type | Yes |

Not an extension bug (the custom editors are contributed correctly; `onCustomEditor` activation is
implied). VS Code's editor resolver only waits for extensions to register when the file matches its
cached list of extension editors (`editorOverrideService.cache`, saved with the profile's state) or
a user association. A fresh profile has neither, so a file opened during startup is resolved before
the extension's editors exist. Users only meet this on the very first start after a profile is
created; the runner starts VS Code first and forwards files, and its profile has associations.
