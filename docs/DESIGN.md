# Design guide

The source of truth for how the player looks. [PRODUCT.md](PRODUCT.md) says what we build; this file says how it
should look so every part of the player feels like one product. `test/host/unified_css_test.js` enforces the card rules
below, so a surface that sets its own background, blur, corners or shadow fails CI.

**This guide is young and meant to grow.** It codifies only what has been decided so far; the player still has
inconsistencies that no rule covers yet (see [Not codified yet](#not-codified-yet)). Whenever a review or a change
finds a drift, settle it with the maintainer, write the rule down here, and where possible add a check to
`unified_css_test.js`, so the same drift cannot come back (the retrospective rule in `AGENTS.md`).

![Cards in the player: the ⚙ panel and a toast over a comparison](img/design-cards.png)

## Principles

- **Look like VS Code.** Colours come from the VS Code theme, read in one file (`media/tokens-vscode.css`, see Theme tokens below), so light,
  dark and high-contrast themes work without extra rules. The player is mostly black and white; colour comes only from VS Code's own tokens.
- **One card look.** Everything that floats over the picture (notices, toasts, menus, panels, popovers, dialogs,
  readouts, tile pills) is the same card. Do not invent a new surface.
- **Reuse first, so things look the same everywhere.** Before you make anything new, look at the
  [building blocks](#building-blocks) and build it out of them. A new message is a toast or a notice, a new menu uses
  the menu styles, a new popover is a `.vpe-pop`. Only when none fits: say so in the PR, ask the maintainer, and
  extend a shared piece (or add a new one here) rather than a one-off look-alike.

## Building blocks

What exists today; build new UI from these first.

| Block | Where | Use for |
|---|---|---|
| Card tokens | `:root` in `media/player.css` | The background, blur, corners and shadow of anything floating |
| Notice (`#notice`) | `NoticeBanner`, `media/ui/NoticeBanner.tsx`; queue and texts in `media/session/NoticeCenter.ts`, `NoticeTexts.ts` | A decision or a lasting state: text, buttons below, × |
| Stage pill (`#unmutePill`) | `media/ui/hostMarkup.tsx`, `media/player.css` | A lasting state with one action, bottom centre |
| Toast (`#toast`) | `toast()` in `media/player-ui.js` | A short confirmation of what the user just did |
| ⚙ panel (`.panel`) | `PlayerPanels`, `media/ui/PlayerPanels.tsx`; rows in `media/ui/PanelPrimitives.tsx` | Settings pages, rows, chips, switches, steppers |
| Menus (`#ctxmenu`, `#menu`, rail `.vpe-pop[role=menu]`) | `media/ui/PlayerMenu.ts`, `media/ui/TileMenu.ts`, `src/folder-rail-html.js` | Right-click, tile and rail menus |
| Menu row (`.vpe-mi`, `.vpe-msep`) | `MenuItem` / `MenuSeparator`, `media/ui/FloatingMenu.tsx` | Every row of every menu: check column, label, shortcut |
| Popover (`.vpe-pop`) | `media/ui/FolderRailView.ts` and others | A small menu anchored to a button |
| Callout (`.vpe-pop.callout`) | `Callout`, `media/ui/Callout.tsx` | Explains a mode once, next to the control that shows it (Add mode) |
| Button (`.vpe-btn`, `.vpe-btn-main`) | `media/player.css` | Every text button in a notice, callout, panel or the error screen |
| Close (`.vpe-close`) | `media/player.css` | × of a notice or callout |
| Overlay engine | `media/ui/floating.ts` (`showTopLayer`, `positionAnchored`, `positionAtPoint`) | Putting a menu, panel or callout above everything and next to its button |
| Error screen (`#overlay.error`) | `LifecycleOverlay`, `media/ui/LifecycleOverlay.tsx` | A video that cannot play: a centered card, one main action |
| Bar buttons (`#bar .ib`) | `media/ui/PlayerBar.tsx` | Icon buttons in the control bar: 34 px square, transparent, hover fill; `.active` / `aria-pressed` for on. Their own block, not `.vpe-btn` |
| Capsules (`#cmpGroup`, `#folderCap`) | `media/ui/PlayerBar.tsx` | A quiet pill holding related bar buttons (Compare layouts, folder previous / next) |
| Switch (`.panel .switch`) | `SwitchRow`, `media/ui/PanelPrimitives.tsx` | An on / off setting in the ⚙ panel |
| Pills (`.pill`, `.sync-pill`) | `media/compare.css` | Compact labels and steppers on a tile (the stepper's round 19 px buttons are part of the pill) |
| Tile buttons (`.tbtn`) | `media/compare.css` | Square icon buttons on a tile (Spotlight, remove, the keyboard reorder arrows) |

## Theme tokens (`media/tokens-vscode.css`)

`media/tokens-vscode.css` is the **only** file that reads `--vscode-*`: it maps each VS Code variable to a role-named
`--vpe-*` token on `:root` (`--vpe-fg`, `--vpe-bg`, `--vpe-dim`, `--vpe-focus`, `--vpe-button-bg`, `--vpe-menu-bg`, ...).
Every other stylesheet and script (`player.css`, `compare.css`, `folder-rail.css`, `xray.js`, `scopes.js`) uses the
`--vpe-*` names, keeping its own fallback (`var(--vpe-fg, #fff)`). `unified_css_test.js` fails on any other file under
`media/` or `src/` that mentions `--vscode-`, and on a `var(--vpe-…)` that nothing defines.

Another shell (web, touch) supplies its own tokens file instead: it defines the same `--vpe-*` names on `:root` and is
loaded first in the page's stylesheet list (`UNIFIED_CSS` in `src/unified-html.js`). A new colour need is a new
role-named token there, not a `--vscode-*` reference elsewhere. The mock-up harness loads the real file and stands in
for VS Code by defining the `--vscode-*` variables itself.

## Tokens (`:root` in `media/player.css`)

| Token | Value | Use |
|---|---|---|
| `--vpe-surface-float` (alias `--vpe-panel-bg`) | VS Code menu background at **90%** | The background of every card |
| `--vpe-card-blur` | `blur(2px)` | `backdrop-filter` (and `-webkit-backdrop-filter`) of every card |
| `--vpe-card-radius` | `8px` | Corners of every card and of the small tile buttons; pills use `999px` |
| `--vpe-shadow-low` | `0 4px 16px` widget shadow | Things that lie on the picture: notice, toast, pills, tabs, seek thumbnails |
| `--vpe-shadow-high` | `0 10px 30px` widget shadow | Things that open over it: menus, panels, popovers, dialogs, info cards |
| `--vpe-panel-border` | VS Code menu / widget border | The 1 px border of every card |
| `--vpe-panel-fg` | VS Code menu foreground | Text on cards |

Change a value here, never per surface. Every class and id in the style sheets must still be made by the page's code
(`unified_css_test.js` fails on a dead rule). The one exception is the overlay Folder Rail's side shadow (it falls to one
side only).

**The card rule.** One rule near the top of `player.css` lists every card (`#notice, #toast, #overlay.error, .panel,
#ctxmenu, .vpe-pop, …`) and gives them the background, blur, border, corners and text colour. A card's own rule adds
only its layout, a shadow level, pill corners (`999px`) or a border colour. A new floating surface joins that list.
Side panels (the overlay Folder Rail) share the background but are not cards.

## Type

- **12 px** for messages (notice, toast, Add mode prompt), line height 1.45.
- **13 px** for menus and panels, as VS Code's own menus.
- **11 px** for dense data (pixel readout, stats, Go to, scopes, tile pills, panel notes, column heads).
- **12 px** for the bar's time and speed readouts and the Folder Rail's list.
- Outside the scale only: **9-10 px** inside a badge or letter mark (A–B pins, step badges, tile letters) and in a
  dense grid's pills and info card (5+ tiles, 10 px); **14 / 16 px** for a panel or sheet title; glyph buttons (×, ±)
  and the big offset readout; em sizes for the status text over the picture. `unified_css_test.js` fails on any
  other size.
- Normal weight. Bold only for a label inside a card, never for a whole message.

## Colour

- **Accent blue only from VS Code:** `--vpe-button-bg` for the one main action of a notice or dialog,
  `--vpe-focus` for focus rings and "a mode is on" marks (the Add mode dot, the drop frame).
- No hard-coded colours on cards or the bar, and a card's text colour comes only from the card rule
  (`--vpe-panel-fg`; a member does not repaint it). Fixed black and white are allowed only on the picture itself:
  the picture's own black (video, tile canvases, seek thumbnails, scope plots), dimmers over it (drop frame, shortcut
  sheet backdrop, play flash, the ended-clip matte) and marks drawn on it (Compare divider, Spotlight splitter, tile
  edges, a lifted tile's shadow, the loading ring, A–B pins, pixel grid, subtitles, status text). `unified_css_test.js` holds that list.
- A mismatch or warning highlight inside a card uses VS Code's token (`--vpe-warning`).
- Warnings and errors are said in words; a notice has no accent colour or icon.

## Buttons

![The error screen: a centered card with one main button](img/error-card.png)


- **One button:** `.vpe-btn`, 4 px corners (`--vpe-btn-radius`), 12 px text, **24 px** high on the picture (notices,
  callouts, error screen, tile buttons) and **28 px** in panels (`--vpe-btn-h`, `--vpe-btn-h-panel`). Chips, steppers,
  tile buttons and the buttons inside the bar's capsules (Compare layouts, folder previous / next) follow the same
  corners and heights.
- **Own building blocks, not `.vpe-btn`:** the bar's icon buttons (34 px square, transparent, 6 px corners, hover
  fill), the ⚙ panel's switch, and a tile pill's stepper (round 19 px buttons inside the pill).
- **One main action per surface**, `.vpe-btn-main`, in VS Code's button colour; it is the only rule allowed to use
  `--vpe-button-bg`. Everything else is outlined; a selected chip uses the "on" fill.
- **Containers never restyle "all their buttons".** A generic `.x button` rule skips the shared ones
  (`:not(.vpe-btn)`); `unified_css_test.js` checks it. (The rail's menu rows once turned a callout's buttons into rows.)

## Menus

- Every menu row is a `.vpe-mi` row: **28 px** high, 13 px, a 22 px check column (✓ or empty, so labels
  align), the label, the shortcut or hint on the right (11 px mono, dim). Separators are `.vpe-msep`. The right-click
  and tile menus render them with `MenuItem` / `MenuSeparator`; the Folder Rail's Column and Autoplay menus still write
  the same markup in `src/folder-rail-html.js` (radio rows, `menuitemradio`, which `MenuItem` does not draw) and
  `media/ui/FolderRailView.ts` opens them, until they move to `MenuItem` too.
- Hover and focus show the row fill (`--vpe-row-hover`); keyboard focus adds the focus ring. No menu uses VS Code's
  blue selection colour or its own row style. Menus have 4 px above and below their rows, rows run edge to edge.

## Spacing

- New or changed rules take paddings, gaps and margins from **2 · 4 · 6 · 8 · 12 · 16 px** (bigger layout distances
  in multiples of 8). Existing values are not swept; they move onto the scale when their rule is touched anyway.

## Icons

- Bar icons are inline SVG in `media/ui/barIcons.tsx` (shared ones in `media/ui-primitives.js` `ICONS`): an **18 px** box on a
  24-unit grid, `stroke="currentColor"`, stroke width **1.6**, round caps and joins, no fill (except a mode's tint),
  `aria-hidden="true"`; the button carries the name. Smaller marks (chevrons 14 px, badges 9 px) keep the same
  stroke style. Colour comes from the button's text colour, never from the icon.

## Focus

- Every focusable control shows keyboard focus as a **1 px `--vpe-focus` outline** (`:focus-visible`, one
  rule near the top of `player.css`); a mouse click shows none. Sliders keep 2 px of offset so the ring clears the
  thumb. A rule may hide the outline only where it draws the focus some other way (a list's cursor row).

## Motion

- Short and quiet: hover and fade transitions 120–260 ms, ease-out. Every `transition` and `animation` has a
  `prefers-reduced-motion: reduce` rule: off, or slower where a mark standing still would read as broken (the
  loading ring turns slowly). `unified_css_test.js` checks it.
- Tiles moving to a new place (a layout change, a drag) glide 200 ms on `cubic-bezier(0.2, 0, 0, 1)`, by size and
  position, never scale (`media/ui/Stage.tsx`); none with reduced motion, and none into or out of Split Wipe (its clip
  is for the final layout). A Spotlight resize mid-glide ends the glide. `stage_view_test.js` checks it.

## Layering (z-index)

Inside the page, lowest first (`player.css` keeps the same list as a comment, `unified_css_test.js` checks the order):
subtitles 1 · inspection readouts 2 · toast 3 (12 in Compare, above the tile controls) · notice, pixel readout, tile overlays 4 · error card, drop frame 5 ·
Folder Rail 5 (its collapse tab 8) · ⚙ panel 7 · seek thumbnail 9 · seek tip 10 · popovers (rail hover card 12, rail
menus 14, tile menu 16) · context menu 20 · drag and split overlays up to 30 · shortcut sheet 40 (modal). Menus,
popovers, panels and callouts opened through the overlay engine (`showTopLayer`) go to the browser's top layer, where
the order of opening replaces z-index.

## Messages

A **toast** confirms what the user just did (no buttons, disappears); a **notice** asks for a decision or
reports a lasting state (text on its own line, buttons below: main action filled, then Settings, then the "don't show
again" answer, × in the corner); a **callout** explains a mode once, next to the control that shows the mode (any
answer, × or a press outside closes it); the **error screen** is a centered card when a video cannot play; things
outside the player are **VS Code notifications**. A **stage pill** shows a lasting state with one action at the bottom centre of the picture. Use the card tokens, pill corners and the low shadow. Wording and required
buttons: `.agents/skills/ui-notices/SKILL.md`.

## Not codified yet

Known gaps, each to be settled with the maintainer and then written down above:

- **Spacing:** older rules still use near values (3, 5, 7, 9, 10, 14 px); they move onto the scale when touched.
- **Corners besides the card and button tokens:** bar buttons 6 px, A–B and range boxes 2-3 px, the switch 9 px.
- **A layer-3 check of the narrow-pane ladder:** the runner cannot set the window width yet, so nothing checks that
  Fullscreen stays inside the bar at 700 / 760 / 820 px.

## Adding or changing a surface

1. Start from a [building block](#building-blocks) and the tokens above (the test fails otherwise).
2. Show it in the mockup harness (`tools/mockup/render.js`, a scenario per state) before wiring it to the host.
3. Check dark, light and a narrow editor; keyboard (Tab, Esc) and accessible names.
4. Update this file: a new rule, a new building block, or a
   gap from [Not codified yet](#not-codified-yet) that is now settled.
