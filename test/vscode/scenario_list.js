'use strict';
// Layer 4 scenarios (test/vscode/scenarios.js): one VS Code instance each, grouped by user journey.
// A step runs one case from test/vscode/cases with that case's settings and environment, after the stored
// state was cleared and all editors closed. `only` / `skip` (regex on the case's result names) keep the
// results that belong here; the others moved to layer 2 (test/engine) or 4 (test/perf), see
// docs/TESTING.md. `sources` feeds --changed (test/vscode/scenario_map.js).
//
// Step: { case, only?, skip?, settings?, env?, ffmpeg?, keepState?, timeout? }

// The unified viewer (replaces the old player.js / compare.js pair and their host files).
const UNIFIED_MEDIA = ['media/page', 'ui/src', 'media/player-ui-input.js'];
const UNIFIED_SRC = ['src/ts/unified-viewer.ts', 'src/ts/viewer', 'src/ts/unified-session.ts', 'src/ts/clip-roster.ts', 'src/ts/tile-sizes.ts', 'src/ts/unified-html.ts'];
const PLAYER = [...UNIFIED_MEDIA, 'media/debug-probe.js', 'media/ui', 'media/abloop.js', 'media/playback/autoplay.ts', 'media/player.css'];
const RAIL = ['ui/src/features/FolderRail.svelte', 'media/session/FolderRail.ts', 'media/session/FolderRailWire.ts', 'media/session/FolderRailFormat.ts', 'media/folder-rail.css', 'src/ts/folder-rail.ts', ...UNIFIED_SRC];
const ENGINE_CORE = [
  'media/engine.js', 'media/playback/codec-utils.ts', 'media/decoder-boot.js', 'media/platform', 'media/engine', 'media/gl-renderer.js',
];
const ENGINE = [...ENGINE_CORE, 'media/decoder-worker.js', 'media/pool.js', 'media/libav-vpe', 'media/playback/time-stretch.ts', 'media/hdr.js'];
const ACTIVATION = ['src/ts/extension.ts', 'src/ts/activation', 'src/ts/vscode'];
const HOST = [...ACTIVATION, ...UNIFIED_SRC, 'src/ts/decide.ts', 'src/ts/avi.ts', 'src/ts/rotation.ts'];
const STREAM = ['src/ts/stream.ts', 'src/ts/decode/stream'];
const NATIVE = ['src/ts/native.ts', 'src/ts/decode', 'src/ts/nativepts.ts', 'src/ts/frameserver.ts', 'src/ts/ffmpeg.ts', 'src/ts/ffmpeg', 'src/ts/process-runner.ts', 'src/ts/probe.ts', 'src/ts/hwaccel.ts', 'src/ts/hardware.ts', 'src/ts/localff.ts', 'src/ts/thumbhost.ts'];
const COMPARE = [
  ...UNIFIED_SRC, 'src/ts/burst.ts', 'src/ts/comparepick.ts', 'src/ts/framelink.ts',
  ...UNIFIED_MEDIA, 'media/compare-compositor.js', 'media/compare-metrics.js',
  'media/compare-debug.js', 'media/compare.css', 'media/compare-grid.js',
];

module.exports = [
  {
    name: 'theater',
    journey: 'Enter Theater in the player and Compare, switch between them and restore workbench settings',
    sources: ['src/ts/fullscreen-controller.ts', 'src/ts/vscode-workbench.ts', 'media/page/SveltePageView.ts'],
    steps: [{ case: 'theater' }],
  },
  {
    name: 'open-formats',
    journey: 'A user without ffmpeg opens each kind of file: the right decoder (GPU for H.264 / VP8 in every container, WebAssembly for the rest), it plays, a paused seek lands',
    sources: [...HOST, ...ENGINE, ...UNIFIED_MEDIA, 'media/playback/frame-player.ts'],
    steps: [{ case: 'open-formats' }],
  },
  {
    name: 'playback',
    journey: 'GPU and WebAssembly playback, sound-only files, speed, next / previous file, rotation, resume, damaged and cut files, multichannel sound',
    sources: [...HOST, ...ENGINE, ...PLAYER],
    steps: [{ case: 'playback' }],
  },
  {
    name: 'autoplay-loop',
    journey: 'Autoplay and loop: a file starting at PTS 3600, sound longer than the picture, a sound-only loop, short loops replayed from memory',
    sources: [...ENGINE, ...PLAYER, ...ACTIVATION],
    steps: [{ case: 'playback_autoplay' }, { case: 'playback_loop' }, { case: 'short_loop' }],
  },
  {
    name: 'seeking',
    journey: 'Frame stepping, seeking, the ends of a file and the A-B loop on the GPU decoder, the frame player and the WebGL picture',
    sources: [...ENGINE, ...PLAYER, 'src/ts/avi.ts', ...ACTIVATION, 'media/inspect.js'],
    steps: [{ case: 'seeking' }],
  },
  {
    name: 'inspect',
    journey: 'Go to frame / time, pixel inspector, zoom, stats, frame links, HDR tone mapping, seek-bar thumbnails, X-ray; VS Code keybindings that collide with the player keys',
    sources: ['media/inspect.js', 'media/hdr.js', 'media/xray.js', 'media/xray-worker.js', 'media/thumbs.js', 'media/thumbs-worker.js', ...PLAYER, ...ENGINE, ...ACTIVATION],
    steps: [{ case: 'inspect' }, { case: 'keyconflicts' }],
  },
  {
    name: 'scopes-export',
    journey: 'Waveform, parade, vectorscope and histogram; A-B frame export and Save Frame',
    sources: ['media/scopes.js', 'media/inspect.js', 'src/ts/rangecmd.ts', ...ACTIVATION, 'src/ts/avi.ts', ...PLAYER, ...ENGINE],
    steps: [{ case: 'scopes_export' }],
  },
  {
    name: 'subtitles',
    journey: 'Picture subtitles (PGS, DVD, DVB) and embedded text subtitles with sound-track switching',
    sources: ['media/session/subtitles', 'media/ui/SubtitleOverlay.ts', 'media/player-subs.js', 'src/ts/sidecars.ts', ...PLAYER, ...ENGINE],
    steps: [{ case: 'subtitles' }],
  },
  {
    name: 'clip-export',
    journey: 'Lossless A–B clip export in the player and in an offset Compare with an ineligible tile',
    sources: ['src/ts/clipexport.ts', 'src/ts/clipexport-pipeline.ts', 'src/ts/clipsource.ts', 'src/ts/nativepts.ts', 'src/ts/clipmovie.ts',
      'src/ts/cliprange.ts', 'src/ts/rangecmd.ts',
      'src/ts/ffmpeg.ts', 'src/ts/ffmpeg', 'src/ts/process-runner.ts', ...PLAYER, ...COMPARE, ...HOST],
    steps: [{ case: 'clip_export' }, { case: 'clip_export_native' }],
  },
  {
    name: 'ui',
    journey: 'The bar and panels: accessibility, keys, panels, speed, time formats, jump sizes (panel and settings), About this video, the context menu',
    sources: [...PLAYER, ...ACTIVATION, 'media/scopes.js', 'media/inspect.js', 'package.json'],
    steps: [{ case: 'ui' }, { case: 'ui_jumps' }, { case: 'ui_jumps_settings' }, { case: 'ui_info' }, { case: 'ctxmenu' }],
  },
  {
    name: 'folder-rail',
    journey: 'The folder rail and the bar capsule: open docked, resize, browse up and back, the column menu, the edge tab, a right-click on |▶ swaps the tab with the rail state, Autoplay plays the next video once',
    sources: [...PLAYER, ...RAIL, ...ACTIVATION, 'src/ts/settings.ts', 'media/compare.css'],
    steps: [{ case: 'folder-rail' }],
  },
  {
    name: 'picture-size',
    journey: 'Picture size: Fit / Fill / Stretch / 100 % from the bar button, Z, the settings page and Ctrl+wheel; a drag pans, a click still plays; compare follows together',
    sources: ['media/playback/picture-geometry.ts', 'media/page/pictureApi.ts', 'media/inspect.js', ...PLAYER, ...COMPARE, 'package.json'],
    steps: [{ case: 'picture_size' }, { case: 'picture_size_small' }],
  },
  {
    name: 'picture-size-native',
    journey: 'With ffmpeg: native frames grow for Fill and 100 % and wait for the next seek when back to Fit',
    sources: ['media/playback/picture-geometry.ts', 'media/page/pictureApi.ts', 'media/inspect.js', ...ENGINE_CORE, ...NATIVE, ...UNIFIED_SRC],
    steps: [{ case: 'picture_size_native' }],
  },
  {
    name: 'compare',
    journey: 'Compare mode: entering and leaving, the bar, tiles, views, the Tools grid, PSNR / SSIM against ffmpeg',
    sources: [...COMPARE, ...PLAYER, 'media/scopes.js'],
    steps: [{ case: 'modes' }, { case: 'compare_ui' }, { case: 'compare_link' }, { case: 'compare_addmode' }, { case: 'compare_burst' }, { case: 'compare_metrics' }],
  },
  {
    name: 'multiview',
    journey: 'Play together: grids of 2-4, lockstep, offsets, the sync clock and sound, a short loop',
    sources: [...COMPARE, ...ENGINE],
    steps: [{ case: 'multiview' }, { case: 'multiview-reorder' }, { case: 'multiview-short-loop' }],
  },
  {
    name: 'multiview-transcode',
    journey: 'Compare streams two tiles, shares their bitrate cap, and switches one tile to its original video',
    sources: [...COMPARE, ...STREAM, 'src/ts/stream-adapt.ts', 'src/ts/stream-buffer.ts', 'src/ts/transcode_policy.ts', 'media/ui/playerText.ts'],
    steps: [{ case: 'multiview-transcode' }],
  },
  {
    name: 'multiview-transcode-packets',
    journey: 'Compare on Live transcode: a paused seek and steps back into what played come from the packets each tile kept',
    sources: [...COMPARE, 'media/engine', ...STREAM, 'src/ts/warm-decoder.ts'],
    steps: [{ case: 'multiview-transcode-packets' }],
  },
  {
    name: 'multiview-native',
    journey: 'Play together with native ffmpeg: tile sizes, the frame server and its budget, resizing, the message fallback',
    sources: [...COMPARE, ...NATIVE, 'src/ts/decide.ts'],
    steps: [{ case: 'multiview-native' }, { case: 'multiview-native-fallback' }],
  },
  {
    name: 'multiview-large',
    journey: 'More than 4 videos: 9 then 16 tiles on the GPU and built-in decoders with one shared renderer; lockstep, offsets, clock, play, remove, add, close',
    sources: [...COMPARE, ...ENGINE],
    steps: [{ case: 'multiview-large' }],
  },
  {
    name: 'multiview-large-native',
    journey: '9 and 16 native ffmpeg tiles: frames at the cell size over WebSockets on one port, the shared budget, offsets, playing in step, a seek through a resize',
    sources: [...COMPARE, ...NATIVE, 'src/ts/decide.ts'],
    steps: [{ case: 'multiview-large-native' }],
  },
  {
    name: 'native',
    journey: 'With ffmpeg: native decoding plays, frames sized to the picture and grown on resize / zoom, the message fallback, About this video',
    sources: [...NATIVE, 'src/ts/decide.ts', ...ACTIVATION, ...ENGINE_CORE, ...UNIFIED_MEDIA, 'media/playback/frame-player.ts'],
    steps: [
      { case: 'open-native' }, { case: 'native-transfer' }, { case: 'native-transfer-resize' }, { case: 'native-transfer-fallback' }, { case: 'ui_info_native' },
    ],
  },
  {
    name: 'invisible',
    journey: 'Work a user never notices: a hidden native tab stops ffmpeg, paused players read only about 1 s ahead, the frame loop rests while paused',
    sources: [...NATIVE, ...ENGINE_CORE, ...UNIFIED_MEDIA, 'media/engine/mem-budget.ts'],
    steps: [{ case: 'perf-invisible', skip: '^audio-rest$' }],
  },
  {
    name: 'restore',
    journey: 'A window reload restores the player tabs; a background tab doesn\'t decode until it is shown',
    sources: [...ACTIVATION, ...NATIVE],
    steps: [{ case: 'perf-invisible', only: '^audio-rest$' }, { case: 'startup-restore' }],
  },
  {
    name: 'seek-preview',
    journey: 'The seek-bar picture: hover, drag, release on the exact frame (WebAssembly and native)',
    sources: ['media/thumbs.js', 'media/thumbs-worker.js', 'src/ts/thumbhost.ts', 'src/ts/native.ts', 'src/ts/decode', ...PLAYER, ...ENGINE],
    steps: [{ case: 'seek_preview' }, { case: 'seek_preview_native' }],
  },
  {
    name: 'wheel-step',
    journey: 'Paused mouse-wheel frame steps on heavy 4K HEVC 10-bit: rapid and slow notches back and forward land on exactly the frame (built-in, native, native HDR output)',
    sources: [...UNIFIED_MEDIA, 'src/ts/native.ts', 'src/ts/decode', ...ENGINE],
    steps: [{ case: 'wheel_step' }, { case: 'wheel_step_native' }],
  },
  {
    name: 'hdr',
    journey: 'HDR output: the display probe, tone mapping on SDR, Dolby Vision, PQ / HLG on an HDR canvas (built-in and native 10-bit)',
    sources: ['media/hdr.js', ...ENGINE_CORE, 'src/ts/native.ts', 'src/ts/decode', 'src/ts/probe.ts', 'src/ts/ffmpeg/bench', ...ACTIVATION],
    steps: [{ case: 'hdr_output' }, { case: 'hdr_output_forced' }, { case: 'hdr_output_forced_native' }],
  },
  {
    name: 'onboarding',
    journey: 'The "No ffmpeg found" prompt on every opened video, one at a time (none with ffmpeg, also outside PATH), the decoder rule',
    sources: [...ACTIVATION, 'src/ts/decide.ts', 'src/ts/setup.ts', 'src/ts/notices/coordinator.ts', 'src/ts/notices/ffmpeg-prompt.ts', 'src/ts/ffmpeg-locator.ts', 'src/ts/ffmpeg-places.ts'],
    steps: [{ case: 'onboarding-ffmpeg' }, { case: 'onboarding' }, { case: 'onboarding-found' }],
  },
  {
    name: 'url',
    journey: 'Open Video URL: MP4, HLS (TS, fMP4, AES, qualities, subtitles), DRM and web pages refused, DASH and live need ffmpeg',
    sources: ['src/ts/sources/url', 'src/ts/urlsource.ts', 'src/ts/proxy.ts', ...ACTIVATION, 'media/session/subtitles', ...PLAYER, ...ENGINE],
    steps: [{ case: 'url_stream' }],
  },
  {
    name: 'url-native',
    journey: 'Open Video URL with ffmpeg: HLS, DASH, live, HEVC MP4 natively; H.264 MP4 stays on the GPU',
    sources: ['src/ts/sources/url', 'src/ts/urlsource.ts', 'src/ts/proxy.ts', ...NATIVE, 'src/ts/decide.ts'],
    steps: [{ case: 'url_stream_native' }, { case: 'url_stream_native_mp4' }],
  },
  {
    name: 'remote-stream',
    journey: 'Remote windows: formats the GPU decoder can\'t play are re-encoded to H.264 by ffmpeg; seeks, scrubbing, the quality ladder, pixel tools',
    sources: ['src/ts/remotestream.ts', ...STREAM, 'src/ts/stream-adapt.ts', 'src/ts/stream-buffer.ts', 'src/ts/remoteopus.ts', 'src/ts/remoteff.ts', 'src/ts/ffmpeg.ts', 'src/ts/ffmpeg', 'src/ts/decide.ts', ...ENGINE_CORE, ...UNIFIED_MEDIA, 'media/playback/frame-player.ts'],
    steps: [{ case: 'remote_stream' }, { case: 'remote_stream_long' }, { case: 'remote_stream_size' }, { case: 'remote_stream_fallback' }],
  },
  {
    name: 'remote-stream-packets',
    journey: 'Remote windows on a slow link: a paused jump shows a small first picture, then the frame sharp; a paused seek back to a place already seen, and steps back, decode from the packets the page kept; paused jumps to new places come from the host kept-running decoder, frame-exact',
    sources: ['media/engine', ...STREAM, 'src/ts/transcode_args.ts', 'src/ts/gpu-session-arbiter.ts', 'src/ts/warm-decoder.ts', ...ENGINE_CORE, 'media/debug-probe.js'],
    steps: [{ case: 'remote_stream_packets' }],
  },
  {
    name: 'remote-stream-play-during-seek',
    journey: 'Play pressed while a paused seek is still loading (slow link, or the page packets): the bar keeps the target',
    sources: ['media/engine.js', 'media/page', 'media/engine', ...STREAM],
    steps: [{ case: 'remote_stream_play_during_seek' }],
  },
  {
    name: 'remote-slow-link',
    journey: 'A 4K high-bitrate long-GOP file over a very slow Remote-SSH link (1 Mb/s, 150 ms): the first picture soon after opening; every seek input moves the bar and time at once, the ring and the picture follow',
    sources: [...STREAM, 'src/ts/link-sim.ts', 'src/ts/thumbhost.ts', 'media/thumbs.js', ...ENGINE_CORE, ...UNIFIED_MEDIA, 'media/debug-probe.js'],
    steps: [{ case: 'remote_slow_link' }],
  },
  {
    name: 'remote-stream-hdr',
    journey: 'HDR over Live transcode: tone-mapped on the host (NVDEC in front on NVIDIA), a seek and a step land exactly',
    sources: [...STREAM, 'src/ts/warm-decoder.ts', 'src/ts/transcode_args.ts', ...ENGINE_CORE],
    steps: [{ case: 'remote_stream_hdr' }],
  },
  {
    name: 'file-icons',
    journey: 'Explorer icons for the formats VS Code has none for, as Seti draws .mp4 / .avi (dark, light, zoom -1..2); .mkv still opens in the player',
    sources: [...ACTIVATION, 'media/icons', 'package.json'],
    steps: [
      { case: 'file_icons' },
      ...['dark-100', 'light-100', 'dark-120', 'dark-m1', 'dark-z2'].map((t) => ({ case: `file_icons_pixels_${t}` })),
    ],
  },
];
