# Remote: WSL, SSH and containers

The extension runs where the workspace is (a workspace extension). It reads the video file there in blocks, on request: 1 MB locally, 4 MB over remote connections, with 4 blocks requested ahead. The player in the editor, on your machine, does the decoding. Only compressed file data crosses the connection: about 1 MB/s for 1080p H.264, about 5 MB/s for 4K HEVC, 15–40 MB/s for ProRes.

| | WSL | Remote-SSH | Dev containers, Codespaces |
|---|---|---|---|
| Built-in decoder | Yes, tested at 30 fps (2026-11-18) | Yes, tested over loopback at 30 fps (2026-11-18) | Expected to work (same design), not tested |
| Native ffmpeg | Yes: the Linux ffmpeg inside WSL, shown at up to 720p | No: raw frames are too big for the link | No |
| Remote stream (`remoteStream: auto`) | Only when native ffmpeg doesn't play the file | Earlier Remote-SSH loopback run (2026-11-19): 4K HEVC 10-bit at 29 fps with the stream and 7.5 fps in WebAssembly | Expected to work, not tested |
| Live reload | Yes; for `/mnt/c` paths, change events can be unreliable | Yes | Not tested |

The current desktop run also showed 30 fps for the 4K HEVC 10-bit fixture with `remoteStream: on` and libx264 in a local window.

During single-player Live transcode playback, quality upgrades, bitrate cap changes and larger picture sizes can switch to a pre-started encoder while the audio continues. If the replacement cannot start or misses the switch point, the video encoder restarts at the next frame. Quality drops on a slow link restart immediately.

If the Live transcode video process fails, the player switches to the built-in decoder and continues from the current position. A paused video stays paused.

In Compare, only the video you hear streams sound; choosing another video to hear starts its sound where the picture is.

If the Opus sound process fails, Live transcode retries sound in PCM. If the PCM process also fails, playback continues without sound and shows a notice.

Live transcode keeps recently played regions in host memory. Jumping back to a cached region can reuse its picture and sound without starting ffmpeg. Playback resumes transcoding as it runs past the cached data. If a Direct Stream seek lands where the video decoder cannot start, Live transcode re-encodes the picture so playback can resume.

A paused jump to a place the host does not hold yet does not start a new ffmpeg either: the host keeps one ffmpeg
running for the video (in Compare, for the video that sets the clock) and feeds it the source from the jump's keyframe,
so the jump skips ffmpeg's start-up (opening the file and the GPU), about 0.1-0.3 s per jump on a 4K HEVC source. It
lands on the same frame as before. It applies to H.264 and HEVC sources with a constant frame rate, encoded with x264
or NVENC; it stops after 60 s unused, when the video is hidden or reaches its end, and it counts as one of the
`gpuEncoderSessions` (with none free, jumps start ffmpeg as before). A seek while playing starts ffmpeg as before,
except in a Compare whose tiles share the bitrate: there every tile's ffmpeg stays ready while playing too.

Before the first Live transcode starts, the player sends three small messages (48 KB together) to measure the connection, and waits at most 0.6 s for the result. A Compare then shares the measured rate, up to 12 Mb/s, between its tiles by picture size: 80% of it is planned for, only the tile you hear sends sound, and a tile about to run out of picture is served first. The plan is lowered when a tile runs dry because the connection carries less than planned, for all tiles together, and raised after at least 10 s without trouble on a clearly faster connection. An H.264 video that plays directly switches to Live transcode when its file needs more than its part of the measured rate; it stays there until it is opened again.

In Auto resolution, a new single-video tab can start at the quality recently used on the same remote connection, or else at one the measured rate carries. That memory expires after ten minutes and clears when the extension host restarts. Remote playback buffers further ahead when memory allows and waits for sustained recovery before raising quality after a drop.

When the link runs out of buffered picture, the playback clock holds near the last frame until about 0.4 s of buffered picture arrives (at most 2.5 s). When it runs out again within 15 s, each wait is for twice as much as the one before (up to 3.2 s, waiting at most 8 s), so a stream slower than real time pauses less often; 15 s without running out starts over at 0.4 s. Remote Live transcode sends at most 128 KiB of video payload per reply. Large encoded frames arrive
over several replies, so a seek can interrupt delivery between pieces.

- **Remote stream:** in a remote window, a file VS Code's GPU decoder can't play (anything but 8-bit H.264 and VP8; with `transcode` set to `always`, those too), or 8-bit H.264 whose file is over 12 Mb/s, over `transcodeMaxBitrate`, or over 6 Mb/s while shown at well under its height (the file's whole rate counts, sound included, as playing it directly reads all of it), is decoded by ffmpeg on the remote machine, scaled to `nativeMaxHeight` and re-encoded as low-latency H.264, which the editor decodes on the GPU. Sound is sent as Opus (128 kb/s) when the remote ffmpeg has an Opus encoder, else uncompressed (PCM, about 1.5 Mb/s). On a slow connection the picture steps down to 1080p, 720p, 480p, 360p, 270p or 180p (about 5.5, 3, 1.2, 0.45, 0.28 and 0.15 Mb/s plus the sound) and back up when the connection allows, with a short notice; a slow remote CPU does not count as a slow connection. At 360p and below, the VAAPI, Quick Sync, Media Foundation and VideoToolbox encoders switch to a bit-rate mode that keeps the step's rate; OpenH264 aims at it but keeps every frame for frame-exact stepping, so it may go over. ⚙ › Live transcode › Resolution fixes this video at one height instead (the connection no longer changes it; **Save … as default** for new tabs, setting `transcodeResolution`); Auto returns to the automatic steps. Without an Opus encoder on the remote machine, when not even 180p fits with the uncompressed sound, the video you hear turns its sound off with one notice and plays the highest step that fits without it; the sound comes back where the picture is once the connection carries that step with the sound and 30% to spare, or at once when you pick a fixed resolution. Below what 180p needs (about 0.3 Mb/s with Opus sound, 0.15 Mb/s with the sound off), the stream stays at 180p and says playback may stutter; it doesn't switch to the built-in decoder, which would need the whole file over the same connection. It uses the remote's GPU encoder (NVENC, Quick Sync, AMF, VAAPI) when one works there, else x264. It needs ffmpeg on the remote machine (`ffmpegPath` in the remote's settings, PATH, the usual install folders or your login shell's PATH there; see [Where ffmpeg is found](ffmpeg.md#where-ffmpeg-is-found)); when none is found there, opening a video says so and **Set up ffmpeg** opens the setup list for that machine: download portable ffmpeg into the extension's folder there (Linux x64 and arm64; the build matches its NVIDIA driver), use an ffmpeg already there, or copy the install command for its package manager ([details](ffmpeg.md)). Set `videoPreviewEnhanced.remoteStream` to `off` in the remote's settings for the built-in decoder. The playback picture is 8-bit and scaled. Pixel tools request an exact full-resolution picture from the host.
- A real network with 50–100 ms latency will start and seek more slowly than a local file.
- vscode.dev and other browser-only VS Code setups are not supported.
