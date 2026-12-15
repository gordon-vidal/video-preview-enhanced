<script lang="ts">
  import type { Attachment } from 'svelte/attachments';
  import type { HostActions } from '../lib/host';
  import type { ISessionController } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';
  import type { StageKind } from '../lib/stageKind';
  import type { StageMenuAnchor } from '../lib/stageLayout';

  interface Props {
    session: ISessionController;
    /** The stage the menu opens in and stays inside. */
    stage: HTMLElement | undefined;
    kind: StageKind;
    /** Where the menu is open; the menu sets it to null when it closes itself. */
    menu: StageMenuAnchor | null;
    actions?: HostActions | undefined;
  }

  let { session, stage, kind, menu = $bindable(), actions }: Props = $props();

  const layout = $derived(fromSignal(session.layout));
  const transport = $derived(fromSignal(session.transport));
  const chrome = $derived(fromSignal(session.chrome));
  const view = $derived(layout.current);
  const ctxTile = $derived(menu?.clipId ? (view.tiles.find((t) => t.clipId === menu?.clipId) ?? null) : null);

  $effect(() => {
    if (!menu) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      menu = null;
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });

  const clampMenu: Attachment<HTMLElement> = (el) => {
    if (!stage || !menu) return;
    const maxX = Math.max(8, stage.clientWidth - el.offsetWidth - 8);
    const maxY = Math.max(8, stage.clientHeight - el.offsetHeight - 8);
    const nx = Math.min(Math.max(8, menu.x), maxX);
    const ny = Math.min(Math.max(8, menu.y), maxY);
    if (nx !== menu.x || ny !== menu.y) menu = { ...menu, x: nx, y: ny };
  };

  function runCtx(fn: () => void): void {
    fn();
    menu = null;
  }

  const stop = (event: Event): void => event.stopPropagation();
</script>

{#if menu}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
  <div
    role="menu"
    tabindex="-1"
    aria-label={ctxTile ? `Tile ${ctxTile.letter} menu` : 'Player context menu'}
    data-tile-menu={ctxTile?.clipId}
    {@attach clampMenu}
    style:left="{menu.x}px"
    style:top="{menu.y}px"
    onclick={stop}
    onpointerdown={stop}
    oncontextmenu={stop}
    class="vpe-card absolute z-context-menu flex w-[200px] flex-col py-1 font-sans text-[12px]"
  >
    {#snippet item(label: string, run: () => void, key = '', checked: boolean | null = null)}
      <button type="button" role={checked === null ? 'menuitem' : 'menuitemcheckbox'}
        aria-checked={checked === null ? undefined : checked}
        onclick={() => runCtx(run)}
        class="flex h-[26px] cursor-pointer items-center justify-between gap-2 border-0 bg-transparent px-2.5 text-left text-fg hover:bg-row-hover">
        <span class="truncate">{checked ? '✓ ' : ''}{label}</span>{#if key}<kbd class="font-mono text-[11px] text-dim">{key}</kbd>{/if}
      </button>
    {/snippet}
    {#snippet sep()}<div class="my-1 h-px bg-sep" role="separator"></div>{/snippet}
    {@render item(transport.current.playing ? 'Pause' : 'Play', () => session.execute({ type: 'togglePlay' }), 'Space')}
    {#if ctxTile}
      {@const t = ctxTile}
      {@render sep()}
      {@render item(t.isClock ? `${t.letter} is primary` : `Make ${t.letter} primary`, () => {
        const idx = view.tiles.findIndex((tile) => tile.clipId === t.clipId);
        if (idx > 0) session.execute({ type: 'moveTile', from: idx, to: 0 });
        if (!t.isClock) session.execute({ type: 'setClock', clipId: t.clipId });
      }, '', t.isClock)}
      {@render item(`Sound from ${t.letter}`, () => session.execute({ type: 'setSound', clipId: t.clipId }), '', t.isSound)}
      {#if kind !== 'split'}
        {@render item(t.isSpotlight ? 'Back to grid' : `Spotlight ${t.letter}`, () => session.execute({ type: 'toggleEnlarge', clipId: t.clipId }))}
      {/if}
      {@render item('Edit sync offsets', () => session.execute({ type: 'toggleSyncMode' }), '', view.syncMode)}
      {#if actions}
        {@render sep()}
        {@render item('Copy tile frame', () => actions.copyTileFrame(t.clipId))}
        {@render item('Copy tile time', () => actions.copyTileTime(t.clipId))}
      {/if}
      {@render sep()}
      {@render item('Replace video…', () => session.execute({ type: 'pickReplacement', clipId: t.clipId }))}
      {@render item(`Remove ${t.letter}`, () => session.execute({ type: 'removeClip', clipId: t.clipId }))}
      {#if view.canAdd}
        {@render item('Add video…', () => session.execute({ type: 'pickVideo' }))}
      {/if}
      {@render item('Exit compare', () => session.execute({ type: 'leaveCompare', keepId: t.clipId }))}
    {:else}
      {@render item(transport.current.onEnd === 'loop' ? 'Loop: On' : 'Loop playback',
        () => session.execute({ type: 'setOnEnd', mode: transport.current.onEnd === 'loop' ? 'off' : 'loop' }), 'R')}
      {@render sep()}
      {#if actions}
        {@render item('Copy frame', () => actions.copyFrame(), 'Ctrl+C')}
        {@render item('Save frame as PNG…', () => actions.saveFrame(), 'S')}
        {@render item('Copy timestamp', () => actions.copyTimestamp(), 'T')}
        {@render sep()}
      {/if}
      {@render item('Set A mark', () => session.execute({ type: 'setAbMark', end: 'a' }), 'A')}
      {@render item('Set B mark', () => session.execute({ type: 'setAbMark', end: 'b' }), 'B')}
      {#if transport.current.ab.a || transport.current.ab.b}
        {@render item('Clear A–B range', () => session.execute({ type: 'clearAb' }))}
      {/if}
      {#if session.capabilities.maxVideos > 1}
        {@render sep()}
        {@render item(chrome.current.capture ? 'Stop adding to Compare' : 'Start Compare',
          () => session.execute({ type: 'toggleCapture' }), 'Shift+D')}
      {/if}
      {#if session.capabilities.folderRail}
        {@render item(chrome.current.rail.open ? 'Hide sidebar' : 'Show Tools & Folder',
          () => session.execute({ type: 'toggleRail' }))}
      {/if}
    {/if}
    {@render sep()}
    {@render item('Player settings', () => session.execute({ type: 'togglePanel', panel: 'settings' }))}
    {@render item('Keyboard shortcuts', () => session.execute({ type: 'toggleShortcuts' }), '?')}
  </div>
{/if}
