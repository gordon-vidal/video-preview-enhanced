# Reviewing a change by hand

`review.cmd` (Windows) or `review.sh` (macOS, Linux) opens a fresh, visible VS Code with the right
build of the extension installed and a folder of varied sample videos open. Both just run
`tools/review.js` (Node 20+, no dependencies), so `node tools/review.js` and `npm run review --` work
everywhere too. It works from any directory, by full path (`<repo>` is your clone):

```
<repo>/review.sh                     (main)               Windows: <repo>\review.cmd
<repo>/review.sh my-branch           (a branch)
<repo>/review.sh 91a3ce0             (a commit)
<repo>/review.sh /path/x.vsix        (a built package)
<repo>/review.sh                     in a terminal with no arguments: the menu below
<repo>/review.sh --web               (main's web player in your browser, no VS Code)
<repo>/review.sh my-branch --web     (a branch's web player; add --dirty for its uncommitted changes)
```

It prints a summary (target, commit, version, VS Code version, profile path), waits until you close
the window, then deletes the temporary profile, worktree and folder.

What it does: resolves the target; builds the VSIX with `npm run package` (the pinned `vsce` that CI and publishing use) from a
temporary detached worktree of that commit (the **committed** state; if another worktree has the
branch checked out and has uncommitted changes it tells you, and `--dirty` builds from that working
copy instead); starts the pinned portable VS Code (`test/vscode/.code/<version>`, fetched by
`get_code.js` when missing; Windows only, elsewhere the installed `code` is used) with a brand-new
`--user-data-dir` and `--extensions-dir` under the system temp folder as `vpe-review-<timestamp>` (so
none of your settings or extensions leak in, and your real VS Code profile is never touched), installs
the VSIX there, and opens `.../videos` with hard links to a varied set of test clips grouped as `codecs`, `hdr`
(including Dolby Vision when generated), `containers`, `formats`, `bitmap-subtitles`, `tracks-and-subtitles`,
`subtitles` (a sidecar `.srt`), `compare` and `long-and-odd`, plus `REVIEW.md`. Any already-generated local clips in
`test/media/.stress/` and `test/media/.heavy/` are included automatically without re-running their generators. Missing
required clips are skipped and listed. When extra local folders are added via `review.local.json` or `--extra-media`,
VS Code opens a temporary multi-root `.code-workspace` file instead so your real folders are mounted directly without
copying or symlinking. `VSCODE_*` and `ELECTRON_RUN_AS_NODE` are removed from the environment first, so it also works
from a VS Code terminal.

## The menu

With no arguments in a terminal, or with `--ui`, a small menu picks the options (`--ui` with other
flags starts with those selected). It prints the equivalent command at the bottom.

| Key | Does |
| --- | --- |
| Up / Down | move between rows |
| Left / Right, Space | change the row (on Target: next branch) |
| E, or Enter on Target | type a git ref or `.vsix` path (Enter accepts, Esc cancels) |
| Enter on `[ Launch ]` | start |
| D | dry run (print the plan, start nothing) |
| Q, Esc | quit |

Rows: Target, Mode (dev host or installed VSIX), Working copy (committed or dirty), VS Code (pinned
portable or installed), SSH / Link sim, Live transcode, FFmpeg (normal, hidden on PATH, none at all),
Setup guide, Test media (varied core or all `test/media/`), Stress clips (auto if present, quick, full),
Keep temp profile.

## Flags

Both spellings work, in any case: `--dry-run` and `-DryRun`, `--no-ffmpeg-on-path` and `-NoFfmpegOnPath`.
`tools/review.ps1` still exists and forwards to `tools/review.js`.

| Flag | Meaning |
| --- | --- |
| `--dirty` | build from the worktree that has the branch checked out, uncommitted changes included |
| `--web` | no VS Code: serve the target's web player on this machine (below); combines only with `--dirty`, `--keep` and `--dry-run` |
| `--dev` | no packaging; `--extensionDevelopmentPath` (faster; title says Extension Development Host) |
| `--code <version>` | another portable VS Code version instead of the pinned one (Windows) |
| `--installed` | use your normally installed `code` (still with the fresh profile); the only choice off Windows |
| `--media <folder>` | open your own folder instead of the generated one |
| `--extra-media <path>` | mount an extra local folder (as a workspace root in `.code-workspace`) or link an extra file into `local/` alongside the review clips; repeatable |
| `--all-media` | include every video file under `test/media/` (the remaining clips outside the curated groups go under `all-media/`) |
| `--no-local` | ignore `review.local.json` for this run (or set `VPE_REVIEW_CONFIG=off`) |
| `--checklist <file.md>` | copy it into the folder as `REVIEW.md` and open it (for example one checklist per change) |
| `--link <preset>` | simulate a Remote-SSH link: `off`, `fast-ssh`, `typical-ssh`, `slow-ssh`, `very-slow-ssh`, `flaky-ssh` or `remote` (below) |
| `--stress` | generate any missing `stress` clips (below) and include them; `--stress-quick`: the same, shorter. Already-generated clips are included automatically even without this flag |
| `--ffmpeg <exe>` | seed `videoPreviewEnhanced.ffmpegPath` with this ffmpeg (ffprobe next to it): every review uses it, with no setup popup or download. Useful when the ffmpeg on PATH has an NVENC newer than your NVIDIA driver (the extension then encodes on the CPU and says so) |
| `--transcode <mode>` | `auto`, `always` or `off`: seeds `videoPreviewEnhanced.transcode` in the throwaway profile (default: not set) |
| `--svelte-ui` | accepted, does nothing: Svelte 5 is the only player UI |
| `--ui` | open the menu |
| `--dry-run` | print every command and path; create and launch nothing |
| `--package-only` | the build alone: temp worktree, linked dependencies, `npm run build`, `npm run package`, then check that the VSIX has its key files and the commit's version, and delete it all. Never fetches or launches VS Code; CI's Package job runs it on Linux and Windows |
| `--no-wait` | return once VS Code started; nothing is cleaned up |
| `--keep` | keep the temp profile, worktree and folder |
| `--first-run` | open the setup guide on start, as a new user sees it after installing (the extension opens it once per profile, and every review profile is new) |
| `--no-ffmpeg-on-path` | hide ffmpeg on PATH only: an installed copy in the usual places (winget, Scoop, Program Files; on Linux and macOS `/usr/bin`, Homebrew and the like, so there an installed ffmpeg is still found) is used by itself (`[found: …]` in the log); one only in `C:\ffmpeg` or Chocolatey's folder brings the "No ffmpeg found" prompt, and "Set up ffmpeg" lists it and asks before using it |
| `--no-ffmpeg` | no ffmpeg at all, as on a fresh PC: PATH hidden and the lookup in the usual places off, so "Set up ffmpeg" offers to download portable ffmpeg (it lands in the throwaway profile and is deleted afterwards) |
| `-h`, `--help` | usage |

### Web player (`--web`)

`--web` reviews the static web app ([apps/web](../apps/web/README.md)) instead of the extension. It builds the
target the same way (temporary detached worktree of the commit, or the branch's working copy with `--dirty`; linked
dependencies; `npm run build`), runs that revision's own `tools/build-web.js` into the temporary folder, and serves
the result on `127.0.0.1` only, at a free port. It prints the URL with the target and commit:

```
Web player for my-branch @ 1a2b3c4 (commit 1a2b3c4...):
  http://127.0.0.1:52817/
Open it in a browser. Ctrl+C stops the server and deletes the build.
```

Open the URL yourself; nothing is launched. Pick a video with "Open video…": it stays in the browser and is never
uploaded. The server answers only `GET` and `HEAD` for files of the built site, with their media types
(`application/wasm` for the decoder), `apps/web/public/_headers` (cross-origin isolation), `no-store` caching and the
page's own Content Security Policy; it refuses paths outside the site and requests whose `Host` is not a loopback
name. Ctrl+C (or a failed build) closes the server and removes the worktree and the folder (`--keep` keeps them).
A target from before the web app (no `tools/build-web.js`) is refused.

### Simulated SSH link

`--link` sets environment variables for the launched VS Code (nothing else changes), shown in the
summary, in `--dry-run` as `ENV:` lines and in the generated `REVIEW.md`:

| Preset | Menu text | Environment |
| --- | --- | --- |
| `fast-ssh` | Fast SSH (25 Mbps, 15ms) | `VPE_SIMULATE_LINK=fast-ssh`, `VPE_SIMULATE_REMOTE=ssh-remote` |
| `typical-ssh` | Typical SSH (8 Mbps, 40ms) | `VPE_SIMULATE_LINK=typical-ssh`, `VPE_SIMULATE_REMOTE=ssh-remote` |
| `slow-ssh` | Slow SSH (2.5 Mbps, 80ms) | `VPE_SIMULATE_LINK=slow-ssh`, `VPE_SIMULATE_REMOTE=ssh-remote` |
| `very-slow-ssh` | Very slow SSH (1 Mbps, 150ms) | `VPE_SIMULATE_LINK=mbps=1,rtt=150,jitter=30`, `VPE_SIMULATE_REMOTE=ssh-remote` |
| `flaky-ssh` | Flaky SSH (4 Mbps, 120ms + drops) | `VPE_SIMULATE_LINK=flaky-ssh`, `VPE_SIMULATE_REMOTE=ssh-remote` |
| `remote` | Remote-SSH (no throttle) | `VPE_SIMULATE_REMOTE=ssh-remote` |

The launcher only passes the variables on; the build under review has to read them. The simulation changes playback
policy only: the "No ffmpeg found" prompt and the setup list follow the real host, so they show the local ones ("on
this computer"). Try the remote ones in a real Remote-SSH window.

### Local media & personal defaults (`review.local.json`)

To keep `review.cmd` / `review.sh` shareable while still testing your own local videos, create a git-ignored
`review.local.json` at the main repo root (shared automatically by every worktree; override its path with
`VPE_REVIEW_CONFIG` or disable with `--no-local` / `VPE_REVIEW_CONFIG=off`):

```json
{
  "extraFolders": [
    "D:/my-test-videos",
    { "name": "Camera Samples", "path": "E:/camera-samples" }
  ],
  "extraFiles": [
    "D:/clips/problem-file.mkv"
  ],
  "ffmpeg": "C:/tools/ffmpeg/bin/ffmpeg.exe",
  "allMedia": false,
  "includeStress": true,
  "includeHeavy": true
}
```

- `extraFolders`: mounted as additional roots in a temporary `.code-workspace` file — zero copies, zero symlinks,
  works across drives, and cleanup only deletes the temporary `.code-workspace` file (never your folders). Missing
  folders are skipped with a note (for example when an external drive is unplugged).
- `extraFiles`: individual files linked into `videos/local/`.
- `ffmpeg`: default `--ffmpeg` path (overridden by `--ffmpeg`, `--no-ffmpeg` or `--no-ffmpeg-on-path`).
- `allMedia`, `includeStress`, `includeHeavy`: default toggles for `--all-media` and auto-including existing
  `test/media/.stress/` and `test/media/.heavy/` clips.

### Stress clips

`--stress` adds clips that stress seeking and stepping over a slow link: 4K HEVC 10-bit at 100 Mb/s, one keyframe a
minute, 4K H.264 with B-frames, 15 fps with a keyframe every 50 frames (with and without B-frames), 4K60 at 120 Mb/s,
4K AV1, ProRes 422 HQ, open GOPs, variable frame rate and a 10-minute file. Every frame shows its number and time.
They are generated, not committed: `test/media/make_stress_media.js` makes the missing ones once into
`test/media/.stress/` of the main checkout (git-ignored, shared by every worktree), about 10 GB (`--stress-quick`:
about 2.5 GB, the same clips shorter). With a GPU encoder (NVENC, Quick Sync, AMF) the full set takes a few minutes;
software encoders work too, slower. `VPE_FFMPEG` picks the ffmpeg to make them with (for example a build whose NVENC
matches your GPU driver). The generated `REVIEW.md` says what each clip stresses. Run the generator alone with
`node test/media/make_stress_media.js [--quick] [--list]`.

The first package build needs network once for `npx` to fetch `@vscode/vsce` (later runs use the
npm cache). If it fails, the script says so; you can build a `.vsix` yourself and pass its path.
`test/host/review_test.js` checks the `--dry-run` output, the menu, the PowerShell wrapper and that `npm run package`
is the only `vsce package` call; `--package-only` in CI runs the real build path.
