# Engine host seam: ByteSource and EngineHost

Status: implemented (ADR [0008](../adr/0008-engine-host-and-byte-source.md), signed off), with the native decoder's
replies behind `NativeDecoderHost`.
Goal: `media/engine.js` runs outside VS Code (a web or PWA build) without changing the wire protocol to `src/`.

## Shape

```text
media/engine.js ── report() · native.post() · native.thumbnail() ──▶ EngineHost
      │  ◀── native.onReply(NativeReply) ──────────────────────────── ├─ VsCodeEngineHost ── postMessage ──▶ src/ (unchanged)
      │                                                              │    └─ VsCodeNativeDecoder: nd out; thumb, nd, ndv, nda, resize in
      │                                                              └─ BlobEngineHost (web: native = null)
      └─ BlockCache ── read(pos, len, signal) ──▶ ByteSource
                                                  ├─ VsCodeByteSource: readBlock out, block back
                                                  └─ BlobByteSource: File / Blob .slice().arrayBuffer()

page routes (media/player-unified.js DECODER_ROUTES): block, thumb, nd, ndv, nda, resize
  ─▶ the clip's VsCodeEngineHost.receive(raw) ─▶ its byte source, thumbnail client, or parsed into a NativeReply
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

| Message | Before the seam | Now |
|---|---|---|
| `block {pos, data, error?}` | `engine.onBlock` | `host.receive` → the waiting `VsCodeByteSource` read |
| `thumb {page, id, rel, w, h, fmt, data, next?, more?, end?, kn?, cpu?, gpu?}` | `engine.onHostThumb` | `host.receive` → `HostThumbnailClient` |
| `nd {m}` (`streams`, `link`, `transport`, `refresh`, `configured`, `batch`, `seeked`, `transcodeInfo`, `fillBatch`, `sharpFrame`, `quickFrame`, `subs`, `log`, `error` ...) | `engine.onWorker` | `host.receive` → `{type: 'message'}` → `engine.onWorker` |
| `nd {m: {type: 'size', width, height}}` | the page set the size and label itself | `{type: 'message'}` → the same, in the engine (no wake, no `onMeta`, as before) |
| `ndv {gen, t, src?, w, h, ys, data}` | `engine.onNativeVideo` | `{type: 'video', frame}` → `engine.onNativeVideo` |
| `nda {gen, t, rate, n, data}` | `engine.onNativeAudio` | `{type: 'audio', audio}` → `engine.onNativeAudio` |
| `resize {tiles}` | `engine.refreshNativeFrame(false)` | `{type: 'resize'}` → `engine.refreshNativeFrame(false)` |

The "Now" column goes through `VsCodeEngineHost.receive`; for the last five, `VsCodeNativeDecoder` parses the message
into a `NativeReply` (`media/platform/engine-host.ts`) and hands it to the engine's `native.onReply` listener. A
malformed reply (no `m`, frame bytes missing, a non-number `gen`) is dropped there; before, it threw in the engine and
the page logged it. Only a decoder the host runs listens, so a `resize` no longer reaches a WebAssembly decoder (src/
sends it only for host-decoded clips).

Not host traffic: `media/packet-cache.js` (Live transcode packets kept on the page) sends nothing; the decoder worker's
own `read` / `block` / `readers` messages stay inside the page; `cfg.wcFailed`, `cfg.remote` and `meta.native` arrive
with the page's config.

## Choices

- **Capabilities are fields, not missing methods.** `host.native` is `null` on a web host. The engine checks it in
  two places: a clip with native meta shows "The decoder failed to start." (and gets a stopped worker, so a later seek
  or resize does nothing) and host thumbnails answer `null`. Live transcode is a mode of the native decoder (the host
  decides it), not a separate capability.
- **Replies are a listener, delivery is the host's.** The engine subscribes with `native.onReply` when it starts a
  native decoder and leaves on dispose; it never sees a wire message. `receive` is not on `EngineHost`: how replies
  arrive (VS Code messages, or nothing at all on a web page) is the concrete host's business, so the VS Code wire types
  (`BlockReply`, `HostThumbReply`, `NativeWireReply`) stay beside `VsCodeEngineHost`. A disposed host delivers nothing.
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

- The frame player (`media/playback/frame-player.ts`, image sequences and MJPEG AVI) still takes a `vscode` object
  for its `frames` requests.
- An HTTP `Range` `ByteSource` is the next web source.
