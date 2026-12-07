# 0012: One link budget per remote host, a pull-side transport gate, and inspection apart from playback

- **Status:** Signed off by maintainer (2026-12-07)
- **Builds on:** [0002: Live transcode](0002-live-transcode.md), [0008: The engine talks to its host through EngineHost and ByteSource](0008-engine-host-and-byte-source.md), [0011: Strict-TS Media Engine Core, Bidirectional Frame Cache & Overlay Seam](0011-media-engine-core-and-frame-cache.md)

## Decision
- **One budget per remote authority (planned):** a remote-authority-scoped coordinator, shared by every visible panel on the same remote host, owns link capacity (`unknown | lower-bound | measured`) and each tile's rung. Only demand-saturated windows measure capacity, and stepping down requires both a capacity shortfall and a playback symptom.
- **Pull-side transport gate (planned):** a page-side scheduler hooked at `media/platform/vscode-engine-host.ts` gates both direct byte reads and Live transcode pulls behind one in-flight byte window per panel, with priority classes, weighted DRR, and FIFO credit retirement on `seeked(gen)`.
- **Fair playing bitrates on discrete rungs (planned):** usable budget splits by `displayed pixels^0.75` (equal grid tiles get equal playing quality; Spotlight/zoom gets 3–5× bits) and snaps to discrete rungs (`source … 360p`, `270p @ 280 kb/s`, `180p @ 150 kb/s`) with hysteresis and a `≥ 0.05 bpp` guard. Transport priority stays `clock/Spotlight > sound > other visible`; no visible tile is shed, no fps is cut, and direct→Live switches are one-way.
- **Audio budget (planned):** reserve one 128 kb/s Opus budget for the active sound tile only; without `libopus` on a budgeted slow link, mute with an honest notice instead of sending 1536 kb/s PCM.
- **Inspection apart from playback (implemented):** paused sharp stills encode at `inspectSize` (never link-limited), `pause()` schedules them, GPU-busy falls back to a concurrency-capped CPU encode, and the page upgrades the sharp decoder's H.264 level as needed. Remote file reads use 256 KiB blocks with bounded read-ahead, and the link simulator shapes every page↔host message.

## Why
- Per-tile controllers each measure a share of one FIFO pipe and lock 8 tiles at a 360p floor that already needs more than a 2.5 Mb/s link; one budget per link, and a gate on what the page pulls, keep 8-tile Compare playing in sync.
- Fast links and local windows keep full fidelity: nothing degrades until capacity is measured short and playback suffers.

## Discussed & rejected
- **Static sub-360p ladder with the cap divided by tile count** — degrades fast SSH links, ignores two panels on one host, and leaves direct-read head-of-line blocking.
- **Role-weighted bits in an equal grid (clock tile 3×)** — makes tiles of the same size look different in a comparison; priority stays for transport order, not bitrate.
- **Mono PCM fallback without Opus** — 384 kb/s is a large share of a slow link.
- **Switching a congested tile back to direct playback** — each switch reloads the decoder and its caches with a visible glitch.
- **Chunking 4 MiB block reads inside `VsCodeByteSource`** — a block still waits on all its chunks and hits the block cache's no-reply timeout; the block size belongs to the cache.
