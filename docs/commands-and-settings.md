# Commands and settings

## Commands

Most palette commands are under **Video Preview**. The Compare and Exit Fullscreen commands use **Video Preview Enhanced**.

| Command | What it does |
|---|---|
| Set Up Optional ffmpeg (GPU decoding for 4K, AV1, ProRes) | Downloads ffmpeg, or uses one you have, and tests it ([Optional ffmpeg](ffmpeg.md)) |
| Re-test ffmpeg | Tests ffmpeg's GPU decoding on this machine (never runs on its own; also offered once when playback is slower than real time and no test has run); results in Show Log |
| Open Setup Guide | Opens the setup guide (it also opens by itself once, on the first start after install): ffmpeg, remote servers, optional video links for AI coding tools |
| Choose Live Transcode Mode | Auto / Always / Off from a list, each with one line saying what it does; sets the default for all videos on this machine |
| Show AI Tool Video-Link Instructions | Opens a themed tab showing the short instructions for AGENTS.md / CLAUDE.md and the `npx skills` command, with Copy buttons ([AI agents](agents.md)) |
| Install AI Tool Video-Link Skill (npx skills) | Types `npx skills add gordon-vidal/video-preview-enhanced --skill video-preview-links -g` into a new terminal; you press Enter |
| Open Sample Video | Opens the bundled 1080p sample clip (`media/probe/h264_8_1080.mkv`) in Video Preview Enhanced |
| Use Video Preview Enhanced for MP4/WebM | Opens MP4 and WebM in this player by default |
| Use VS Code's Preview for MP4/WebM | Undoes that |
| Open with Video Preview Enhanced | Explorer context menu on an MP4 or WebM file (not in the Command Palette) |
| Open Video File… | Pick a local file from the Command Palette. Choose **All Files** to show other extensions. |
| Play to the Side / Play in New Window | Open a local video in the editor group beside the current one or in a new window. Use the Explorer or editor tab context menu for a specific file. From the Command Palette, uses the active local video or opens the file picker. |
| Start Compare | When no Compare is open, starts one from the Explorer selection. From the player title or Command Palette, opens the file picker. |
| Add to Compare | When a Compare is open, adds the Explorer selection or the player's video to the most recently active Compare. Available in the Command Palette while a file player is active. |
| Start Compare / Add to Compare | In the player's right-click menu: the same as the bar's Compare button (Start Compare asks first; Add to Compare adds this video to the open Compare). |
| Compare: Add Videos from the Explorer | Toggles Add Mode for the active player or Compare. Open videos in the Explorer to add them. |
| Compare: Stop Adding from the Explorer | Ends Add Mode. Esc does the same. |
| Load Subtitles… | Opens a subtitle file for the current video (needs an open player) |
| Export Frames (A–B)… | (needs an open player) Saves every frame (or every Nth frame) of the A–B range as PNG into a folder you pick |
| Copy ffmpeg Command for A–B | (needs an open player) Copies an ffmpeg command that cuts the A–B range (exact or `-c copy`) |
| Export A–B Clip… | (needs an open player and native ffmpeg) Copies the marked video interval and embedded audio and subtitles into a clip |
| Export A–B Clips… | (needs an open Compare and native ffmpeg) Copies the shared A–B interval into a clip per eligible tile, applying each tile's offset |
| Open Video URL… | Plays a video from an http(s) URL: a direct file link, an HLS (`.m3u8`) or DASH (`.mpd`) stream ([Network URLs](urls.md)). Also **Open video URL…** in the player's ⚙ panel |
| Open Video URL to the Side… / Open Video URL in New Window… | The same, in the editor group beside the current one or in a new window |
| Play Image Sequence | Plays a folder of numbered images (Command Palette only) |
| Exit Fullscreen | Ends Theater in all windows and restores workbench settings. Works without an open player. |
| Show Log | Shows the extension's log, useful for bug reports |

The Explorer commands accept videos, folders and mixed selections. Folders contribute their direct video files in
natural name order. Existing keybindings for `videoPreviewEnhanced.addToCompare` still use the Explorer action, and
`videoPreviewEnhanced.compareWith` still opens the picker.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `videoPreviewEnhanced.decoder` | `auto` | `auto`: native ffmpeg when it is installed, for everything except 8-bit H.264 and VP8 (those stay on VS Code's GPU decoder), in local and WSL windows; otherwise, and over SSH or in containers, the built-in decoder ([details](ffmpeg.md)). `builtin`: always the built-in decoder. `ffmpeg`: always native ffmpeg when it is installed (local and WSL windows). |
| `videoPreviewEnhanced.whenSlow` | `every` | When playback falls behind, `every` slows down to show every frame and `skip` drops frames to keep real-time speed when possible. The slow-playback notice can save either choice as your default for all videos. |
| `videoPreviewEnhanced.overrideFileIcons` | `true` | Override file icons: give every format the player opens the same video icon in the Explorer (Seti, the default file icon theme, already does this for .avi, .mov, .mpg, .ogv, .mp4 and .webm; this adds .mkv, .flv, .mpeg, .m2ts, .wmv, .3gp, .m4v, .vob, .divx, .asf, .mxf and .y4m). It writes `"*.ext": "vpe-video"` entries to your user `files.associations` where you have none, and turning it off removes only those. Other icon themes may show their own icon instead. So the icons are there before you open a video, the extension loads when VS Code starts (about 30 ms per window). VS Code doesn't let a setting change that, so it still loads with this off, but does no file-icon work. |
| `videoPreviewEnhanced.jump.arrow` | `5` | How far ← / → jump: `"frame"` (one frame) or 1, 5, 10, 30 seconds. Set in VS Code's Settings only (not in the player's ⚙). |
| `videoPreviewEnhanced.jump.shift` | `1` | The same for Shift+← / Shift+→. |
| `videoPreviewEnhanced.jump.ctrl` | `"frame"` | The same for Ctrl+← / Ctrl+→ (Cmd on macOS). |
| `videoPreviewEnhanced.jump.wheel` | `"frame"` | Superseded: the scroll wheel follows the step size on the bar. Ctrl+wheel zooms. |
| `videoPreviewEnhanced.jump.wheelShift` | `1` | The same for Shift+wheel, paused or playing. |
| `videoPreviewEnhanced.stepButtons` | `"frame"` | What the two buttons beside Play do: `"frame"` steps one frame, `"jump"` jumps by the Ctrl+← / Ctrl+→ size (`jump.ctrl`). The small badge on the buttons changes the size for the current tab. |
| `videoPreviewEnhanced.pictureSize` | `"fit"` | How the picture sits in the player (and in compare) for new tabs: `"fit"` (whole picture, bars where the shape differs), `"fill"` (no bars, edges cropped), `"stretch"` (fills the player, distorted) or `"actual"` (100 %: one video pixel per screen pixel). The bar button and `Z` change the current tab only. |
| `videoPreviewEnhanced.compare.maxVideos` | `8` | How many videos one compare takes, 2 to 16. From 5 on they sit in a static grid (3×2, 3×3, 4×3, 4×4) and share the memory and transfer of 4 videos, so each picture gets fewer pixels. Applies to the next compare or the next video you add. |
| `videoPreviewEnhanced.advancedMode` | `false` | No longer used (deprecated): the player has one layout and its tools are always in the ⚙ panel ([details](features.md#the-player)). |
| `videoPreviewEnhanced.autoplay` | `true` | Start playing when a video opens. Change it in ? ? Autoplay ? **Play when opened**. |
| `videoPreviewEnhanced.onEnd` | `off` | **Autoplay**: at the end of a video, `off` stops on the last frame, `next` plays the next video of its folder in the same tab from the start (stopping at the last one), `loop` starts over. An A–B range always repeats. With just a range start set, playback repeats from that point at the end of the video. ⚙ › Autoplay, the folder rail and `R` change the current tab; this is the default for new tabs. |
| `videoPreviewEnhanced.loop` | `true` | Deprecated: use `onEnd`. While `onEnd` is not set, a value you set here still applies (`true`: Loop, `false`: Off); the default alone no longer loops. |
| `videoPreviewEnhanced.folderRail.layout` | `dock` | Where the folder rail sits: `dock` beside the picture (the video and the scopes stay uncovered), `overlay` floating over its right edge. |
| `videoPreviewEnhanced.sequenceFps` | `30` | Frame rate for image sequences (1 to 240). |
| `videoPreviewEnhanced.ffmpegPath` | empty | Your own ffmpeg. Empty: the one setup downloaded, then PATH, then where ffmpeg is usually installed ([ffmpeg](ffmpeg.md#where-ffmpeg-is-found)). A machine setting; a workspace can't set it. |
| `videoPreviewEnhanced.gpuDecoding` | `true` | Let native ffmpeg decode on the GPU, with the method the test found best here. `false`: CPU only. |
| `videoPreviewEnhanced.hdrOutput` | `auto` | `auto`: HDR10, HLG (and Dolby Vision 8, HDR10+) are shown in HDR when the display reports HDR and VS Code's WebGPU can draw an extended-range canvas; otherwise tone-mapped to SDR. `off`: always tone-mapped. Details: `docs/features.md`. |
| `videoPreviewEnhanced.nativeMaxHeight` | `0` (automatic) | The local frame server picks an output height up to 2160p based on the source frame rate (2160p for a 4K 30 fps source, 1440p for a 4K 60 fps source), and, with `sizeFramesToView` on (default), no larger than the player's picture needs (540p, 720p, 1080p, 1440p or 2160p for its size in device pixels; a zoomed picture counts at its zoomed size; growing, e.g. to fullscreen or zooming in, applies within about a second, shrinking at the next seek or loop). The VS Code message fallback uses 1080p locally. WSL is capped at 720p. A number sets the height limit (and always sends that size). |
| `videoPreviewEnhanced.sizeFramesToView` | `true` | Performance: with ffmpeg, send frames only as large as the picture is shown (540p to 2160p), which saves a lot of CPU for 4K videos (4K HEVC 10-bit in a 1080p panel: about 1 core instead of 3.7 on the test PC). The picture grows to full resolution at once when you enlarge the panel, go fullscreen or zoom in. Off: frames always up to `nativeMaxHeight` (automatic: 2160p for 4K at 30 fps). A number in `nativeMaxHeight` wins either way. Applies at once to open videos. |
| `videoPreviewEnhanced.fastPreviewWhenBehind` | `false` | Built-in decoder, HEVC and H.264 only: while playback is behind real time, leave out deblocking for about 1.2-1.5x faster decoding. The picture is approximate while playing; paused and stepped frames are always decoded exactly. |
| `videoPreviewEnhanced.transcode` | `auto` | Live transcode with ffmpeg on the video host. Modes are `auto`, `always` and `off` (the old `ask` now behaves as `auto`). Available in ⚙ › Live transcode. |
| `videoPreviewEnhanced.transcodeMaxBitrate` | `0` | Live transcode video bitrate ceiling in Mb/s. `0` is Auto. An explicit cap has a 0.25 Mb/s minimum per stream. |
| `videoPreviewEnhanced.liveTranscodeCacheMB` | `64` | Live transcode over a remote link: MB of received video each video keeps (compressed; 64 MB is about a minute of 1080p), so seeking or stepping back into it needs nothing from the remote host. Compare keeps this much per video. `0` turns it off. |
| `videoPreviewEnhanced.frameCacheMB` | `0` | Memory a player window keeps for decoded pictures, in MB: read-ahead plus the pictures kept for instant steps back (also right after Play → Pause). Compare tiles share it: the Spotlight and the clock tile get three times a secondary tile's share, a hidden player keeps none. `0` = Auto (sizes from the computer's memory). Positive values are clamped to 64–4096 MB and to a quarter of the machine's memory. Applies at once to open players. Separate from `liveTranscodeCacheMB` (compressed video). |
| `videoPreviewEnhanced.gpuEncoderSessions` | `8` | Live transcode: how many videos the GPU of this machine (the remote host in a remote window) encodes at once, counting every open video, Compare tile, short background encode (a fill behind a paused frame, a sharp paused frame) and the ffmpeg kept running for paused jumps (one per video; in Compare only for the video that sets the clock, over a remote link for every video that shares the bitrate; it stops after 60 s unused). A video that finds none free is transcoded on the processor until its next start with one free (one notice per session), which may play less smoothly; when only one is left, it stays for a video, and fills and sharp paused frames are encoded on the processor. Most NVIDIA GeForce cards allow 8. Minimum 1. |
| `videoPreviewEnhanced.transcodeResolution` | `0` | Live transcode resolution for new video tabs. `0` is Auto: sized to the picture on screen and, over a remote link, lowered and raised with the connection. `2160`, `1440`, `1080`, `720`, `480` or `360` fixes that height (never above the video's own) and the connection no longer changes it. ⚙ › Live transcode › Resolution sets it for one video; **Save … as default** writes this setting. Open tabs keep their own. Compare sizes its tiles itself. |
| `videoPreviewEnhanced.transcodeSplitBitrate` | `true` | Share a bitrate ceiling among Compare tiles using Live transcode: an explicit cap, or in Auto over a remote link what the connection carries, up to 12 Mb/s. Over a remote link larger tiles get more. If off, each transcoded tile gets the full cap. Local and WSL Auto still sizes each tile's cap independently. |
| `videoPreviewEnhanced.remoteStream` | `auto` | Deprecated. Its explicit value migrates to Live transcode when `transcode` has no explicit value. See [remote playback](remote.md). |

On a slow-playback notice, **Settings** opens the relevant setting. **Don't show again** hides slow-playback notices for all videos. **×** or **Escape** dismisses them for the current tab.

## Making it the default for MP4 and WebM

VS Code has its own preview for MP4 and WebM. On first start after installing (and after an update that adds formats) this extension writes `workbench.editorAssociations` in your **user** settings so MP4 and WebM open here too, without a popup. It only fills entries you haven't set: if you already chose another editor for `*.mp4`, that stays. It happens once; undoing is remembered. You can also:

- **Undo later:** run **Video Preview: Use VS Code's Preview for MP4/WebM** (it removes only the entries pointing at this player). To apply again: **Video Preview: Use Video Preview Enhanced for MP4/WebM**.
- **One file type:** right-click an `.mp4` → **Open With…** → **Configure default editor for '*.mp4'…**.
- **settings.json:**
  ```json
  "workbench.editorAssociations": {
    "*.mp4": "videoPreviewEnhanced.playerOptional",
    "*.webm": "videoPreviewEnhanced.playerOptional"
  }
  ```

All other formats open in this player by default.
