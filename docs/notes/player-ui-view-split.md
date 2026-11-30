# Splitting the player view from the session

The acceptance test is mounting the desktop shell over a fake session and mounting the real session without a document. VS Code and browser desktop should mount the same light-DOM tree. A future touch shell can consume the same commands and signals. Platform services still differ (storage, file access, clipboard, decoder availability).

## Mount boundary

```text
VS Code host / browser host / fake host
                 | typed events, storage, capabilities
                 v
          SessionController <------ playback events
                 | plan                 ^
                 v                      |
          PageMediaEngineAdapter --> PlaybackCore / decoders
                 |
       [presentation attaches surfaces by clip ID]

Session signals --> DesktopShell or TouchShell --> themed light DOM
Session.execute <-- shell actions / injected input <-- focus, keys, gestures
```

Proposed strict TS contract (existing types except ViewShell and SurfaceTargets):

```ts
type ShellSession = Pick<ISessionController, 'transport' | 'layout' | 'chrome' | 'execute' | 'capabilities'>;
interface SurfaceTargets {
  attach(clip: ClipId, target: HTMLCanvasElement): () => void;
}
interface ViewShell {
  mount(root: HTMLElement, session: ShellSession, input: IInputAdapter, surfaces: SurfaceTargets): () => void;
}
```

The composition root supplies the stylesheet and creates one input adapter per mount. Unmount releases bindings, effects, observers and canvases before the root disposes playback and session. Attach/detach refers to the presentation target only. Reorder retains the keyed canvas and decoder. Keep inspection sampling and exact-frame export behind engine services. Shells receive capability-filtered actions and the session rejects unavailable commands even when invoked by keyboard.

| Reuses | Introduces |
|---|---|
| Session contracts, PlaybackCore, desktop adapter, existing panel/rail/tile components, deriveUi geometry, floating primitives, CSS card tokens | A mount lifetime, typed canvas attachment, strict TS desktop composition and platform entry |
| Mockup and page simulator fake services | Same mount in all three consumers, no second desktop renderer or writable session store |

## Ownership map

Ranges refer to the current JS files under media/. S = session policy, V = desktop view, I = desktop input, H = host/platform. Playback duties stay on the engine side.

| File and lines | Destination and disposition |
|---|---|
| player-ui.js 1–160 | S defaults and picker policy to existing prefs/host commands after checking exports. V time labels reuse time formatter. |
| 161–436 | I button, badge, pin and divider interactions. V menu/rail construction. S navigation/reordering intent. Preserve pure geometry. |
| 437–527 | H decode host messages into session events. V derive Compare panel rows. |
| 528–869 | V root queries, transient UI state, announcements and animations. Inject ports at mount. Retain tab state until consumers migrate. |
| 870–1229 | S seed/adopt/land active tab and batch commands. H supply restored workspace and prefs. V measure viewport. Mirrors are removable only after playback, inactive-tab restore and probe readers switch. |
| 1230–1660 | V rail, controls, Compare panels and both context menus. Route folder actions via H and user choices via execute. |
| 1661–1955 | S semantic action dispatch and A–B/picture choices. V message formatting. I key/gesture translation. |
| 1956–2314 | I range capture, hover, splitter, tile reorder, wheel/pan. V focus, tooltip and go-to box. S hidden-tab playback rule. |
| 2315–2573 | V inspection and subtitle overlay/panel mounts. Engine supplies pixels/packets, subtitle session owns tracks/look, H owns export. |
| 2574–2788 | H lifecycle, resume and drop payload validation. I drop recognition. S compare/navigation intent. |
| 2789–3177 | V keyed cells, stats, overlays and glide. I delegated stage clicks. Delete fallback HTML after every mount uses TSX. |
| 3178–3409 | V bar, divider, capsule and capture state. Subscribe leaf readouts independently of structural layout. |
| 3410–3497 | Engine supplies frame/end facts. S chooses end action once. V stopped indication. |
| 3498–end | H incoming events, V loading/teardown. Split public facade by caller before deleting exports. |
| player-ui-tiles.js 1–173, 174–333, 334–533, 534–end | V FLIP measurements and reduced motion; I drag/cancel/keyboard; V menus/stats; I hit/hover tracking. |
| player-ui-input.js 1–175, 176–257, 258–318, 319–end | V time/ARIA/tip presentation plus I hover capture; I stage gestures; S visibility policy plus V live region; V go-to form/parser issuing seek intent. |
| player-ui-tools.js 1–401, 402–493 | S notice eligibility, queuing and suppression, H dismiss persistence, V banner/actions and callout placement. |
| player-ui-tools.js 494–917, 918–1163, 1164–end | V scope/loupe drawing, I inspection shortcuts, engine packet sampling; H save/copy/export protocol with V feedback; S capture marks/ranges. |
| player-ui-lifecycle.js 1–213, 214–338, 339–432, 433–567, 568–end | H validate/sync persisted prefs; H parse open links and S apply pending seek/resume; S next-clip handoff with H carry; V status/error UI with H action; H ready/size messages with V measurement. |
| player-unified.js 1–264, 265–568 | H decode config and workspace snapshots; engine boot, exact sampling, clip registry/player creation. Inject these in the platform entry. |
| player-unified.js 569–904, 905–1032, 1033–1233, 1234–end | V status and engine timing/meta/tick; session-to-engine commit, S pending goto and subtitle routing; H message/lifecycle and engine restart; H startup/disposal with V resize/visibility. |
| controls.js 1–387, 388–end | V bar affordances, labels, selectors, then panel rendering, placement and focus. I hold/wheel actions. Keep shared non-unified consumers until audited. |
| ctxmenu.js 1–54, 55–end | V action model and menu presentation, I pointer/keyboard open. |
| folder-rail.js 1–105, 106–361, 362–570, 571–end | V formatting/filter and I edge detection; V state/focus plus H navigation/carry; V rows/hover with duplicate DOM renderer; H incoming directory data and V presentation. |
| ui-primitives.js 1–68, 69–192, 193–end | V floating geometry/lifetime and focus, then row/item DOM factories. Replace callers with floating.ts and PanelPrimitives.tsx before removal. |

## Merge sequence

Each row lands with production, simulator and mockup still usable. Add the indicated characterization against today's public output first. For view slices capture the same mockup before/after, including focus, accessible names and existing keys. Run CI layers 1–2 plus the named targeted hidden-desktop cases before merge. Estimates are engineering days including tests, not measured timings.

| Slice / primary files (new view files under media/ui/) | First test and invariant | Layer 3 and reason | Effort / main risk |
|---|---|---|---|
| 1. Add ViewShell.ts, bridge mount in player-ui.js and player-unified.js, tools/mockup/render.js and test/sim/page.js. Keep legacy DOM under one mount until islands transfer. | player_ui_test.js and sim: mount, play, unmount, remount, one action per click. | startup for real first paint/ready. | 1–2 d / listener lifetime |
| 2. Move residual tab adoption/end/goto policy into strict TS session coordinators; adapt player-ui.js, player-ui-lifecycle.js and player-unified.js. Remove mirrors one reader at a time. | Session tests and sim: switch tabs with different marks/zoom; race resume, meta and end. Verify one seek/plan and host order. | short_loop for boundary behavior; compare_ui for tile restore. | 3–5 d / duplicate commits |
| 3. Extract strict TS platform lifecycle from player-ui-lifecycle.js and player-host-adapter.js; extend VsCodeHostAdapter and session/contracts.ts only for missing protocol. Keep frame-link/rail carry formats. | Sim delayed prefs, ready, next clip and dispose before pending save; observe host messages. | folder_rail for handoff; remote_stream for delayed ready. | 2–4 d / stale messages |
| 4. Finish DesktopInputAdapter.ts with implementations from player-ui-input.js, player-ui-tiles.js and bar/stage bindings. Bind concrete refs per surface. | player_ui_test.js and sim: pointer loss cancels drag, typing in go-to bypasses shortcuts, wheel seeks exactly once. | wheel_step for gesture routing; keyconflicts for focus. | 2–4 d / double dispatch |
| 5. Port controls.js, ctxmenu.js and ui-primitives.js consumers to TSX panels/menus using PanelPrimitives, ComparePanels and floating.ts. Switch each opener atomically. | bar_panels_characterization_test.js and a11y_test.js: menu items, checked states, Escape focus return and repeated open. | ctxmenu for placement; ui for panel navigation. | 3–5 d / focus loss |
| 6. Port src/bar.js markup + player-ui.js drawBar/bindings into PlayerBar.tsx. Keep the same IDs/CSS, seek mapper, live region and capsule. Transfer whole bar subtree on mount. | Mockup and a11y_test.js: Compare clock label, pressed states, A–B pins, slider value and focus under live updates. | seek_preview for hover/commit agreement; ui for capsule. | 2–4 d / steady-frame rerenders |
| 7. Port keyed stage/tiles and splitter to Stage.tsx using TileOverlay, existing geometry, compositor and surface attachment. Delete unified fallback templates. | Sim reorder mid-play and change layout; assert displayed clip/frame, focus, sound and no reopen. Mockup reduced-motion and split. | compare_ui for reorder/layout; picture_size for transforms. | 3–5 d / canvas replacement |
| 8. Finish folder-rail.js in TSX around FolderRailList. Separate host messages from row state; retain capability gating. | Mockup and sim: filter, cursor, carry, incremental updates and absent rail for URLs. | folder_rail for focus and navigation. | 2–3 d / stale selection |
| 9. Port player-ui-tools.js, lifecycle overlay and subtitle wiring to strict TS controllers and TSX notice/inspection views. Use existing SubtitlePanel/SubtitleOverlay. Put file/clipboard operations behind H. | Sim stale packet/export replies after clip replacement; mockup notice arbitration and captions after seek. | scopes_export for capture; subtitles for overlay; clip_export for host round trip. | 4–6 d / stale async results |
| 10. Replace remaining player-unified.js composition and legacy facade with strict TS page entry. Move UI/session/playback imports to one esbuild graph; update src/unified-html.js, build scripts, mockup and sim loaders. | Compare cold boot, early fetch reuse, worker URLs, teardown and signals across actual packaged entry and sim. Smoke-test packaged resources with CSP and remote URI rewriting. | startup for packaged boot; remote_stream for resource resolution; open_formats for worker/decoder load. | 3–6 d / script order and asset paths |

For slice 10, migrate each remaining classic library dependency closure behind explicit imports in small preparatory commits. A side-effect import that still reads window requires a temporary ordered compatibility entry. Delete UNIFIED_SCRIPTS and globals only after auditing production, mockup, sim and debug consumers. Keep worker entrypoints and replaceable libav assets external. ESM source can emit one nonce-bearing classic bundle, preserving inline/remote loading and a single signals runtime. Native module delivery is a separate packaging decision.

Parallel work after slice 1: slice 4 gesture modules and slice 3 host parsing can be developed separately from slice 2 session policy; serialize facade edits and settle event shapes first. After contracts settle, slices 5 and 8 can proceed in distinct widget files; 7 and 9 can proceed separately once the canvas lifetime is agreed. One integrator owns mount changes in player-ui.js and harness wiring. Slice 6 follows 4–5, and 10 closes after every consumer has migrated.

## Maintainer decisions

Decided by the maintainer (2026-11-30): all five as recommended below.

1. Share desktop markup across hosts or fork early? Recommend sharing DesktopShell, with different platform adapters and token maps. PRODUCT specifies one approved player layout. A redesigned desktop layout needs separate approval.
2. Key canvases by clip or rebuild on layout changes? Recommend keyed attachment and explicit detach on clip removal. Confirm compositor target changes never recreate a decoder.
3. Port inactive workspace state now or keep a compatibility projection? Recommend keeping the persisted format and moving ownership in slice 2, with old snapshots in characterization tests.
4. Ship native ESM scripts or bundle ESM source to classic output? Recommend bundled output first; revisit native delivery only with measured cold-start and Remote-SSH results.
5. Build touch and browser features during extraction or prove the mount seam first? Recommend fake-platform parity now. Browser storage/files and touch interaction design need separate product briefs. No change to decoder policy, platform limits or release scope.

Proposed architecture check: once slice 1 lands, extend dependency-cruiser to reject imports from session into desktop view modules and from desktop view modules into VS Code host implementations. This catches platform coupling at the import that introduces it.
