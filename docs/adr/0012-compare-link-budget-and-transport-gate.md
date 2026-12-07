# 0012: One link budget per remote host, a pull-side transport gate, and inspection apart from playback

- **Status:** Accepted (2026-12-07)
- **Builds on:** [0002: Live transcode](0002-live-transcode.md), [0008: The engine talks to its host through EngineHost and ByteSource](0008-engine-host-and-byte-source.md), [0011: Strict-TS Media Engine Core, Bidirectional Frame Cache & Overlay Seam](0011-media-engine-core-and-frame-cache.md)

## Decision
- **One budget per remote authority:** an `AuthorityLinkCoordinator` (`src/ts/link-budget.ts`), shared by every visible panel on the same remote host, owns link capacity and each tile's rung; in budgeted mode it replaces the independent per-tile `LinkAdaptController`, which tiles feed with `starved`/`behind` facts. Capacity is `unknown | lower-bound | measured`; only demand-saturated windows measure it (never by subtracting summed, overlapping per-tile host waits from wall-clock time), and a step down needs both a capacity shortfall and a playback symptom.
- **Pull-side `TransportGate` / `LinkScheduler`** (`media/engine/link-scheduler.ts`), hooked at `media/platform/vscode-engine-host.ts` so it gates both `VsCodeByteSource` and `VsCodeNativeDecoder` (later engine slices inject the same port): one in-flight byte window per panel with an optimistic cold start, priority classes with weighted DRR inside a class, and credits retired in FIFO order on `seeked(gen)`.
- **Bitrate by displayed pixels:** demand is `bpp × cell pixels × fps`; the usable budget is split by `pixels^0.75`, so equal grid tiles get equal playing quality and a Spotlight or zoomed tile 3–5× the bits. Rates snap to discrete rungs (source … 360p, 270p at 280 kb/s, 180p at 150 kb/s) with hysteresis and a `≥ 0.05 bpp` guard. Transport order stays clock/Spotlight > sound > other visible tiles. No visible tile is shed and no fps is cut; a direct tile switches to Live transcode one way only, on confirmed congestion.
- **Audio:** one Opus budget (`OPUS_KBPS`, 128 kb/s) for the sound tile only; on a budgeted slow link whose ffmpeg has no `libopus`, the tile is muted with an honest notice instead of 1536 kb/s PCM.
- **Inspection is not playback:** a paused sharp still is encoded at `inspectSize` (view, zoom, source), never at the link-limited `playSize`; pausing asks for it, it falls back to the CPU encoder when every GPU session is held, and the page decodes it at its own H.264 level. Remote direct reads use 256 KiB blocks with a small read-ahead (one block per tile in Compare), and the link simulator shapes every page↔host message.

## Why
- Per-tile controllers each measure a share of one FIFO pipe and lock 8 tiles at a 360p floor that already needs more than a 2.5 Mb/s link; one budget per link, and a gate on what the page pulls, keep 8-tile Compare playing in sync.
- Fast links and local windows keep full fidelity: nothing degrades until capacity is measured short and playback suffers.

## Discussed & rejected
- **Static sub-360p ladder with the cap divided by tile count** — degrades fast SSH links, ignores two panels on one host, and leaves direct-read head-of-line blocking.
- **Role-weighted bits in an equal grid (clock tile 3×)** — makes tiles of the same size look different in a comparison; priority stays for transport order, not bitrate.
- **Mono PCM fallback without Opus** — 384 kb/s is a large share of a slow link.
- **Switching a congested tile back to direct playback** — each switch reloads the decoder and its caches with a visible glitch.
- **Chunking 4 MiB block reads inside `VsCodeByteSource`** — a block still waits on all its chunks and hits the block cache's no-reply timeout; the block size belongs to the cache.
