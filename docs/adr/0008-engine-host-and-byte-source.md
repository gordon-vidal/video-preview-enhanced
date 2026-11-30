# 0008: The engine talks to its host through EngineHost and ByteSource

- **Status:** Signed off by maintainer (2026-11-30)
- **Builds on:** [0005: Strict TypeScript, OOP Boundaries & Headless Session Layer](0005-typescript-oop-and-headless-session.md)

## Decision

- `media/engine.js` gets an `EngineHost` per decoder instead of the webview's `vscode` object: typed reports
  (`playing`, `softVideo`, `wcFailed`, `decodeSpeed`), `openBytes(size)` for the file's bytes, and an optional
  `native` capability (native ffmpeg and Live transcode: `nd` commands and host thumbnails), `null` where the host has
  none. The engine hears the native decoder only through typed `native.onReply` events; the page hands raw host
  replies to the decoder's own `VsCodeEngineHost.receive`, so no VS Code message type reaches the engine.
- File bytes come from a `ByteSource` (`size`, `read(pos, len, signal)`, `dispose`): `VsCodeByteSource` (today's
  `readBlock` / `block` messages) or `BlobByteSource` (a web page's `File`). The block cache is rewritten on it.
- Strict TypeScript in `media/platform/` (`media/dist/platform-core.js`); `VsCodeEngineHost` keeps the wire protocol
  to `src/` byte for byte.

## Why

- A web or PWA build needs the engine without VS Code; `vscode.postMessage` was spread over the engine and the cache.

## Discussed & rejected

- Converting all of `engine.js` to TypeScript now: too big; the seam is extracted where the engine meets its host.
- Optional host methods checked where they are used: one nullable capability says what a host lacks.
- A generic `host.receive` on `EngineHost`: only a VS Code host is fed by the page; a web host has nothing to
  receive, so `receive` belongs to `VsCodeEngineHost`.
