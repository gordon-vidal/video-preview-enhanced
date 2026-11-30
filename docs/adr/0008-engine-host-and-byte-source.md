# 0008: The engine talks to its host through EngineHost and ByteSource

- **Status:** Signed off by maintainer (2026-11-30)
- **Builds on:** [0005: Strict TypeScript, OOP Boundaries & Headless Session Layer](0005-typescript-oop-and-headless-session.md)

## Decision

- `media/engine.js` gets an `EngineHost` per decoder instead of the webview's `vscode` object: typed reports
  (`playing`, `softVideo`, `wcFailed`, `decodeSpeed`), `openBytes(size)` for the file's bytes, and an optional
  `native` capability (native ffmpeg and Live transcode: `nd` commands and host thumbnails), `null` where the host has
  none. Host replies the page routes to the engine go to `host.receive`.
- File bytes come from a `ByteSource` (`size`, `read(pos, len, signal)`, `dispose`): `VsCodeByteSource` (today's
  `readBlock` / `block` messages) or `BlobByteSource` (a web page's `File`). The block cache is rewritten on it.
- Strict TypeScript in `media/platform/` (`media/dist/platform-core.js`); `VsCodeEngineHost` keeps the wire protocol
  to `src/` byte for byte. Design note: [engine-host-seam.md](../notes/engine-host-seam.md).

## Why

- A web or PWA build needs the engine without VS Code; `vscode.postMessage` was spread over the engine and the cache.

## Discussed & rejected

- Converting all of `engine.js` to TypeScript now: too big; the seam is extracted where the engine meets its host.
- Optional host methods checked where they are used: one nullable capability says what a host lacks.
- Moving the native decoder's replies (`nd`, `ndv`, `nda`, `resize`) into the host in this step: they drive decoder
  state. They move behind a typed `NativeDecoderHost` as the next step.
