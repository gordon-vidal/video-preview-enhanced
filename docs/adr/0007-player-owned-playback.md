# 0007: The player owns playback state

- **Status:** Signed off by maintainer (2026-11-29)
- **Builds on:** [0005: Strict TypeScript, OOP Boundaries & Headless Session Layer](0005-typescript-oop-and-headless-session.md)

## Context

Adding a video to playing Compare sends a seek before its decoder opens. The engine drops the seek,
while the player marks the tile positioned. The follower starts decoding at zero with the group
clock far ahead. The simulator previously skipped this decode work.

## Decision

- Each tick, the player derives a level-triggered `Want { pos: { frame, gen }, playing, rate, loop,
  follow, hidden }` for each tile. Follow identifies the leader or is null. Ports return `Have`,
  with decoder facts and applied generations, and emit acknowledgements. Outstanding wants are
  reconciled each tick. A closed or unsupported operation fails explicitly. An opening port keeps
  the latest want and applies it once open. Seek acknowledgement identifies the landed generation.
- The bar and tiles immediately show requested state for every operation. The player masks older
  decoder state until acknowledgement. One per-tile operation queue coalesces pending work while
  an operation is in flight. This replaces the seek, rate, loop, and follower-role caches.
- A joining tile stays paused with its own loading ring while it prerolls. The group keeps playing.
  Predict the target from the group clock and a conservative initial lead, updated with a per-decoder
  seek-latency EWMA. Hold a landed picture until the group clock reaches it. If the picture lands
  late, retry with a larger lead. With bounded seek latency and at least real-time decode the tile
  joins. Sustained slow decode surfaces the existing slow/behind state.
- Joined tiles use one clock sample and the same `timeline.dueIndex` presentation rule. Beyond
  the core's lateness threshold (about 0.5 s or one GOP), re-preroll ahead of the clock. Corrections
  use seeks, with no rate nudging or backwards jumps. Move the follower catch-up decision out of
  the engine.
- Use strict TypeScript classes `PlaybackCore`, `TilePlayback`, `OperationQueue`, and `DriftPolicy`.
  Use a discriminated union for Opening (a new or restarted decoder), Prerolling, Holding, Running,
  Behind, Ended, and Failed. Paused is the tab's play state, not a tile state.
  The page creates decoders. A typed `EnginePortAdapter` wraps the existing engine, and a typed
  frame player implements the same port.

### Design rules

1. **One time unit for all scheduling:** All scheduling, join, and drift arithmetic uses seconds on
   the shared timeline (`TimelineSec`), converted to a clock frame (`ClockFrame`) or tile frame
   (`TileFrame`) only at the edges. Branded TypeScript types enforce the boundary so mixing units
   fails to compile.
2. **Prediction goes through the timeline:** Predicting where the clock will be in `Δt` seconds goes
   through one pure function in `media/playback/timeline.ts` (`predictTimeline`) that knows about
   A–B loops, Loop, offsets, and clip ranges. Joining, drift checks, and previews all use it.
3. **No optional parts in the decoder interface:** Every decoder implements the full `DecoderPort`
   contract (no optional `syncState`, `setFollowerMode`, `holdAt`, `now`, `rel`, or `frameSeekTime`
   — `FramePlayer` included), and one shared contract test (`test/lib/decoder_port_contract.js`)
   runs against every decoder implementation.
4. **Every waiting state has a time limit and an exit:** Every non-terminal waiting state
   (everything except `running`, `ended`, and `failed`) has a bounded time limit and an explicit
   exit (retry once on missing acknowledgement, then surface a visible "slow"/"behind" or "failed"
   state). A test checks every waiting state has a bounded exit so no tile can wait forever.

## Prior art

- HTML media retains a playback start position before metadata. [WHATWG change](https://lists.whatwg.org/pipermail/commit-watchers-whatwg.org/2011/013447.html) and [Chromium implementation](https://codereview.chromium.org/517593003/)
- Media3 separates requested and acknowledged player state. [Media3 start-position discussion](https://github.com/androidx/media/issues/1041)
- Chromium's PipelineController serializes operations and coalesces pending work. [PipelineController source](https://chromium.googlesource.com/chromium/src/+/HEAD/media/filters/pipeline_controller.cc)
- AVPlayer pairs preroll with shared-clock scheduling. [Apple Developer Forums](https://developer.apple.com/forums/thread/3390)
- Jellyfin SyncPlay uses SkipToSync for large offsets. [SyncPlay reference](https://mhbxyz.github.io/OpenWatchParty/technical/jellyfin-syncplay-reference)
- GStreamer reports lateness against its clock. [GStreamer QoS design](https://gstreamer.freedesktop.org/documentation/design/qos.html)

## Consequences and phases

Decoder adapters own application and acknowledgements. The core owns timing, masking, and
lifecycle. A joining tile can show its loading ring while the other tiles keep moving.

- **P0** captures the dropped seek, charges followers for decode in simulation, and adds walk and
  port-contract coverage for opening during playback.
- **P1** introduces Want/Have and implements opening and acknowledgement in each port.
- **P2** migrates the core and page to reconciliation, lifecycle, masking, and shared-clock preroll.
- **P3** puts rate, loop, follow, and hidden on Want/Have for every tile.

Status (2026-11-29): P0, P1, and P2 are done; P3 is largely done. `PlaybackCore` (`media/playback/player.ts`),
`TilePlayback` (`media/playback/tile-playback.ts`), and `OperationQueue` (`media/playback/operation-queue.ts`)
own per-tile lifecycle, gen-acked operations (seek, play/pause, rate, loop, follow, hidden), masking,
shared-clock preroll/join, and bounded exits for every waiting state (`opening`, `prerolling`, `holding`,
`joining`, `behind`, `failed`). All scheduling, join, and drift arithmetic uses branded `TimelineSec` via
`predictTimeline` in `timeline.ts`. `DecoderPort` has no optional timing/sync methods (`FramePlayer` included).
Lockstep still holds the group briefly (0.12–0.5 s) for a joined follower, never for a joining or behind one.
Lateness is half a second, with no GOP term, because the core does not know the GOP. Remaining for P3:
retire legacy fallback paths for partial test stubs and migrate the page root's (`media/page/`) opening-settings calls.
