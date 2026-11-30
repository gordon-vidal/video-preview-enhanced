# Engine host seam: ByteSource and EngineHost

Status: implemented on `refactor/engine-host-seam` (ADR [0008](../adr/0008-engine-host-and-byte-source.md), proposed).
Goal: `media/engine.js` runs outside VS Code (a web or PWA build) without changing the wire protocol to `src/`.

## Shape

```text
media/engine.js ── report() · native.post() · native.thumbnail() ──▶ EngineHost
      │                                                              ├─ VsCodeEngineHost ── postMessage ──▶ src/ (unchanged)
      │                                                              └─ BlobEngineHost (web: native = null)
      └─ BlockCache ── read(pos, len, signal) ──▶ ByteSource
                                                  ├─ VsCodeByteSource: readBlock out, block back
                                                  └─ BlobByteSource: File / Blob .slice().arrayBuffer()

page routes (media/player-unified.js DECODER_ROUTES)
  block, thumb            ─▶ engine.onBlock / onHostThumb ─▶ host.receive()
  nd, ndv, nda, resize    ─▶ engine methods, as before (native decoder replies)
```

All of it is strict TypeScript in `media/platform/`, bundled to `media/dist/platform-core.js` (`VpePlatform`,
`npm run build:platform`). The page makes one `VsCodeEngineHost` per decoder with its clip-tagged channel; the engine
disposes it. `test/host/engine_host_protocol_test.js` pins every message below as JSON.

## Inventory

Page → host. Every one of these went through `env.vscode.postMessage` before; none changed on the wire.

| Group | Message | Sent when | Now |
|---|---|---|---|
| Bytes | `readBlock {page, pos, len}` | a worker reads a block the cache lacks (1 MiB, one ahead; 4 MiB, four ahead on remote links) and again after 15 s without an answer | `BlockCache` → `ByteSource.read` → `VsCodeByteSource` |
| Capability report | `softVideo {codec, depth}` | the picture decodes in WebAssembly and native ffmpeg is not in use (the host may offer it, `src/remoteff.js`) | `host.report` |
| Decoder fallback | `wcFailed {codec: 'audio-<codec>', reason}` | WebCodecs sound lagged; the built-in decoder takes over | `host.report` |
| Telemetry | `decodeSpeed {codec, depth, width, height, fps, vmode, playing, rate, hidden, sinceEventMs, native?, remoteStream?, realtime, ratio}` | after a 1.5 s warm-up, one sample per clean 3 s playing window | `host.report` |
| State echo | `playing` | the first picture (or, without one, the first sound) is ready | `host.report` |
| Native ffmpeg / Live transcode | `nd {m}`, `m` one of `open`, `config`, `seek`, `more`, `view`, `hidden`, `skipNonRef`, `fastDecode`, `playback`, `audioRate`, `transport`, `selectAudio`, `selectSub`, `videoMode`, `rereadVideo`, `remoteLink`, `remoteAudioFailed`, `fill`, `fillMore`, `fillStop`, `sharp`, `sharpMore`, `sharpStop` | everything the engine tells its decoder when that decoder is the host's (`meta.native`); `recycle` stays on the page | `host.native.post` (`NativeCommand`) |
| Native ffmpeg / Live transcode | `thumb {page, id, t, w, h, mode, pass?, to?, step?, gpu?}`, the same with `cancel: true` | a seek-bar picture; cancel on abort or after 10 s (30 s for a sweep) | `host.native.thumbnail` (`HostThumbnailClient`) |

Host → page → engine:

| Message | Goes to | Now |
|---|---|---|
| `block {pos, data, error?}` | `engine.onBlock` | `host.receive` → the waiting `VsCodeByteSource` read |
| `thumb {page, id, rel, w, h, fmt, data, next?, more?, end?, kn?, cpu?, gpu?}` | `engine.onHostThumb` | `host.receive` → `HostThumbnailClient` |
| `nd {m}` (`streams`, `link`, `configured`, `batch`, `seeked`, `size`, `transcodeInfo`, `fillBatch`, `sharpFrame`, `quickFrame`, `subs`, `log`, `error` ...), `ndv`, `nda`, `resize` | `engine.onWorker`, `onNativeVideo`, `onNativeAudio`, `refreshNativeFrame` | unchanged: the native decoder's replies, routed by the page |

Not host traffic: `media/packet-cache.js` (Live transcode packets kept on the page) sends nothing; the decoder worker's
own `read` / `block` / `readers` messages stay inside the page; `cfg.wcFailed`, `cfg.remote` and `meta.native` arrive
with the page's config.

## Choices

- **Capabilities are fields, not missing methods.** `host.native` is `null` on a web host. The engine checks it in
  two places: a clip with native meta shows "The decoder failed to start." and host thumbnails answer `null`.
  Live transcode is a mode of the native decoder (the host decides it), not a separate capability.
- **Retry policy stays in the cache, delivery in the source.** The 15 s no-reply retry and the 1 s error cooldown
  are cache policy. A retry aborts the first read so `VsCodeByteSource` asks the host again; a late reply to the
  first request then answers the retry (same `pos`). After the second timeout readers get an empty block and a later
  reply is dropped (before, it was still cached; accepted for now). A source that aborts on its own fails its readers
  at once.
- **Replies are matched by `pos` only** (the host's `block` carries no length), so reads of the same position share
  one request; a longer read while a shorter one is pending is refused rather than answered short.
- **No short reads mid-file.** A source that cannot deliver the whole range rejects (the contract test checks it), so
  an HTTP source must turn a short 206 or a whole-file 200 into an error.
- **The host belongs to whoever made it.** The page makes one per decoder and disposes it with the decoder; a player
  closes only what it opened (its block cache and source, its thumbnail requests).

## Next

- The native decoder's replies (`nd`, `ndv`, `nda`, `resize`) could arrive through `NativeDecoderHost` as typed
  events instead of the page's routes.
- The frame player (`media/playback/frame-player.ts`, image sequences and MJPEG AVI) still takes a `vscode` object
  for its `frames` requests.
- An HTTP `Range` `ByteSource` is the next web source.
