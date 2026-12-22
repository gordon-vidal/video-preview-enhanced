# <img src="media/icon.png" alt="" width="36" height="36" align="absmiddle"> Video Preview Enhanced

[![CI](https://github.com/gordon-vidal/video-preview-enhanced/actions/workflows/ci.yml/badge.svg)](https://github.com/gordon-vidal/video-preview-enhanced/actions/workflows/ci.yml)
[![Visual Studio Marketplace Version](https://vsmarketplacebadges.dev/version/gordon-vidal.video-preview-enhanced.svg)](https://marketplace.visualstudio.com/items?itemName=gordon-vidal.video-preview-enhanced)
[![Open VSX Version](https://img.shields.io/open-vsx/v/gordon-vidal/video-preview-enhanced?label=open%20vsx)](https://open-vsx.org/extension/gordon-vidal/video-preview-enhanced)
[![Open VSX Downloads](https://img.shields.io/open-vsx/dt/gordon-vidal/video-preview-enhanced?label=open%20vsx%20downloads)](https://open-vsx.org/extension/gordon-vidal/video-preview-enhanced)
[![Open VSX Rating](https://img.shields.io/open-vsx/stars/gordon-vidal/video-preview-enhanced)](https://open-vsx.org/extension/gordon-vidal/video-preview-enhanced/reviews)
[![License: MIT](https://img.shields.io/github/license/gordon-vidal/video-preview-enhanced?color=blue)](https://github.com/gordon-vidal/video-preview-enhanced/blob/main/LICENSE)

**The one video player for VS Code that does it all** — clean, zero-setup playback for every major format with sound, plus frame-by-frame stepping, synchronized multi-video comparison, Remote‑SSH streaming, and inspection tools tucked neatly out of the way until you need them.

![A double-click in the Explorer opens an MKV that plays with sound, then instant seek with previews, frame-exact stepping, and Start Compare on two selected files opens a Split Wipe; quick shots of scopes, Codec X-ray, subtitles and Remote-SSH](media/marketing/hero.gif)

## Simple by default. Deep when you need it.

Most VS Code video extensions force a trade-off: either a barebones `<video>` wrapper that breaks on MKV/HEVC and drops audio, or a cluttered tool that converts your file to a temp folder before playing a single frame.

**Video Preview Enhanced** is a sleek, lightweight player out of the box — powered by **VS Code's GPU decoder + a built-in FFmpeg WebAssembly engine** — with every pro tool tucked neatly inside one menu (`⚙`) until you need it. Free, MIT licensed, no telemetry.

| Capability | **Video Preview Enhanced** | Typical video extensions | VS Code built-in | External (VLC / scripts) |
|---|---|---|---|---|
| **Formats & sound, zero setup** | ✅ MP4, MKV, MOV, AVI, HEVC, AV1, ProRes | ➖ Most need FFmpeg or drop audio | ❌ MP4 & WebM only | ✅ |
| **Instant open (no temp conversion)** | ✅ Direct block decode | ➖ Many re-encode to cache first | ✅ | ✅ |
| **Remote‑SSH & WSL (4K live stream)** | ✅ Adaptive GPU stream | ❌ Raw file or manual FFmpeg | ➖ Raw file only | ❌ Manual download |
| **Synced multi-video compare** | ✅ Up to 16 videos (split / grid) | ❌ | ❌ | ➖ Scripts / multiple windows |
| **Frame‑by‑frame stepping** | ✅ Exact forward & back | ➖ Missing or forward-only | ❌ | ➖ Forward-focused |
| **Scopes, pixel inspector & X‑ray** | ✅ Built in (`⚙`) | ❌ | ❌ | ❌ Separate tools |
| **Stays inside VS Code** | ✅ Same tab, `vscode://` links | ✅ | ✅ | ❌ Context switch |

*✅ yes · ❌ no · ➖ partly.*

## Remote video streaming

Double-click a video in a **Remote‑SSH or WSL workspace** and it plays immediately — no downloading the file first. For heavy 4K or high-bitrate footage, optional FFmpeg on the remote host runs a **low-latency live-streaming pipeline** (GPU decode → viewport-sized scale → low-latency H.264 encode over NVENC / Quick Sync / AMF / VAAPI / VideoToolbox) straight into VS Code's hardware WebCodecs decoder, adapting resolution and bitrate to your connection on the fly.

![A 4K HEVC file in the Explorer of a Remote-SSH window: a double-click plays it at once without a download, the Live chip and info card show it is decoded on the server and streamed, and seeking feels local](media/marketing/remote-ssh.gif)

**Instant seeks, even backward:** each video keeps a **64 MB compressed cache** (~1 minute of 1080p) of recently played footage, so scrubbing or stepping backward inside it happens locally without hitting the remote host. Paused jumps outside the cache reuse a **warm standby encoder** instead of cold-starting FFmpeg and the GPU — and **Copy Frame**, **Save PNG**, **Pixel Inspector**, and **Scopes** still pull the exact, full-resolution original frame on demand. Run **Video Preview: Open Video URL…** to play a direct link or an HLS / DASH stream.

## Compare, frame by frame

Select up to **16 videos**, right-click and choose **Start Compare**, or click **Compare** in the player's bar. They play on one timeline, and every step lands on matching frames in all of them, forward or backward. Pause and scroll to step through frames, Ctrl+scroll and drag to zoom and pan all videos together, and nudge a video's offset one frame at a time to bring it in sync. Side by side, split or grid. Made for checking an encode against its source, a render against a reference, AI / vision model outputs against ground truth, or several camera angles of one take.

![Four videos in a Compare grid on one timeline, one dragged into Spotlight, a Split Wipe between two, Ctrl+scroll zooming both together, and frame steps that stay in sync](media/marketing/compare.gif)

## Seek‑bar previews

Hover over the seek bar to see the picture at that moment, and drag to scrub through the video live. Release and you land on the exact frame. A few seconds after a video opens, a low-priority background pass fills the bar with pictures (keyframes first, then a picture of its own for every place on the bar, on the GPU when FFmpeg is installed), pausing whenever playback needs the computer. Where no picture is ready yet, the nearest keyframe shows at once and, when the pointer rests, the exact moment if that is quick to decode. Previews never slow playback down.

## And much more

- **Everyday comforts:** subtitles (SRT, WebVTT, ASS, embedded), audio track switching, 0.25× to 4× speed, A–B loops, and a folder rail with Autoplay of the next video.
- **Go to any frame & deep links:** step frame by frame, jump to a frame or timecode, and open exact frames or synced A/B comparisons from clickable `vscode://` links in CLI agents, terminals, or Markdown notes — with an optional agent skill to teach your AI tool the link format ([agent skill & link guide](docs/agents.md)).

![Subtitles on the picture, the folder rail listing the next videos, and a vscode:// link in the terminal that opened a render at frame 142](media/marketing/everyday.jpg)

- **Scopes:** waveform, RGB parade, vectorscope and histogram.
- **Pixel inspector:** zoom in and read the RGB and Y / U / V values under the cursor.
- **Codec X‑ray:** every frame as a bar, with its type (I, P, B), size and bitrate. Click one to go there.
- **Grab frames:** copy or save the current frame as PNG, or export a whole range.
- **HDR10 and HLG**, upright phone videos, image sequences, and a live reload when a render rewrites the file.

![The luma waveform scope and the Codec X-ray strip with I, P and B frames and the bitrate](media/marketing/pro-tools.jpg)

## Under the hood

- **Three decoders, picked automatically per file:** VS Code's hardware WebCodecs GPU decoder (8-bit H.264 and VP8 in any container), a **sandboxed LGPL FFmpeg WebAssembly build (`libav.js`)** for everything else out of the box, and **optional native FFmpeg** (**Video Preview: Set Up Optional ffmpeg**, no admin rights) for GPU-accelerated 4K / 10-bit / HDR / ProRes and live streaming.
- **Decode directly, never convert to temp files:** reads files in blocks on demand (1 MB local, 256 KB over Remote-SSH, 4 MB for URLs) — no waiting for a full conversion before playback starts, and no temp cache written to disk.
- **Low-latency live transcode with warm seeks:** hardware GPU decode → scale → low-latency H.264 stream into WebCodecs with adaptive quality, a 64 MB local compressed cache for instant backward seeks and steps, and a warm standby encoder that skips FFmpeg/GPU startup on paused jumps.
- **Low-overhead by design:** native frames are sized to your actual player view (growing to full resolution the moment you zoom or go fullscreen), hidden tabs stop decoding, and the render loop rests completely while paused.
- Live or encrypted HLS and DASH streams need FFmpeg.

## Quick start

1. **Install:** Search **Video Preview Enhanced** in VS Code Extensions, or run `ext install gordon-vidal.video-preview-enhanced` in Quick Open (`Ctrl+P`).
2. **Play:** Double-click a video in the VS Code Explorer or choose **Video Preview: Open Video File…** from the Command Palette.
3. **Step:** Pause and press `,` or `.` (or scroll the mouse wheel). Press `?` for all shortcuts.
4. **Compare:** Click **Compare** in the player's bar, or right-click a video, folder or selection and choose **Start Compare**.
5. **Play heavier footage:** Run **Video Preview: Set Up Optional ffmpeg** from the Command Palette.

Also in your browser: [VEK Player](https://vekplayer.com/), the same player without VS Code.

Details: [features](docs/features.md) · [formats](docs/formats.md) · [shortcuts](docs/keys.md) · [commands and settings](docs/commands-and-settings.md) · [remote](docs/remote.md) · [ffmpeg](docs/ffmpeg.md) · [agents & deep links](docs/agents.md) · [FAQ](docs/faq.md) · [all docs](https://github.com/gordon-vidal/video-preview-enhanced/tree/main/docs) · [contributing](CONTRIBUTING.md) · [licences](docs/licences.md) · [website](https://gordonvidal.dev/video-preview-enhanced/)
